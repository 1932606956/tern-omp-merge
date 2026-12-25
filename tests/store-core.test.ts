import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
	SCHEMA_VERSION,
	claimNextRequest,
	computeChangedFiles,
	executeLocalMerge,
	finalizeVerification,
	getMeta,
	getQueueSummary,
	humanGateOverride,
	initQueue,
	issueReworkOrder,
	openDb,
	reconcileStaleLocks,
	recordVerdict,
	resolveRepoPaths,
	submitMergeRequest,
	updateHeartbeat,
	updateQueueConfig,
} from "../omp-extension/store";

let tmp: string;
let mainDir: string;
let devADir: string;
let devBDir: string;
let savedConfig: string | undefined;

function git(cwd: string, ...args: string[]): string {
	const r = spawnSync("git", ["-c", "core.quotepath=false", "-C", cwd, ...args], {
		encoding: "utf-8",
	});
	if (r.status !== 0) {
		throw new Error(`git ${args.join(" ")} failed in ${cwd}: ${r.stderr || r.stdout}`);
	}
	return (r.stdout ?? "").trim();
}

function commitFile(dir: string, relPath: string, content: string, msg: string): string {
	const full = path.join(dir, relPath);
	fs.mkdirSync(path.dirname(full), { recursive: true });
	fs.writeFileSync(full, content, "utf-8");
	git(dir, "add", relPath);
	git(dir, "commit", "-qm", msg);
	return git(dir, "rev-parse", "HEAD");
}

beforeEach(() => {
	savedConfig = process.env.OMP_MERGE_CONFIG;
	process.env.OMP_MERGE_CONFIG = "off";

	tmp = fs.mkdtempSync(path.join(os.tmpdir(), "omq-store-core-"));
	mainDir = path.join(tmp, "repo-main");
	devADir = path.join(tmp, "repo-a");
	devBDir = path.join(tmp, "repo-b");

	fs.mkdirSync(mainDir, { recursive: true });
	git(mainDir, "init", "-q", "-b", "main");
	git(mainDir, "config", "user.name", "Test Engineer");
	git(mainDir, "config", "user.email", "engineer@example.com");
	git(mainDir, "config", "core.autocrlf", "false");
	commitFile(mainDir, "README.txt", "initial\n", "init");

	git(mainDir, "worktree", "add", "-q", "-b", "feat/a", devADir);
	git(mainDir, "worktree", "add", "-q", "-b", "feat/b", devBDir);
});

afterEach(() => {
	if (savedConfig === undefined) delete process.env.OMP_MERGE_CONFIG;
	else process.env.OMP_MERGE_CONFIG = savedConfig;
	fs.rmSync(tmp, { recursive: true, force: true });
});

