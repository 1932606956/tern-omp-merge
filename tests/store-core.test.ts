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
	joinSession,
	issueReworkOrder,
	openDb,
	pollWakeAndPendingWork,
	reconcileStaleLocks,
	recordVerdict,
	resolveRepoPaths,
	setPausedState,
	submitMergeRequest,
	syncTodoTaskOnMrChange,
	todoAdd,
	todoAssign,
	todoStatus,
	todoSync,
	todoUnbind,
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

	test("status and idle polls see a live review while another connection is writing", () => {
		const { paths } = initQueue(mainDir);
		commitFile(devADir, "review.txt", "one\n", "one");
		const req = submitMergeRequest(devADir, "one", "").request;
		claimNextRequest(mainDir);
		const writer = openDb(paths.dbPath);
		try {
			writer.exec("BEGIN IMMEDIATE");
			writer.query("UPDATE merge_requests SET status = 'APPROVED' WHERE id = ?").run(req.id);
			expect(getQueueSummary(mainDir).requests[0]?.status).toBe("REVIEWING");
			expect(pollWakeAndPendingWork(mainDir, "unbound").shouldWake).toBe(false);
			expect(pollWakeAndPendingWork(devADir, "unbound").shouldWake).toBe(false);
		} finally {
			writer.exec("ROLLBACK");
			writer.close();
		}
	});

	test("direct approval cannot displace an active review or verify an unrelated HEAD", () => {
		initQueue(mainDir, "echo verify");
		commitFile(devADir, "one.txt", "one\n", "one");
		const first = submitMergeRequest(devADir, "one", "").request;
		claimNextRequest(mainDir);
		commitFile(devBDir, "two.txt", "two\n", "two");
		const second = submitMergeRequest(devBDir, "two", "").request;
		humanGateOverride(mainDir, second.id, "approve", "reviewed", true);
		expect(() => executeLocalMerge(mainDir, second.id)).toThrow(/正在审校/);
		recordVerdict(mainDir, first.id, "approved", "ok");
		const merged = executeLocalMerge(mainDir, first.id).request;
		expect(() => executeLocalMerge(mainDir, second.id)).toThrow(/正在审校/);
		commitFile(mainDir, "other.txt", "other\n", "other");
		expect(() => finalizeVerification(mainDir, first.id, true, "ok")).toThrow(/HEAD/);
		const current = getQueueSummary(mainDir).requests.find(r => r.id === first.id)!;
		expect(current.status).toBe("VERIFYING");
		expect(current.merged_sha).toBe(merged.merged_sha);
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
		expect(() => issueReworkOrder(mainDir, "feat/a", "review")).toThrow(/TODO\.md/i);
	});

	test("direct merge refuses to replace a newly configured local board", () => {
		initQueue(mainDir, "", "main");
		const before = git(mainDir, "rev-parse", "HEAD");
		commitFile(devADir, "board.md", "dev content", "dev board");
		const { request } = submitMergeRequest(devADir, "board", "");
		humanGateOverride(mainDir, request.id, "approve", "reviewed", true);
		updateQueueConfig(mainDir, { todo_file: "board.md" });
		const board = path.join(mainDir, "board.md");
		fs.writeFileSync(board, "private note");
		expect(() => executeLocalMerge(mainDir, request.id)).toThrow(/board\.md/);
		expect(fs.readFileSync(board, "utf-8")).toBe("private note");
		expect(git(mainDir, "rev-parse", "HEAD")).toBe(before);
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
		humanGateOverride(mainDir, rwSens.request.id, "approve", "first commit only");
		commitFile(devBDir, "security_policy.ts", "export const p = 2;\n", "change security");
		const changed = issueReworkOrder(mainDir, "feat/b", "review again").request;
		expect(changed.status).toBe("BLOCKED_HUMAN");
		expect(changed.human_override).toBe(false);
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
		joinSession(devADir, "sess-1");
		let summary = getQueueSummary(mainDir);
		const peerBefore = summary.peers.find(p => p.branch === "feat/a");
		expect(peerBefore?.omp_pid).toBe(process.pid);

		updateHeartbeat(devADir, "offline", "sess-1");
		summary = getQueueSummary(mainDir);
		const peerAfter = summary.peers.find(p => p.branch === "feat/a");
		expect(peerAfter?.omp_pid).toBeNull();
		expect(peerAfter?.session_id).toBe("sess-1");
	});

	test("unsafeRollback preserves dirty worktree and extra commit during VERIFYING, blocks MR/task, and pauses queue", () => {
		const { paths } = initQueue(mainDir, "cmake --build build", "main");

		// Subcase A: Dirty tracked file introduced during VERIFYING
		commitFile(devADir, "dirty-case.txt", "from devA\n", "devA dirty case");
		const subA = submitMergeRequest(devADir, "dirty case", "");
		const dbA = openDb(paths.dbPath, false);
		try {
			const now = Date.now();
			const ins = dbA
				.query(
					"INSERT INTO todo_tasks(title, body, status, source_column, assigned_branch, assigned_worktree, merge_request_id, origin, note, board_dirty, created_at, updated_at, completed_at) " +
						"VALUES('任务A', '', 'IN_PROGRESS', 'in_progress', 'feat/a', ?, ?, 'agent', '', 0, ?, ?, 0)",
				)
				.run(devADir, subA.request.id, now, now);
			dbA.query("UPDATE merge_requests SET todo_task_id = ? WHERE id = ?").run(Number(ins.lastInsertRowid), subA.request.id);
		} finally {
			dbA.close();
		}

		claimNextRequest(mainDir);
		recordVerdict(mainDir, subA.request.id, "approved", "ok");
		const mergedA = executeLocalMerge(mainDir, subA.request.id);
		expect(mergedA.ok).toBe(true);
		const mergedShaA = git(mainDir, "rev-parse", "HEAD");

		// Introduce dirty modification on tracked file in main worktree
		fs.writeFileSync(path.join(mainDir, "README.txt"), "dirty local edit\n", "utf-8");

		const failDirty = finalizeVerification(mainDir, subA.request.id, false, "build failed with dirty tree");
		expect(failDirty.request.status).toBe("BLOCKED_HUMAN");
		expect(failDirty.rollbackNote).toContain("未执行自动 reset");
		expect(git(mainDir, "rev-parse", "HEAD")).toBe(mergedShaA);
		expect(fs.readFileSync(path.join(mainDir, "README.txt"), "utf-8")).toBe("dirty local edit\n");

		const dbCheckA = openDb(paths.dbPath, false);
		try {
			const metaA = getMeta(dbCheckA);
			expect(metaA.paused).toBe(true);
			const taskA = dbCheckA.query("SELECT status FROM todo_tasks WHERE merge_request_id = ?").get(subA.request.id) as {
				status: string;
			};
			expect(taskA.status).toBe("BLOCKED");
		} finally {
			dbCheckA.close();
		}

		// Clean main tree and unpause for Subcase B: Extra commit made on main during VERIFYING
		git(mainDir, "checkout", "--", "README.txt");
		setPausedState(mainDir, false);

		commitFile(devBDir, "extra-case.txt", "from devB\n", "devB extra commit case");
		const subB = submitMergeRequest(devBDir, "extra commit case", "");
		const dbB = openDb(paths.dbPath, false);
		try {
			const now = Date.now();
			const ins = dbB
				.query(
					"INSERT INTO todo_tasks(title, body, status, source_column, assigned_branch, assigned_worktree, merge_request_id, origin, note, board_dirty, created_at, updated_at, completed_at) " +
						"VALUES('任务B', '', 'IN_PROGRESS', 'in_progress', 'feat/b', ?, ?, 'agent', '', 0, ?, ?, 0)",
				)
				.run(devBDir, subB.request.id, now, now);
			dbB.query("UPDATE merge_requests SET todo_task_id = ? WHERE id = ?").run(Number(ins.lastInsertRowid), subB.request.id);
		} finally {
			dbB.close();
		}

		claimNextRequest(mainDir);
		recordVerdict(mainDir, subB.request.id, "approved", "ok");
		const mergedB = executeLocalMerge(mainDir, subB.request.id);
		expect(mergedB.ok).toBe(true);

		// Make an extra commit on main while VERIFYING
		const extraMainSha = commitFile(mainDir, "hotfix.txt", "manual commit during verify\n", "manual hotfix");

		const failExtra = finalizeVerification(mainDir, subB.request.id, false, "build failed with extra commit");
		expect(failExtra.request.status).toBe("BLOCKED_HUMAN");
		expect(failExtra.rollbackNote).toContain("未执行自动 reset");
		expect(git(mainDir, "rev-parse", "HEAD")).toBe(extraMainSha);

		const dbCheckB = openDb(paths.dbPath, false);
		try {
			const metaB = getMeta(dbCheckB);
			expect(metaB.paused).toBe(true);
			const taskB = dbCheckB.query("SELECT status FROM todo_tasks WHERE merge_request_id = ?").get(subB.request.id) as {
				status: string;
			};
			expect(taskB.status).toBe("BLOCKED");
		} finally {
			dbCheckB.close();
		}
	});

	test("executeLocalMerge strategy matrix: ff-only fail, no-ff two-parent, empty verify_cmd direct MERGED, and conflict auto-abort", () => {
		initQueue(mainDir, "", "main");

		// 1. no-ff produces a 2-parent merge commit even when fast-forward is possible, and empty verify_cmd goes directly to MERGED
		updateQueueConfig(mainDir, { merge_strategy: "no-ff", verify_cmd: "" });
		commitFile(devADir, "noff.txt", "noff content\n", "add noff");
		const subNoFf = submitMergeRequest(devADir, "noff merge", "");
		claimNextRequest(mainDir);
		recordVerdict(mainDir, subNoFf.request.id, "approved", "ok");
		const resNoFf = executeLocalMerge(mainDir, subNoFf.request.id);
		expect(resNoFf.ok).toBe(true);
		expect(resNoFf.request.status).toBe("MERGED");
		const parents = git(mainDir, "rev-list", "--parents", "-n", "1", "HEAD").split(/\s+/);
		expect(parents.length).toBe(3); // commit + 2 parents

		// 2. ff-only fails when main has diverged from devB
		updateQueueConfig(mainDir, { merge_strategy: "ff-only", verify_cmd: "" });
		commitFile(devBDir, "diverge-b.txt", "b side\n", "devB diverge");
		const subFfOnly = submitMergeRequest(devBDir, "ff-only fail", "");
		claimNextRequest(mainDir);
		recordVerdict(mainDir, subFfOnly.request.id, "approved", "ok");
		const headBeforeFfFail = git(mainDir, "rev-parse", "HEAD");
		const resFfOnly = executeLocalMerge(mainDir, subFfOnly.request.id);
		expect(resFfOnly.ok).toBe(false);
		expect(resFfOnly.request.status).toBe("CHANGES_REQUESTED");
		expect(git(mainDir, "rev-parse", "HEAD")).toBe(headBeforeFfFail);

		// 3. Real merge conflict during executeLocalMerge runs git merge --abort and leaves main worktree clean
		updateQueueConfig(mainDir, { merge_strategy: "ff-first", verify_cmd: "" });
		commitFile(devBDir, "conflict.txt", "branch B version\n", "devB conflict file");
		const subConf = submitMergeRequest(devBDir, "conflict case", "");
		claimNextRequest(mainDir);
		recordVerdict(mainDir, subConf.request.id, "approved", "approved before main conflict");

		// Main introduces conflicting edit on the exact same file after approval
		const mainConflictSha = commitFile(mainDir, "conflict.txt", "main conflicting version\n", "main conflict edit");
		const resConf = executeLocalMerge(mainDir, subConf.request.id);
		expect(resConf.ok).toBe(false);
		expect(resConf.error).toContain("abort");
		expect(resConf.request.status).toBe("CHANGES_REQUESTED");
		expect(git(mainDir, "rev-parse", "HEAD")).toBe(mainConflictSha);
		expect(git(mainDir, "status", "--porcelain")).toBe("");
		const mergeHead = spawnSync("git", ["-C", mainDir, "rev-parse", "-q", "--verify", "MERGE_HEAD"], { encoding: "utf-8" });
		expect(mergeHead.status).not.toBe(0);
	});

	test("reconcileStaleLocks recovers stale MERGING (dead PID) and VERIFYING (expired TTL) to BLOCKED_HUMAN + todo BLOCKED", () => {
		const { paths } = initQueue(mainDir, "echo build", "main");
		commitFile(devADir, "m1.ts", "export const m1 = 1;\n", "m1");
		const subA = submitMergeRequest(devADir, "m1", "");
		commitFile(devBDir, "m2.ts", "export const m2 = 2;\n", "m2");
		const subB = submitMergeRequest(devBDir, "m2", "");

		const db = openDb(paths.dbPath, false);
		try {
			const now = Date.now();
			const tA = db
				.query(
					"INSERT INTO todo_tasks(title, body, status, source_column, assigned_branch, assigned_worktree, merge_request_id, origin, note, board_dirty, created_at, updated_at, completed_at) " +
						"VALUES('MERGING任务', '', 'IN_REVIEW', 'in_review', 'feat/a', ?, ?, 'agent', '', 0, ?, ?, 0)",
				)
				.run(devADir, subA.request.id, now, now);
			const tB = db
				.query(
					"INSERT INTO todo_tasks(title, body, status, source_column, assigned_branch, assigned_worktree, merge_request_id, origin, note, board_dirty, created_at, updated_at, completed_at) " +
						"VALUES('VERIFYING任务', '', 'IN_REVIEW', 'in_review', 'feat/b', ?, ?, 'agent', '', 0, ?, ?, 0)",
				)
				.run(devBDir, subB.request.id, now, now);

			db.query("UPDATE merge_requests SET status = 'MERGING', claimed_by_pid = 99999999, todo_task_id = ?, updated_at = ? WHERE id = ?").run(
				Number(tA.lastInsertRowid),
				now,
				subA.request.id,
			);
			db.query("UPDATE merge_requests SET status = 'VERIFYING', claimed_by_pid = NULL, todo_task_id = ?, updated_at = ? WHERE id = ?").run(
				Number(tB.lastInsertRowid),
				now - 2000 * 1000,
				subB.request.id,
			);

			const recovered = reconcileStaleLocks(db);
			expect(recovered).toBe(2);

			const mrA = db.query("SELECT status, claimed_by_pid FROM merge_requests WHERE id = ?").get(subA.request.id) as any;
			const mrB = db.query("SELECT status, claimed_by_pid FROM merge_requests WHERE id = ?").get(subB.request.id) as any;
			expect(mrA.status).toBe("BLOCKED_HUMAN");
			expect(mrA.claimed_by_pid).toBeNull();
			expect(mrB.status).toBe("BLOCKED_HUMAN");
			expect(mrB.claimed_by_pid).toBeNull();

			const taskRowA = db.query("SELECT status, board_dirty FROM todo_tasks WHERE id = ?").get(Number(tA.lastInsertRowid)) as any;
			const taskRowB = db.query("SELECT status, board_dirty FROM todo_tasks WHERE id = ?").get(Number(tB.lastInsertRowid)) as any;
			expect(taskRowA.status).toBe("BLOCKED");
			expect(taskRowA.board_dirty).toBe(1);
			expect(taskRowB.status).toBe("BLOCKED");
			expect(taskRowB.board_dirty).toBe(1);
		} finally {
			db.close();
		}
	});

	test("bug regressions: SUPERSEDED guard, REJECTED task non-resurrection, CHANGES_REQUESTED same-SHA dedupe, secondary offline guard, config guards, resume wake", () => {
		const { paths } = initQueue(mainDir, "", "main");

		// 1. CHANGES_REQUESTED same-SHA duplicate:true without incrementing round
		commitFile(devADir, "dedupe.ts", "export const d = 1;\n", "d1");
		const sub1 = submitMergeRequest(devADir, "d1", "");
		claimNextRequest(mainDir);
		const cr = recordVerdict(mainDir, sub1.request.id, "changes_requested", "fix lint");
		expect(cr.request.status).toBe("CHANGES_REQUESTED");

		const dupCr = submitMergeRequest(devADir, "resubmit same sha", "");
		expect(dupCr.duplicate).toBe(true);
		expect(dupCr.request.id).toBe(sub1.request.id);
		expect(dupCr.request.status).toBe("CHANGES_REQUESTED");
		expect(dupCr.request.round).toBe(1);

		// 2. SUPERSEDED blocks reject and requeue
		commitFile(devADir, "dedupe.ts", "export const d = 2;\n", "d2");
		const sub2 = submitMergeRequest(devADir, "d2", "");
		expect(sub2.duplicate).toBe(false);
		expect(sub2.request.round).toBe(2);
		expect(() => humanGateOverride(mainDir, sub1.request.id, "reject", "too late")).toThrow(/SUPERSEDED/);
		expect(() => humanGateOverride(mainDir, sub1.request.id, "requeue", "too late")).toThrow(/SUPERSEDED/);

		// 3. REJECTED task must not resurrect on syncTodoTaskOnMrChange or requeue
		const db = openDb(paths.dbPath, false);
		let rejectedTaskId = 0;
		try {
			const now = Date.now();
			const ins = db
				.query(
					"INSERT INTO todo_tasks(title, body, status, source_column, assigned_branch, assigned_worktree, merge_request_id, origin, note, board_dirty, created_at, updated_at, completed_at) " +
						"VALUES('不可复活任务', '', 'IN_PROGRESS', 'in_progress', 'feat/a', ?, ?, 'agent', '', 0, ?, ?, 0)",
				)
				.run(devADir, sub2.request.id, now, now);
			rejectedTaskId = Number(ins.lastInsertRowid);
			db.query("UPDATE merge_requests SET todo_task_id = ? WHERE id = ?").run(rejectedTaskId, sub2.request.id);
		} finally {
			db.close();
		}

		humanGateOverride(mainDir, sub2.request.id, "reject", "cancel task");
		const dbCheckRej = openDb(paths.dbPath, false);
		try {
			const tAfterRej = dbCheckRej.query("SELECT status FROM todo_tasks WHERE id = ?").get(rejectedTaskId) as any;
			expect(tAfterRej.status).toBe("REJECTED");

			const syncRes = syncTodoTaskOnMrChange(dbCheckRej, sub2.request.id, "QUEUED", 2, "try resurrect");
			expect(syncRes).toBeNull();
			const tAfterSync = dbCheckRej.query("SELECT status FROM todo_tasks WHERE id = ?").get(rejectedTaskId) as any;
			expect(tAfterSync.status).toBe("REJECTED");
		} finally {
			dbCheckRej.close();
		}

		humanGateOverride(mainDir, sub2.request.id, "requeue", "requeue mr");
		const dbCheckReq = openDb(paths.dbPath, false);
		try {
			const tAfterReq = dbCheckReq.query("SELECT status FROM todo_tasks WHERE id = ?").get(rejectedTaskId) as any;
			expect(tAfterReq.status).toBe("REJECTED");
		} finally {
			dbCheckReq.close();
		}

		// 4. setPausedState(false) enqueues review_ready wake signal when QUEUED/APPROVED MR exists
		setPausedState(mainDir, true, "pause test");
		const dbPause = openDb(paths.dbPath, false);
		try {
			dbPause.query("DELETE FROM wake_signals").run();
		} finally {
			dbPause.close();
		}
		setPausedState(mainDir, false);
		const dbResume = openDb(paths.dbPath, false);
		try {
			const wake = dbResume
				.query("SELECT kind, request_id, target_role FROM wake_signals WHERE consumed_at IS NULL AND target_role = 'main'")
				.get() as any;
			expect(wake).toBeTruthy();
			expect(wake.kind).toBe("review_ready");
			expect(wake.request_id).toBe(sub2.request.id);
		} finally {
			dbResume.close();
		}

		// 5. Secondary instance offline heartbeat must NOT clear another live primary omp_pid
		joinSession(devADir, "primary-sess");
		const fakePrimaryPid = process.pid + 12345;
		const dbPeer = openDb(paths.dbPath, false);
		try {
			dbPeer.query("UPDATE peers SET omp_pid = ?, session_id = 'primary-sess', agent_state = 'idle' WHERE branch = 'feat/a'").run(fakePrimaryPid);
		} finally {
			dbPeer.close();
		}
		updateHeartbeat(devADir, "offline", "secondary");
		const dbPeerCheck = openDb(paths.dbPath, false);
		try {
			const peerRow = dbPeerCheck.query("SELECT omp_pid, session_id, agent_state FROM peers WHERE branch = 'feat/a'").get() as any;
			expect(peerRow.omp_pid).toBe(fakePrimaryPid);
			expect(peerRow.session_id).toBe("primary-sess");
			expect(peerRow.agent_state).toBe("idle");
		} finally {
			dbPeerCheck.close();
		}

		// 6. updateQueueConfig rejects empty todo_file and path traversal, and refreshes peers.role on target_branch change
		expect(() => updateQueueConfig(mainDir, { todo_file: "" })).toThrow(/todo_file|不能为空/);
		expect(() => updateQueueConfig(mainDir, { todo_file: "   " })).toThrow(/todo_file|不能为空/);
		expect(() => updateQueueConfig(mainDir, { todo_file: "../escape.md" })).toThrow(/越界|todo_file/);
		expect(() => updateQueueConfig(mainDir, { todo_file: path.resolve(tmp, "abs.md") })).toThrow(/相对|绝对/);

		updateQueueConfig(mainDir, { target_branch: "feat/a" });
		const summaryAfterTarget = getQueueSummary(mainDir);
		expect(summaryAfterTarget.peers.find(p => p.branch === "feat/a")?.role).toBe("main");
		expect(summaryAfterTarget.peers.find(p => p.branch === "main")?.role).toBe("dev");
	});

	test("todoAssign filters <=0 id/cardLine and validates both-positive same-card vs conflicting targets", () => {
		initQueue(mainDir, "", "main");
		joinSession(devADir, "s-a");
		joinSession(devBDir, "s-b");
		todoSync(mainDir, true);

		const t1 = todoAdd(mainDir, "Store任务一").task.id;
		const t2 = todoAdd(mainDir, "Store任务二").task.id;
		const todoPath = path.join(mainDir, "TODO.md");
		const orig = fs.readFileSync(todoPath, "utf-8");
		fs.writeFileSync(todoPath, orig.replace("## 待做\n", "## 待做\n- [ ] Store手填卡\n"), "utf-8");

		const lineOf = (sub: string) => fs.readFileSync(todoPath, "utf-8").split(/\r?\n/).findIndex(l => l.includes(sub)) + 1;

		// 1) id=0 + a hand-written card from the current snapshot
		const card = todoStatus(mainDir).untracked_cards[0]!;
		const r1 = todoAssign(mainDir, { id: 0, cardLine: card.line_no, cardFingerprint: card.fingerprint, branch: "feat/a" });
		expect(r1.ok).toBe(true);
		expect(r1.task.title).toBe("Store手填卡");
		todoUnbind(mainDir, r1.task.id, false, "free");

		// 2) id=positive + cardLine=0 -> only --id passed, succeeds
		const r2 = todoAssign(mainDir, { id: t1, cardLine: 0, branch: "feat/a" });
		expect(r2.ok).toBe(true);
		expect(r2.task.id).toBe(t1);
		todoUnbind(mainDir, t1, true, "requeue");

		// 3) Both positive pointing to SAME card -> passes both to Python and succeeds
		const r3 = todoAssign(mainDir, { id: t1, cardLine: lineOf(`[T${t1}]`), branch: "feat/a" });
		expect(r3.ok).toBe(true);
		expect(r3.task.id).toBe(t1);

		// 4) Both positive pointing to DIFFERENT cards -> Python rejects
		expect(() => todoAssign(mainDir, { id: t1, cardLine: lineOf(`[T${t2}]`), branch: "feat/b" })).toThrow(/不一致/);

		// 5) Both <= 0 -> Python rejects with clear error
		expect(() => todoAssign(mainDir, { id: 0, cardLine: -1, branch: "feat/b" })).toThrow(/正整数/);
	});
});
