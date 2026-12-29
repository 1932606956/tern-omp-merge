import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { executeAgyAction } from "../omp-extension/agy-core";
import { parseCliRequest, runTeamActionCli } from "../omp-extension/team-action";
import {
	claimNextRequest,
	getConfigInspection,
	getMeta,
	initQueue,
	openDb,
	planAndUpdateConfig,
	publishAgy,
	runGit,
	submitMergeRequest,
	todoStatus,
	updateQueueConfig,
} from "../omp-extension/store";

const extension = path.resolve(import.meta.dir, "../omp-extension");
const session = "agy:00000000-0000-4000-8000-000000000001";
const role = "google/gemini-decision-1";

function git(cwd: string, ...args: string[]) {
	const r = runGit(cwd, ["-c", "user.name=Test", "-c", "user.email=test@example.org", "-c", "commit.gpgSign=false", ...args]);
	if (r.status) throw new Error(r.stderr);
}

test("agy verdict uses the native operator judge and refuses an expired binding even after positive scores", async () => {
	const tmp = mkdtempSync(path.join(tmpdir(), "team-verdict-"));
	const agent = path.join(tmp, "agent");
	const dev = path.join(tmp, "dev");
	const main = path.join(tmp, "main");
	try {
		mkdirSync(agent);
		mkdirSync(main);
		git(main, "init", "-q", "-b", "main");
		git(main, "commit", "--allow-empty", "-qm", "base");
		git(main, "worktree", "add", "-q", "-b", "feat/test", dev);
		writeFileSync(path.join(dev, "security.ts"), "const privateSource = 1;\n");
		git(dev, "add", "security.ts");
		git(dev, "commit", "-qm", "new behavior");
		const { paths } = initQueue(main);
		updateQueueConfig(main, { judge_model: role, judge_policy: "tiered", verify_cmd: "echo verify" });
		const { request } = submitMergeRequest(dev, "tested", "unit passed");
		expect(claimNextRequest(main).request?.status).toBe("REVIEWING");
		const db = openDb(paths.dbPath);
		let calls = 0;
		const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(req) {
			const { questions } = await req.json() as { questions: Record<string, { type: string }> };
			if (++calls === 1) db.query("UPDATE peers SET updated_at=0 WHERE role='main'").run();
			return Response.json({ answers: Object.fromEntries(Object.entries(questions).map(([k, q], i) => [k, q.type === "choice"
				? { type: "choice", choice: "clear", probabilities: { clear: 1 }, confidence: 1 }
				: { type: "noul", noul: [0.923, 0.869, 0.99][i] }])) });
		} });
		try {
			// Real SDK, isolated operator profile, loopback-only endpoint. Never inherit provider credentials.
			writeFileSync(path.join(agent, "config.yml"), "modelRoles:\n  judge: " + role + "\n");
			writeFileSync(path.join(agent, "models.yml"), "providers:\n  google:\n    apiKey: private-test-key\n    baseUrl: http://127.0.0.1:" + server.port + "\n");
			const settings = async (mode: string, current: string, candidate?: string, cwd = main, commonDir = paths.commonDir) => {
				const p = Bun.spawn([process.execPath, "--no-env-file", "--no-install", path.join(extension, "team-verdict.ts"), "--judge-settings"], {
					cwd: extension, windowsHide: true, stdout: "pipe", stderr: "ignore",
					env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, HOME: tmp, USERPROFILE: tmp,
						TEMP: tmp, TMP: tmp, PI_CODING_AGENT_DIR: agent, OMP_MERGE_CONFIG: "off" },
					stdin: new Blob([JSON.stringify({ mode, cwd, commonDir, current, candidate })]),
				});
				const output = await new Response(p.stdout).text();
				expect(output).not.toContain("private-test-key");
				const result = JSON.parse(output);
				expect(await p.exited).toBe(result.ok ? 0 : 1);
				return result;
			};
			const policy = () => getMeta(db).judge_model;
			expect((await settings("disable", role, undefined, dev)).ok).toBe(false);
			expect((await settings("disable", role, undefined, main, dev)).ok).toBe(false);
			expect((await settings("disable", "")).ok).toBe(false);
			expect(policy()).toBe(role);
			expect((await settings("disable", role)).ok).toBe(true);
			expect((await settings("preview", "")).role).toBe(role);
			expect((await settings("enable", "", "other/model")).ok).toBe(false);
			expect(policy()).toBe("");
			expect((await settings("enable", "", role)).ok).toBe(true);
			expect(policy()).toBe(role);
			expect(calls).toBe(0);
			db.query("INSERT INTO session_bindings SELECT worktree_key, ? FROM peers WHERE role='main'").run(session);
			const heartbeat = () => db.query("UPDATE peers SET omp_pid=?, session_id=?, updated_at=? WHERE role='main'")
				.run(process.pid, session, Date.now());
			const invoke = async (session_id: string) => {
				const proc = Bun.spawn([process.execPath, "--no-env-file", "--no-install", path.join(extension, "team-verdict.ts")], {
					cwd: extension, windowsHide: true, stdout: "pipe", stderr: "pipe",
					env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, HOME: tmp, USERPROFILE: tmp,
						TEMP: tmp, TMP: tmp, PI_CODING_AGENT_DIR: agent, OMP_MERGE_CONFIG: "off" },
					stdin: new Blob([JSON.stringify({ cwd: paths.toplevel, pid: process.pid, session_id, request_id: request.id,
						verdict: "approved", feedback: "reviewed authorization and negative tests" })]),
				});
				const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
				expect(out + err).not.toContain("private-test-key");
				const result = JSON.parse(out);
				expect(code).toBe(result.ok ? 0 : 1);
				return result;
			};
			heartbeat();
			expect((await invoke(session.slice(4))).ok).toBe(false);
			expect(calls).toBe(0);
			expect((await invoke(session)).ok).toBe(false);
			expect(calls).toBe(1);
			expect(db.query("SELECT status FROM merge_requests WHERE id=?").get(request.id)).toEqual({ status: "REVIEWING" });
			heartbeat();
			const result = await invoke(session);
			expect(result.request.status).toBe("APPROVED");
			expect(result.request.review_feedback).toContain("sensitive=0.99");
			expect(result.request.human_override).toBe(false);
			expect(result.request.review_detail?.sensitive_applicable).toBe(true);
			expect(result.request.review_detail?.thresholds).toEqual({ review_pct: 85, tests_pct: 80, sensitive_pct: 85 });
		} finally {
			server.stop(true);
			db.close();
		}
	} finally {
		rmSync(tmp, { recursive: true, force: true });
	}
}, 60_000);