describe("store.ts Schema v2 and full merge lifecycle", () => {
	test("initQueue initializes schema v2, policy.json, and git info/exclude", () => {
		const { paths, meta } = initQueue(mainDir, "echo ok", "main");
		expect(SCHEMA_VERSION).toBe("2");
		expect(meta.schema_version).toBe("2");
		expect(meta.target_branch).toBe("main");
		expect(meta.verify_cmd).toBe("echo ok");
		expect(meta.todo_auto_dispatch).toBe(false);
		expect(meta.todo_cooldown_sec).toBe(20);
		expect(meta.todo_file).toBe("TODO.md");
		expect(meta.stale_lock_ttl_sec).toBe(1800);

		const policy = JSON.parse(fs.readFileSync(paths.policyPath, "utf-8"));
		expect(policy.schema_version).toBe(2);
		expect(policy.todo_file).toBe("TODO.md");
		expect(policy.stale_lock_ttl_sec).toBe(1800);

		const excludeText = fs.readFileSync(path.join(paths.commonDir, "info", "exclude"), "utf-8");
		expect(excludeText).toContain("TODO.md");
	});

	test("migrates schema v1 sqlite database idempotently to v2", () => {
		const paths = resolveRepoPaths(mainDir)!;
		fs.mkdirSync(paths.queueDir, { recursive: true });
		const legacyDb = new Database(paths.dbPath, { create: true });
		legacyDb.exec(`
			CREATE TABLE queue_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
			INSERT INTO queue_meta(key, value) VALUES ('schema_version', '1'), ('target_branch', 'main');
			CREATE TABLE merge_requests (
				id INTEGER PRIMARY KEY AUTOINCREMENT,
				source_branch TEXT NOT NULL,
				source_worktree TEXT NOT NULL,
				target_branch TEXT NOT NULL,
				head_sha TEXT NOT NULL,
				base_sha TEXT NOT NULL DEFAULT '',
				status TEXT NOT NULL,
				round INTEGER NOT NULL DEFAULT 1,
				max_rounds INTEGER NOT NULL DEFAULT 3,
				summary TEXT NOT NULL DEFAULT '',
				test_notes TEXT NOT NULL DEFAULT '',
				changed_files_json TEXT NOT NULL DEFAULT '[]',
				sensitive_hits_json TEXT NOT NULL DEFAULT '[]',
				conflict_status TEXT NOT NULL DEFAULT 'unknown',
				review_feedback TEXT NOT NULL DEFAULT '',
				verify_log TEXT NOT NULL DEFAULT '',
				pre_merge_main_sha TEXT NOT NULL DEFAULT '',
				merged_sha TEXT NOT NULL DEFAULT '',
				human_override INTEGER NOT NULL DEFAULT 0,
				claimed_by_pid INTEGER,
				created_at INTEGER NOT NULL,
				updated_at INTEGER NOT NULL
			);
		`);
		legacyDb.close();

		const migrated = openDb(paths.dbPath, false);
		try {
			const tables = (
				migrated.query("SELECT name FROM sqlite_master WHERE type='table'").all() as Array<{ name: string }>
			).map(r => r.name);
			expect(tables).toContain("todo_tasks");

			const mrCols = (migrated.query("PRAGMA table_info(merge_requests)").all() as Array<{ name: string }>).map(
				r => r.name,
			);
			expect(mrCols).toContain("todo_task_id");

			const meta = getMeta(migrated);
			expect(meta.schema_version).toBe("2");
		} finally {
			migrated.close();
		}

		// Second open is idempotent
		const again = openDb(paths.dbPath, false);
		try {
			expect(getMeta(again).schema_version).toBe("2");
		} finally {
			again.close();
		}
	});

	test("full merge lifecycle including verify failure rollback and retry merge", () => {
		initQueue(mainDir, "cmake --build build", "main");
		const baseMainSha = git(mainDir, "rev-parse", "HEAD");

		commitFile(devADir, "feature.txt", "v1\n", "feat v1");
		const sub1 = submitMergeRequest(devADir, "add feature v1", "unit ok");
		expect(sub1.duplicate).toBe(false);
		expect(sub1.request.status).toBe("QUEUED");

		// Duplicate submit of identical SHA
		const subDup = submitMergeRequest(devADir, "dup", "");
		expect(subDup.duplicate).toBe(true);
		expect(subDup.request.id).toBe(sub1.request.id);

		const claimed1 = claimNextRequest(mainDir);
		expect(claimed1.claimed).toBe(true);
		expect(claimed1.request?.status).toBe("REVIEWING");

		const verd1 = recordVerdict(mainDir, sub1.request.id, "approved", "lgtm");
		expect(verd1.request.status).toBe("APPROVED");
		expect(verd1.request.claimed_by_pid).toBeNull();

		const merged1 = executeLocalMerge(mainDir, sub1.request.id);
		expect(merged1.ok).toBe(true);
		expect(merged1.request.status).toBe("VERIFYING");
		expect(fs.existsSync(path.join(mainDir, "feature.txt"))).toBe(true);

		// Verify fails -> git reset --keep rollback to baseMainSha
		const failRes = finalizeVerification(mainDir, sub1.request.id, false, "compile error line 10");
		expect(failRes.request.status).toBe("CHANGES_REQUESTED");
		expect(failRes.rollbackNote).toContain(baseMainSha.slice(0, 7));
		expect(git(mainDir, "rev-parse", "HEAD")).toBe(baseMainSha);
		expect(fs.existsSync(path.join(mainDir, "feature.txt"))).toBe(false);

		// Dev fixes and resubmits -> round 2 -> passes verify -> MERGED
		commitFile(devADir, "feature.txt", "v2 fixed\n", "feat v2");
		const sub2 = submitMergeRequest(devADir, "fix compile error", "build ok");
		expect(sub2.request.round).toBe(2);

		const claimed2 = claimNextRequest(mainDir);
		expect(claimed2.claimed).toBe(true);
		recordVerdict(mainDir, sub2.request.id, "approved", "fixed");
		const merged2 = executeLocalMerge(mainDir, sub2.request.id);
		expect(merged2.ok).toBe(true);

		const passRes = finalizeVerification(mainDir, sub2.request.id, true, "0 errors");
		expect(passRes.request.status).toBe("MERGED");
		expect(fs.readFileSync(path.join(mainDir, "feature.txt"), "utf-8")).toBe("v2 fixed\n");
	});
});

