import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import {
	claimNextRequest,
	getConfigInspection,
	getMeta,
	initQueue,
	openDb,
	planAndUpdateConfig,
	runGit,
	submitMergeRequest,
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