test("agy main verdict honors custom tiered thresholds, non-sensitive review_detail, and agy config-update permission boundaries", async () => {
	const tmp = mkdtempSync(path.join(tmpdir(), "team-verdict-cfg-"));
	const agent = path.join(tmp, "agent");
	const dev = path.join(tmp, "dev");
	const main = path.join(tmp, "main");
	try {
		mkdirSync(agent);
		mkdirSync(main);
		git(main, "init", "-q", "-b", "main");
		git(main, "commit", "--allow-empty", "-qm", "base");
		git(main, "worktree", "add", "-q", "-b", "feat/agy-cfg", dev);
		writeFileSync(path.join(dev, "module.ts"), "export const ok = true;\n");
		git(dev, "add", "module.ts");
		git(dev, "commit", "-qm", "plain feature");
		const { paths } = initQueue(main);
		updateQueueConfig(main, {
			judge_model: role,
			judge_policy: "tiered",
			judge_review_pct: 90,
			judge_tests_pct: 85,
			judge_sensitive_pct: 92,
			verify_cmd: "echo verify",
		});

		const { request } = submitMergeRequest(dev, "plain feature", "tests passed");
		expect(claimNextRequest(main).request?.status).toBe("REVIEWING");
		const db = openDb(paths.dbPath);
		let scoreReview = 0.88;
		let scoreTests = 0.86;
		const seenNoulCounts: number[] = [];
		const server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			async fetch(req) {
				const { questions } = (await req.json()) as { questions: Record<string, { type: string }> };
				const noulScores = [scoreReview, scoreTests];
				let idx = 0;
				seenNoulCounts.push(Object.values(questions).filter(q => q.type === "noul").length);
				return Response.json({
					answers: Object.fromEntries(
						Object.entries(questions).map(([k, q]) => [
							k,
							q.type === "choice"
								? { type: "choice", choice: "clear", probabilities: { clear: 1 }, confidence: 1 }
								: { type: "noul", noul: noulScores[idx++] ?? 0.95 },
						]),
					),
				});
			},
		});
		try {
			writeFileSync(path.join(agent, "config.yml"), "modelRoles:\n  judge: " + role + "\n");
			writeFileSync(
				path.join(agent, "models.yml"),
				"providers:\n  google:\n    apiKey: private-test-key\n    baseUrl: http://127.0.0.1:" + server.port + "\n",
			);
			db.query("INSERT INTO session_bindings SELECT worktree_key, ? FROM peers WHERE role='main'").run(session);
			db.query("UPDATE peers SET omp_pid=?, session_id=?, updated_at=?, agent_state='idle' WHERE role='main'").run(
				process.pid,
				session,
				Date.now(),
			);

			const invoke = async (feedback: string) => {
				const proc = Bun.spawn([process.execPath, "--no-env-file", "--no-install", path.join(extension, "team-verdict.ts")], {
					cwd: extension,
					windowsHide: true,
					stdout: "pipe",
					stderr: "pipe",
					env: {
						PATH: process.env.PATH,
						SystemRoot: process.env.SystemRoot,
						HOME: tmp,
						USERPROFILE: tmp,
						TEMP: tmp,
						TMP: tmp,
						PI_CODING_AGENT_DIR: agent,
						OMP_MERGE_CONFIG: "off",
					},
					stdin: new Blob([
						JSON.stringify({
							cwd: paths.toplevel,
							pid: process.pid,
							session_id: session,
							request_id: request.id,
							verdict: "approved",
							feedback,
						}),
					]),
				});
				const [out, code] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
				const result = JSON.parse(out);
				expect(code).toBe(result.ok ? 0 : 1);
				return result;
			};

			// 1) 88% review fails against custom 90% threshold -> QUEUED round 2; sensitive question NOT sent
			const fail = await invoke("first pass check");
			expect(fail.request.status).toBe("QUEUED");
			expect(fail.request.round).toBe(2);
			expect(seenNoulCounts[0]).toBe(2);
			expect(fail.request.review_detail.sensitive_applicable).toBe(false);
			expect(fail.request.review_detail.scores.sensitive).toBeNull();
			expect(fail.request.review_detail.thresholds).toEqual({ review_pct: 90, tests_pct: 85, sensitive_pct: 92 });

			// 2) 90% review + 85% tests passes against custom 90/85 thresholds
			expect(claimNextRequest(main, false, process.pid).request?.status).toBe("REVIEWING");
			scoreReview = 0.9;
			scoreTests = 0.85;
			const pass = await invoke("second pass with full evidence");
			expect(pass.request.status).toBe("APPROVED");
			expect(pass.request.review_detail.sensitive_applicable).toBe(false);
			expect(pass.request.review_detail.scores.sensitive).toBeNull();

			// 3) agy config permission boundary: read-only on dev, safe write on main, hard-deny weakening & judge_model
			expect(getConfigInspection(dev, { sessionId: session, pid: process.pid, agentKind: "main" }).permissions.can_write).toBe(false);
			const safeAdd = planAndUpdateConfig(
				main,
				{ blocked_globs_add: ["ops/agy/**"] },
				{
					sessionId: session,
					pid: process.pid,
					agentKind: "main",
					channel: "agy-cli",
					allowWeakening: false,
					allowJudgeModel: false,
				},
			);
			expect(safeAdd.applied).toBe(true);
			expect(safeAdd.after.blocked_globs).toContain("ops/agy/**");
			expect(() =>
				planAndUpdateConfig(
					main,
					{ judge_review_pct: 75 },
					{
						sessionId: session,
						pid: process.pid,
						agentKind: "main",
						channel: "agy-cli",
						allowWeakening: false,
						allowJudgeModel: false,
					},
				),
			).toThrow(/削弱|确认/);
			expect(() =>
				planAndUpdateConfig(
					dev,
					{ blocked_globs_add: ["dev/nope/**"] },
					{
						sessionId: session,
						pid: process.pid,
						agentKind: "main",
						channel: "agy-cli",
						allowWeakening: false,
						allowJudgeModel: false,
					},
				),
			).toThrow(/集成分支|主.*分支|只读/);

			// Unbound agy CLI call to team-action.ts config-update is rejected
			const unboundProc = Bun.spawn(
				[process.execPath, "--no-env-file", "--no-install", path.join(extension, "team-action.ts"), "config-update", "{}"],
				{ cwd: dev, windowsHide: true, stdout: "pipe", stderr: "pipe", env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot } },
			);
			const unboundOut = JSON.parse(await new Response(unboundProc.stdout).text());
			expect(await unboundProc.exited).toBe(1);
			expect(unboundOut.ok).toBe(false);
		} finally {
			server.stop(true);
			db.close();
		}
	} finally {
		rmSync(tmp, { recursive: true, force: true });
	}
}, 60_000);