describe("store.ts P0 state machine hardening", () => {
	test("enforces main branch on claim/verdict/rework and strict REVIEWING -> APPROVED -> MERGING transitions", () => {
		initQueue(mainDir, "run-tests", "main");
		commitFile(devADir, "app.ts", "export const x = 1;\n", "add app");
		const { request } = submitMergeRequest(devADir, "add app", "");

		// Dev branch cannot claim or verdict or issue rework
		expect(() => claimNextRequest(devADir)).toThrow(/集成分支|main/);
		expect(() => recordVerdict(devADir, request.id, "approved", "no")).toThrow(/集成分支|main/);
		expect(() => issueReworkOrder(devADir, "feat/b", "fix")).toThrow(/集成分支|main/);

		// Cannot recordVerdict on QUEUED (not claimed yet)
		expect(() => recordVerdict(mainDir, request.id, "approved", "skip claim")).toThrow(/REVIEWING/);

		// Claim enters REVIEWING
		const claimed = claimNextRequest(mainDir);
		expect(claimed.claimed).toBe(true);
		expect(claimed.request?.status).toBe("REVIEWING");

		// Cannot executeLocalMerge directly from REVIEWING (must go through recordVerdict -> APPROVED)
		expect(() => executeLocalMerge(mainDir, request.id)).toThrow(/APPROVED/);

		// recordVerdict clears claimed_by_pid
		const verd = recordVerdict(mainDir, request.id, "approved", "checked");
		expect(verd.request.status).toBe("APPROVED");
		expect(verd.request.claimed_by_pid).toBeNull();

		// Enter VERIFYING
		const execRes = executeLocalMerge(mainDir, request.id);
		expect(execRes.request.status).toBe("VERIFYING");

		// Cannot reject, requeue, or approve while VERIFYING
		expect(() => humanGateOverride(mainDir, request.id, "reject", "stop")).toThrow(/VERIFYING/);
		expect(() => humanGateOverride(mainDir, request.id, "requeue", "retry")).toThrow(/VERIFYING/);
		expect(() => humanGateOverride(mainDir, request.id, "approve", "go")).toThrow(/VERIFYING/);

		// Finish verify -> MERGED terminal state
		finalizeVerification(mainDir, request.id, true, "ok");

		// Terminal MERGED blocks approve, reject, requeue
		expect(() => humanGateOverride(mainDir, request.id, "approve", "again")).toThrow(/终态|MERGED/);
		expect(() => humanGateOverride(mainDir, request.id, "reject", "undo")).toThrow(/合入|MERGED/);
		expect(() => humanGateOverride(mainDir, request.id, "requeue", "redo")).toThrow(/合入|MERGED/);
	});

	test("humanGateOverride supports directMerge=true, note retention, and requeue", () => {
		initQueue(mainDir, "", "main");
		commitFile(devADir, "auth_guard.ts", "export const secret = true;\n", "touch auth");
		const { request } = submitMergeRequest(devADir, "auth change", "");
		expect(request.status).toBe("BLOCKED_HUMAN");

		// Normal approve -> QUEUED with note retained
		const normApp = humanGateOverride(mainDir, request.id, "approve", "checked by security lead", false);
		expect(normApp.status).toBe("QUEUED");
		expect(normApp.human_override).toBe(true);
		expect(normApp.review_feedback).toBe("checked by security lead");

		// Reject then requeue
		const rej = humanGateOverride(mainDir, request.id, "reject", "wait for audit");
		expect(rej.status).toBe("REJECTED");

		const req = humanGateOverride(mainDir, request.id, "requeue", "audit complete");
		expect(req.status).toBe("QUEUED");

		// Direct merge approve -> APPROVED directly with note retained
		const direct = humanGateOverride(mainDir, request.id, "approve", "human already reviewed diff", true);
		expect(direct.status).toBe("APPROVED");
		expect(direct.human_override).toBe(true);
		expect(direct.review_feedback).toBe("human already reviewed diff");

		const mergeRes = executeLocalMerge(mainDir, request.id);
		expect(mergeRes.ok).toBe(true);
		expect(mergeRes.request.status).toBe("MERGED");
	});

	test("computeChangedFiles detects sensitive files on orphan branches using empty tree OID", () => {
		initQueue(mainDir, "", "main");
		const orphanDir = path.join(tmp, "repo-orphan");
		git(mainDir, "worktree", "add", "-q", "--orphan", "-b", "feat/orphan", orphanDir);
		const head = commitFile(orphanDir, "auth_secret.txt", "top secret\n", "orphan secret");

		const { baseSha, files } = computeChangedFiles(orphanDir, "main", head);
		expect(baseSha).toBe("");
		expect(files).toContain("auth_secret.txt");

		const { request } = submitMergeRequest(orphanDir, "orphan commit", "");
		expect(request.status).toBe("BLOCKED_HUMAN");
		expect(request.sensitive_hits).toContain("auth_secret.txt");
	});

	test("submitMergeRequest rejects commits touching TODO.md (case-insensitive)", () => {
		initQueue(mainDir, "", "main");
		fs.writeFileSync(path.join(devADir, "todo.md"), "## 待做\n- [ ] sneaky\n", "utf-8");
		git(devADir, "add", "-f", "todo.md");
		git(devADir, "commit", "-qm", "touch todo.md");
		expect(() => submitMergeRequest(devADir, "modified todo", "")).toThrow(/TODO\.md/i);
	});

	test("issueReworkOrder fixes roundNum > max_rounds melt boundary and runs sensitive path precheck", () => {
		initQueue(mainDir, "", "main");
		updateQueueConfig(mainDir, { max_rounds: 3 });

		// Round 1 -> submit + rework -> round 1 CHANGES_REQUESTED
		commitFile(devADir, "work.ts", "export const v = 1;\n", "v1");
		const sub1 = submitMergeRequest(devADir, "v1", "");
		const rw1 = issueReworkOrder(mainDir, "feat/a", "fix 1");
		expect(rw1.request.id).toBe(sub1.request.id);
		expect(rw1.request.round).toBe(1);
		expect(rw1.request.status).toBe("CHANGES_REQUESTED");

		// Round 2 (new commit, direct issueReworkOrder increments round to 2 <= 3 -> CHANGES_REQUESTED)
		commitFile(devADir, "work.ts", "export const v = 2;\n", "v2");
		const rw2 = issueReworkOrder(mainDir, "feat/a", "fix 2");
		expect(rw2.request.round).toBe(2);
		expect(rw2.request.status).toBe("CHANGES_REQUESTED");

		// Round 3 (new commit, round 3 <= 3 -> STILL CHANGES_REQUESTED, not prematurely melted!)
		commitFile(devADir, "work.ts", "export const v = 3;\n", "v3");
		const rw3 = issueReworkOrder(mainDir, "feat/a", "fix 3");
		expect(rw3.request.round).toBe(3);
		expect(rw3.request.status).toBe("CHANGES_REQUESTED");

		// Round 4 (new commit, round 4 > 3 -> melts to BLOCKED_HUMAN)
		commitFile(devADir, "work.ts", "export const v = 4;\n", "v4");
		const rw4 = issueReworkOrder(mainDir, "feat/a", "fix 4");
		expect(rw4.request.round).toBe(4);
		expect(rw4.request.status).toBe("BLOCKED_HUMAN");

		// New rework order on devB with sensitive file -> BLOCKED_HUMAN
		commitFile(devBDir, "security_policy.ts", "export const p = 1;\n", "touch security");
		const rwSens = issueReworkOrder(mainDir, "feat/b", "review security");
		expect(rwSens.request.status).toBe("BLOCKED_HUMAN");
		expect(rwSens.request.sensitive_hits).toContain("security_policy.ts");
	});

	test("updateQueueConfig updates SQLite meta and syncs policy.json", () => {
		const { paths } = initQueue(mainDir, "", "main");
		const updated = updateQueueConfig(mainDir, {
			verify_cmd: "bun test",
			max_rounds: 5,
			merge_strategy: "no-ff",
			blocked_globs: ["*secret*", "*prod*"],
			todo_auto_dispatch: true,
			todo_cooldown_sec: 35,
			stale_lock_ttl_sec: 900,
		});

		expect(updated.verify_cmd).toBe("bun test");
		expect(updated.max_rounds).toBe(5);
		expect(updated.merge_strategy).toBe("no-ff");
		expect(updated.blocked_globs).toEqual(["*secret*", "*prod*"]);
		expect(updated.todo_auto_dispatch).toBe(true);
		expect(updated.todo_cooldown_sec).toBe(35);
		expect(updated.stale_lock_ttl_sec).toBe(900);

		const policy = JSON.parse(fs.readFileSync(paths.policyPath, "utf-8"));
		expect(policy.verify_cmd).toBe("bun test");
		expect(policy.max_rounds).toBe(5);
		expect(policy.merge_strategy).toBe("no-ff");
		expect(policy.todo_auto_dispatch).toBe(true);
		expect(policy.todo_cooldown_sec).toBe(35);
		expect(policy.stale_lock_ttl_sec).toBe(900);
	});

	test("reconcileStaleLocks recovers dead PID locks and expired NULL-PID TTL leases without premature reaping", () => {
		const { paths } = initQueue(mainDir, "", "main");
		commitFile(devADir, "a.ts", "export const a = 1;\n", "a");
		const { request: rA } = submitMergeRequest(devADir, "a", "");

		commitFile(devBDir, "b.ts", "export const b = 1;\n", "b");
		const { request: rB } = submitMergeRequest(devBDir, "b", "");

		const db = openDb(paths.dbPath, false);
		try {
			// Case 1: Dead PID lock on REVIEWING -> recovered to QUEUED
			db.query("UPDATE merge_requests SET status = 'REVIEWING', claimed_by_pid = 99999999, updated_at = ? WHERE id = ?").run(
				Date.now(),
				rA.id,
			);
			// Case 2: Fresh NULL-PID lock on REVIEWING -> must NOT be prematurely reaped
			db.query("UPDATE merge_requests SET status = 'REVIEWING', claimed_by_pid = NULL, updated_at = ? WHERE id = ?").run(
				Date.now(),
				rB.id,
			);

			const rec1 = reconcileStaleLocks(db);
			expect(rec1).toBe(1);

			const rowA = db.query("SELECT status, claimed_by_pid FROM merge_requests WHERE id = ?").get(rA.id) as any;
			const rowB = db.query("SELECT status, claimed_by_pid FROM merge_requests WHERE id = ?").get(rB.id) as any;
			expect(rowA.status).toBe("QUEUED");
			expect(rowA.claimed_by_pid).toBeNull();
			expect(rowB.status).toBe("REVIEWING");

			// Case 3: Expire NULL-PID lock past stale_lock_ttl_sec (1800s) -> recovered to QUEUED
			db.query("UPDATE merge_requests SET updated_at = ? WHERE id = ?").run(Date.now() - 2000 * 1000, rB.id);
			const rec2 = reconcileStaleLocks(db);
			expect(rec2).toBe(1);
			const rowB2 = db.query("SELECT status FROM merge_requests WHERE id = ?").get(rB.id) as any;
			expect(rowB2.status).toBe("QUEUED");
		} finally {
			db.close();
		}

		// Offline heartbeat clears omp_pid
		updateHeartbeat(devADir, "idle", "sess-1");
		let summary = getQueueSummary(mainDir);
		const peerBefore = summary.peers.find(p => p.branch === "feat/a");
		expect(peerBefore?.omp_pid).toBe(process.pid);

		updateHeartbeat(devADir, "offline");
		summary = getQueueSummary(mainDir);
		const peerAfter = summary.peers.find(p => p.branch === "feat/a");
		expect(peerAfter?.omp_pid).toBeNull();
	});
});