test("team-action.ts decouples read-only ops (status/board/config-get/work), supports --json-stdin, and enforces fail-closed writes & security red lines", async () => {
	const tmp = mkdtempSync(path.join(tmpdir(), "team-action-core-"));
	const uninit = path.join(tmp, "uninit");
	const main = path.join(tmp, "main");
	const dev = path.join(tmp, "dev");
	const mainSid = "agy:aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
	const devSid = "agy:bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
	try {
		mkdirSync(uninit);
		git(uninit, "init", "-q", "-b", "main");
		git(uninit, "commit", "--allow-empty", "-qm", "base");

		mkdirSync(main);
		git(main, "init", "-q", "-b", "main");
		git(main, "commit", "--allow-empty", "-qm", "base");
		git(main, "worktree", "add", "-q", "-b", "feat/core-dev", dev);

		const spawnCli = async (cwd: string, argv: string[], stdin?: string, env?: Record<string, string | undefined>) => {
			const proc = Bun.spawn(
				[process.execPath, "--no-env-file", "--no-install", path.join(extension, "team-action.ts"), ...argv],
				{
					cwd,
					windowsHide: true,
					stdout: "pipe",
					stderr: "pipe",
					env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, TEMP: tmp, TMP: tmp, ...(env ?? {}) },
					...(stdin !== undefined ? { stdin: new Blob([stdin]) } : {}),
				},
			);
			const [stdout, stderr, code] = await Promise.all([
				new Response(proc.stdout).text(),
				new Response(proc.stderr).text(),
				proc.exited,
			]);
			return { code, data: JSON.parse(stdout), stderr };
		};

		// 1) Read-only ops on uninitialized repo succeed with zero DB creation
		for (const op of ["status", "board", "config-get", "work"]) {
			const res = await spawnCli(uninit, [op]);
			expect(res.code).toBe(0);
			expect(res.data.initialized).toBe(false);
			expect(res.data.permissions.can_write).toBe(false);
		}
		expect(existsSync(path.join(uninit, ".git", "omp-merge-queue"))).toBe(false);

		// 2) --json-stdin read-only (with BOM) and forbidden human-only ops hard rejected
		const bomRead = await spawnCli(uninit, ["--json-stdin"], "\uFEFF" + JSON.stringify({ op: "status", args: {} }));
		expect(bomRead.code).toBe(0);
		expect(bomRead.data.initialized).toBe(false);

		for (const forbidden of ["approve", "reject", "requeue", "judge", "resume", "join", "leave", "restore"]) {
			const res = await spawnCli(uninit, ["--json-stdin"], JSON.stringify({ op: forbidden, args: {} }));
			expect(res.code).toBe(1);
			expect(res.data.ok).toBe(false);
			expect(res.data.error).toContain("人工");
		}

		// 3) Init requires TERN_PANE before DB exists
		expect(() => executeAgyAction({ op: "init", cwd: main, args: { verify_cmd: "echo ok" } }, { env: {} })).toThrow(/TERN_PANE|初始化/);
		const inited = executeAgyAction(
			{ op: "init", cwd: main, args: { verify_cmd: "echo ok" } },
			{ env: { TERN_PANE: "77" } },
		);
		expect(inited.ok).toBe(true);
		expect(inited.initialized_now).toBe(true);
		expect(inited.meta.verify_cmd).toBe("echo ok");

		// 4) Dev branch read-only board & config-get work even when unbound via real CLI
		const devBoardCli = await spawnCli(dev, ["board"]);
		expect(devBoardCli.code).toBe(0);
		expect(devBoardCli.data.initialized).toBe(true);
		expect(devBoardCli.data.permissions.can_write).toBe(false);

		const devCfgCli = await spawnCli(dev, ["config-get", "--export", "src/auth/x.ts"]);
		expect(devCfgCli.code).toBe(0);
		expect(devCfgCli.data.sensitive_test.hits).toContain("src/auth/x.ts");
		expect(devCfgCli.data.portable_export.schema).toBe("tern-omp-merge-config/v1");
		expect(devCfgCli.data.permissions.can_write).toBe(false);

		// 5) Bind main and dev agy sessions and exercise full safe write surface via agy-core + runTeamActionCli
		publishAgy(main, mainSid, { pid: process.pid, pane: 77 }, "idle", true);
		publishAgy(dev, devSid, { pid: process.pid, pane: 78 }, "idle", true);

		const mainDeps = {
			env: { TERN_PANE: "77" },
			verifyAgySession: (pid: number) => ({ sid: mainSid, pid }),
		};
		const devDeps = {
			env: { TERN_PANE: "78" },
			verifyAgySession: (pid: number) => ({ sid: devSid, pid }),
		};

		// Wrong TERN_PANE rejected
		expect(() =>
			executeAgyAction({ op: "sync", cwd: main, args: { init_board: true } }, { ...mainDeps, env: { TERN_PANE: "999" } }),
		).toThrow(/窗格/);

		// Expired heartbeat (>20s) and future-dated heartbeat (<0) both rejected
		expect(() =>
			executeAgyAction(
				{ op: "sync", cwd: main, args: { init_board: true } },
				{ ...mainDeps, now: () => Date.now() + 25_000 },
			),
		).toThrow(/心跳/);
		expect(() =>
			executeAgyAction(
				{ op: "sync", cwd: main, args: { init_board: true } },
				{ ...mainDeps, now: () => Date.now() - 5_000 },
			),
		).toThrow(/心跳/);

		// Sync, add (single + 1-step assign + batch), assign with note, manual card with note, unbind, budget, pause + claim --force
		const synced = executeAgyAction({ op: "sync", cwd: main, args: { init_board: true } }, mainDeps);
		expect(synced.sync.created).toBe(true);

		const batch = executeAgyAction(
			{
				op: "add",
				cwd: main,
				args: {
					items: [
						{ title: "Batch A", body: "sub a" },
						{ title: "", body: "invalid empty title" },
						{ title: "Batch B", branch: "feat/core-dev", assign: true },
					],
				},
			},
			mainDeps,
		);
		expect(batch.ok).toBe(false);
		expect(batch.results.length).toBe(2);
		expect(batch.errors.length).toBe(1);
		const assignedTaskId = batch.results[1].task.id;

		// Unbind with requeue, then re-assign with note via legacy CLI parser
		const unbound = executeAgyAction(
			{ op: "unbind", cwd: main, args: { task_id: assignedTaskId, requeue_board: true, note: "rebalance" } },
			mainDeps,
		);
		expect(unbound.task.status).toBe("PENDING");

		const assigned = executeAgyAction(
			{ op: "assign", cwd: main, args: { task_id: assignedTaskId, branch: "feat/core-dev", note: "check edge case" } },
			mainDeps,
		);
		expect(assigned.task.status).toBe("IN_PROGRESS");
		expect(assigned.task.note).toContain("check edge case");

		// Member auto budget (0..8)
		const budgetRes = executeAgyAction({ op: "budget", cwd: main, args: { count: 3 } }, mainDeps);
		expect(budgetRes.budget).toBe(3);
		expect(parseCliRequest(["member", "auto", "2"])).toEqual({ op: "budget", args: { count: "2" }, channel: "cli" });
		expect(parseCliRequest(["member", "feat/x", "agy", "new", "--task=bootstrap"])).toEqual({
			op: "member",
			args: { branch: "feat/x", agent: "agy", create: true, task: "bootstrap" },
			channel: "cli",
		});

		// Dev submit allows optional/empty test_notes and rejects unknown keys
		writeFileSync(path.join(dev, "a.ts"), "export const a = 1;\n");
		git(dev, "add", "a.ts");
		git(dev, "commit", "-qm", "feat: a");

		expect(() =>
			executeAgyAction({ op: "submit", cwd: dev, args: { summary: "bad", extra: 1 } }, devDeps),
		).toThrow(/未知参数/);

		const submitted = executeAgyAction({ op: "submit", cwd: dev, args: { summary: "feat a without test_notes" } }, devDeps);
		expect(submitted.request.status).toBe("QUEUED");
		expect(submitted.request.test_notes).toBe("");

		// Pause blocks normal claim & dispatch ops, while claim --force -> verdict -> merge -> finish completes end-to-end
		const paused = executeAgyAction({ op: "pause", cwd: main, args: { reason: "maintenance" } }, mainDeps);
		expect(paused.paused).toBe(true);
		expect(() => executeAgyAction({ op: "claim", cwd: main, args: {} }, mainDeps)).toThrow(/暂停/);
		expect(() => executeAgyAction({ op: "add", cwd: main, args: { title: "blocked while paused" } }, mainDeps)).toThrow(/暂停/);
		expect(() => executeAgyAction({ op: "rework", cwd: main, args: { source_branch: "feat/core-dev", feedback: "blocked" } }, mainDeps)).toThrow(/暂停/);

		const forcedClaim1 = executeAgyAction({ op: "claim", cwd: main, args: { force: true } }, mainDeps);
		expect(forcedClaim1.claimed).toBe(true);
		expect(forcedClaim1.request.status).toBe("REVIEWING");
		const pausedReqId = forcedClaim1.request.id;

		// Paused verdict: changes_requested releases REVIEWING cleanly instead of stranding the lock
		const pausedRework = executeAgyAction(
			{ op: "verdict", cwd: main, args: { request_id: pausedReqId, verdict: "changes_requested", feedback: "add second line" } },
			mainDeps,
		);
		expect(pausedRework.ok).toBe(true);
		expect(pausedRework.request.status).toBe("CHANGES_REQUESTED");

		// Dev submits fix commit; main completes paused claim(force=true) -> verdict(approved) -> merge -> finish(passed=true)
		writeFileSync(path.join(dev, "a.ts"), "export const a = 2;\n");
		git(dev, "add", "a.ts");
		git(dev, "commit", "-qm", "feat: a v2");
		publishAgy(dev, devSid, { pid: process.pid, pane: 78 }, "idle", false);
		publishAgy(main, mainSid, { pid: process.pid, pane: 77 }, "idle", false);

		const resubmitted = executeAgyAction({ op: "submit", cwd: dev, args: { summary: "feat a v2", test_notes: "checked" } }, devDeps);
		expect(resubmitted.request.status).toBe("QUEUED");

		const forcedClaim2 = executeAgyAction({ op: "claim", cwd: main, args: { force: true } }, mainDeps);
		expect(forcedClaim2.claimed).toBe(true);
		expect(forcedClaim2.request.status).toBe("REVIEWING");

		const pausedApprove = executeAgyAction(
			{ op: "verdict", cwd: main, args: { request_id: forcedClaim2.request.id, verdict: "approved", feedback: "reviewed v2 clean" } },
			mainDeps,
		);
		expect(pausedApprove.ok).toBe(true);
		expect(pausedApprove.request.status).toBe("APPROVED");

		const pausedMerge = executeAgyAction({ op: "merge", cwd: main, args: { request_id: forcedClaim2.request.id } }, mainDeps);
		expect(pausedMerge.ok).toBe(true);
		expect(pausedMerge.request.status).toBe("VERIFYING");

		const pausedFinish = executeAgyAction(
			{ op: "finish", cwd: main, args: { request_id: forcedClaim2.request.id, passed: true, log: "echo ok passed" } },
			mainDeps,
		);
		expect(pausedFinish.request.status).toBe("MERGED");

		// Manual card dispatch parsing & positional compatibility check
		const todoPath = path.join(main, "TODO.md");
		const origTodo = await Bun.file(todoPath).text();
		const todoText = origTodo.replace("## 待做", "## 待做\n- [ ] Manual card for agy");
		writeFileSync(todoPath, todoText);
		const boardSnap = todoStatus(main);
		const manualCard = boardSnap.untracked_cards.find(c => c.title.includes("Manual card for agy"));
		expect(manualCard).toBeDefined();
		expect(
			parseCliRequest(["card", "feat/core-dev", String(manualCard!.line_no), manualCard!.fingerprint, "note", "here"]),
		).toEqual({
			op: "card",
			args: {
				branch: "feat/core-dev",
				card_line: manualCard!.line_no,
				card_fingerprint: manualCard!.fingerprint,
				note: "note here",
			},
			channel: "cli",
		});

		// Config-update dry_run preview allowed on weakening; real apply rejected
		const dryWeak = runTeamActionCli(
			["--json-stdin"],
			mainDeps,
			() => JSON.stringify({ op: "config-update", cwd: main, args: { dry_run: true, blocked_globs_remove: ["*auth*"] } }),
		) as any;
		expect(dryWeak.dry_run).toBe(true);
		expect(dryWeak.is_weakening).toBe(true);
		expect(dryWeak.applied).toBe(false);

		expect(() =>
			runTeamActionCli(
				["--json-stdin"],
				mainDeps,
				() => JSON.stringify({ op: "config-update", cwd: main, args: { blocked_globs_remove: ["*auth*"] } }),
			),
		).toThrow(/削弱|确认/);
	} finally {
		rmSync(tmp, { recursive: true, force: true });
	}
}, 60_000);
