import { createMcpHandler } from "../omp-extension/mcp-server";
import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import {
	initQueue,
	publishAgy,
	runGit,
	submitMergeRequest,
	updateQueueConfig,
} from "../omp-extension/store";

const repoRoot = path.resolve(import.meta.dir, "..");
const mcpServerPath = path.join(repoRoot, "omp-extension", "mcp-server.ts");
const pluginDir = path.join(repoRoot, "agy-plugin");
const installScriptPath = path.join(repoRoot, "scripts", "install_agy_plugin.ps1");

function git(cwd: string, ...args: string[]) {
	const r = runGit(cwd, [
		"-c",
		"user.name=Test",
		"-c",
		"user.email=test@example.org",
		"-c",
		"commit.gpgSign=false",
		...args,
	]);
	if (r.status) throw new Error(r.stderr);
}

async function runMcpSession(
	messages: Array<Record<string, unknown> | string>,
	opts: {
		cwd: string;
		env?: Record<string, string | undefined>;
		cmd?: string[];
	},
) {
	const cmd = opts.cmd ?? [process.execPath, "--no-env-file", "--no-install", mcpServerPath];
	const stdinBody =
		messages.map(m => (typeof m === "string" ? m : JSON.stringify(m))).join("\n") + "\n";
	const proc = Bun.spawn(cmd, {
		cwd: opts.cwd,
		windowsHide: true,
		stdout: "pipe",
		stderr: "pipe",
		env: {
			PATH: process.env.PATH,
			SystemRoot: process.env.SystemRoot,
			TEMP: process.env.TEMP,
			TMP: process.env.TMP,
			OMP_MERGE_CONFIG: "off",
			...(opts.env ?? {}),
		},
		stdin: new Blob([stdinBody]),
	});
	const [stdout, stderr, code] = await Promise.all([
		new Response(proc.stdout).text(),
		new Response(proc.stderr).text(),
		proc.exited,
	]);
	const lines = stdout
		.split(/\r?\n/)
		.map(l => l.trim())
		.filter(Boolean);
	const responses = lines.map(l => JSON.parse(l));
	return { code, responses, stdout, stderr };
}

function parseToolPayload(resp: any) {
	expect(resp.error).toBeUndefined();
	expect(Array.isArray(resp.result?.content)).toBe(true);
	return {
		isError: Boolean(resp.result.isError),
		data: JSON.parse(resp.result.content[0].text),
	};
}

test("mcp-server stdio roundtrip: handshake, tool/prompt catalogs, read-only unbound/uninitialized, and fail-closed writes", async () => {
	const tmp = mkdtempSync(path.join(tmpdir(), "mcp-server-ro-"));
	const uninitRepo = path.join(tmp, "uninit");
	const mainRepo = path.join(tmp, "main");
	const devRepo = path.join(tmp, "dev");
	try {
		mkdirSync(uninitRepo);
		git(uninitRepo, "init", "-q", "-b", "main");
		git(uninitRepo, "commit", "--allow-empty", "-qm", "init");

		mkdirSync(mainRepo);
		git(mainRepo, "init", "-q", "-b", "main");
		git(mainRepo, "commit", "--allow-empty", "-qm", "base");
		git(mainRepo, "worktree", "add", "-q", "-b", "feat/mcp-dev", devRepo);
		initQueue(mainRepo, "echo ok");

		const res = await runMcpSession(
			[
				{ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26" } },
				{ jsonrpc: "2.0", method: "notifications/initialized" },
				{ jsonrpc: "2.0", id: 2, method: "ping" },
				{ jsonrpc: "2.0", id: 3, method: "tools/list" },
				{ jsonrpc: "2.0", id: 4, method: "prompts/list" },
				{ jsonrpc: "2.0", id: 5, method: "prompts/get", params: { name: "merge-run", arguments: { force: "true" } } },
				{ jsonrpc: "2.0", id: 6, method: "tools/call", params: { name: "merge_queue_status", arguments: { cwd: uninitRepo } } },
				{ jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "merge_config_get", arguments: { cwd: uninitRepo, test_paths: ["src/auth/login.ts"] } } },
				{ jsonrpc: "2.0", id: 8, method: "tools/call", params: { name: "todo_list_board", arguments: { cwd: uninitRepo } } },
				{ jsonrpc: "2.0", id: 9, method: "tools/call", params: { name: "merge_my_work", arguments: { cwd: uninitRepo } } },
				{ jsonrpc: "2.0", id: 10, method: "tools/call", params: { name: "merge_queue_status", arguments: { cwd: devRepo } } },
				{ jsonrpc: "2.0", id: 11, method: "tools/call", params: { name: "todo_list_board", arguments: { cwd: devRepo } } },
				{ jsonrpc: "2.0", id: 12, method: "tools/call", params: { name: "merge_submit", arguments: { cwd: devRepo, summary: "should fail unbound" } } },
				{ jsonrpc: "2.0", id: 13, method: "tools/call", params: { name: "merge_config_update", arguments: { cwd: mainRepo, judge_model: "evil/model" } } },
				{ jsonrpc: "2.0", id: 14, method: "tools/call", params: { name: "merge_config_update", arguments: { cwd: mainRepo, confirm_weakening: true, judge_review_pct: 10 } } },
				{ jsonrpc: "2.0", id: 15, method: "tools/call", params: { name: "merge_approve", arguments: { cwd: mainRepo, request_id: 1 } } },
				{ jsonrpc: "2.0", id: 16, method: "nonexistent/method" },
				{ jsonrpc: "2.0", id: 50, method: "tools/call", params: { name: "merge_init", arguments: { cwd: uninitRepo, bind_current: true } } },
				{ jsonrpc: "2.0", id: 51, method: "prompts/get", params: { name: "merge-init", arguments: { bind_current: "true" } } },
				{ jsonrpc: "2.0", id: 17, method: "tools/call", params: { name: "merge_pre_review", arguments: { cwd: uninitRepo, action: "status" } } },
				{ jsonrpc: "2.0", id: 18, method: "tools/call", params: { name: "merge_collab", arguments: { cwd: uninitRepo, action: "list" } } },
				{ jsonrpc: "2.0", id: 19, method: "tools/call", params: { name: "merge_resource", arguments: { cwd: uninitRepo, action: "status" } } },
				"{bad-json",
			],
			{ cwd: mainRepo },
		);

		expect(res.code).toBe(0);
		expect(res.stderr).toBe("");
		// Notification #2 produces no response: 22 total responses for 23 inputs
		expect(res.responses.length).toBe(22);

		const byId = new Map(res.responses.filter(r => r.id !== null).map(r => [r.id, r]));

		// Initialize & ping
		expect(byId.get(1).result.protocolVersion).toBe("2025-03-26");
		expect(byId.get(1).result.serverInfo.name).toBe("tern-omp-merge");
		expect(byId.get(2).result).toEqual({});

		// Tools list: exact 20 unique tools, zero human-only governance tools
		const toolNames = byId.get(3).result.tools.map((t: any) => t.name);
		expect(new Set(toolNames).size).toBe(toolNames.length);
		expect(toolNames.length).toBe(20);
		for (const required of [
			"merge_init",
			"merge_queue_status",
			"merge_config_get",
			"merge_config_update",
			"merge_start_member",
			"merge_submit",
			"merge_claim_next",
			"merge_review_verdict",
			"merge_execute_local",
			"merge_finalize_verify",
			"merge_issue_rework",
			"todo_list_board",
			"todo_create_and_assign",
			"todo_assign_existing",
			"todo_sync_board",
			"todo_unbind",
			"merge_my_work",
			"merge_pre_review",
			"merge_collab",
			"merge_resource",
		]) {
			expect(toolNames).toContain(required);
		}
		for (const forbidden of [
			"merge_approve",
			"merge_reject",
			"merge_requeue",
			"merge_recover",
			"merge_judge",
			"merge_resume",
			"merge_join",
			"merge_leave",
		]) {
			expect(toolNames).not.toContain(forbidden);
		}
		const cfgSchema = byId.get(3).result.tools.find((t: any) => t.name === "merge_config_update").inputSchema;
		expect(cfgSchema.properties.judge_model).toBeUndefined();
		expect(cfgSchema.properties.confirm_weakening).toBeUndefined();

		// Prompts list & get
		const promptNames = byId.get(4).result.prompts.map((p: any) => p.name);
		expect(promptNames).toEqual([
			"merge-init",
			"merge-status",
			"merge-ready",
			"merge-run",
			"merge-config",
			"todo-status",
			"todo-dispatch",
			"todo-sync",
		]);
		expect(byId.get(5).result.messages[0].content.text).toContain("force: true");

		expect(parseToolPayload(byId.get(50)).data.error).toContain("TERN_PANE");
		expect(byId.get(51).result.messages[0].content.text).toContain('"bind_current":true');
		// Uninitialized repo read-only: zero DB pollution!
		const uninitStatus = parseToolPayload(byId.get(6));
		expect(uninitStatus.isError).toBe(false);
		expect(uninitStatus.data.initialized).toBe(false);
		expect(uninitStatus.data.permissions.can_write).toBe(false);
		expect(existsSync(path.join(uninitRepo, ".git", "omp-merge-queue"))).toBe(false);

		const uninitCfg = parseToolPayload(byId.get(7));
		expect(uninitCfg.isError).toBe(false);
		expect(uninitCfg.data.initialized).toBe(false);
		expect(uninitCfg.data.sensitive_test.hits).toContain("src/auth/login.ts");
		expect(uninitCfg.data.permissions.can_write).toBe(false);
		expect(uninitCfg.data.permissions.can_weaken).toBe(false);

		const uninitBoard = parseToolPayload(byId.get(8));
		expect(uninitBoard.isError).toBe(false);
		expect(uninitBoard.data.initialized).toBe(false);

		const uninitWork = parseToolPayload(byId.get(9));
		expect(uninitWork.isError).toBe(false);
		expect(uninitWork.data.initialized).toBe(false);
		const uninitPre = parseToolPayload(byId.get(17));
		expect(uninitPre.isError).toBe(false);
		expect(uninitPre.data.initialized).toBe(false);
		const uninitCollab = parseToolPayload(byId.get(18));
		expect(uninitCollab.isError).toBe(false);
		expect(uninitCollab.data.initialized).toBe(false);
		const uninitRes = parseToolPayload(byId.get(19));
		expect(uninitRes.isError).toBe(false);
		expect(uninitRes.data.initialized).toBe(false);
		expect(existsSync(path.join(uninitRepo, ".git", "omp-merge-queue"))).toBe(false);

		// Initialized repo unbound read-only on dev branch succeeds
		const devStatus = parseToolPayload(byId.get(10));
		expect(devStatus.isError).toBe(false);
		expect(devStatus.data.initialized).toBe(true);
		expect(devStatus.data.permissions.can_write).toBe(false);

		const devBoard = parseToolPayload(byId.get(11));
		expect(devBoard.isError).toBe(false);
		expect(devBoard.data.initialized).toBe(true);

		// Unbound write fails closed with diagnostic + team-action.ts --json-stdin fallback hint
		const devSubmit = parseToolPayload(byId.get(12));
		expect(devSubmit.isError).toBe(true);
		expect(devSubmit.data.error).toContain("team-action.ts");
		expect(devSubmit.data.error).toContain("--json-stdin");

		// Forbidden config fields rejected hard
		const badJudge = parseToolPayload(byId.get(13));
		expect(badJudge.isError).toBe(true);
		expect(badJudge.data.error).toContain("judge_model");

		const badConfirm = parseToolPayload(byId.get(14));
		expect(badConfirm.isError).toBe(true);
		expect(badConfirm.data.error).toContain("confirm_weakening");

		// Unknown tool / method / parse error JSON-RPC codes
		expect(byId.get(15).error.code).toBe(-32602);
		expect(byId.get(16).error.code).toBe(-32601);
		const parseErr = res.responses.find(r => r.id === null);
		expect(parseErr.error.code).toBe(-32700);
	} finally {
		rmSync(tmp, { recursive: true, force: true });
	}
}, 60_000);

test("merge_init restricts bootstrap to the verified current main pane and preserves queue ownership on retries", () => {
	const tmp = mkdtempSync(path.join(tmpdir(), "agy-bootstrap-"));
	const main = path.join(tmp, "main");
	const dev = path.join(tmp, "dev");
	const queue = path.join(main, ".git", "omp-merge-queue");
	const sid = "agy:bea8852b-04be-43d6-845e-be3ea79de1fa";
	let agent = { pane: 77, pid: 123, cwd: main, alive: true, state: "working" };
	let owner = { sid, pid: process.ppid };
	const env: Record<string, string> = {};
	const handle = createMcpHandler({
		env, listAgents: () => [agent],
		verifyAgySession: pid => pid === agent.pid || pid === owner.pid ? owner : null,
	});
	const call = (args: Record<string, unknown>, name = "merge_init") => parseToolPayload(handle({
		jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args },
	})).data;
	try {
		mkdirSync(main);
		git(main, "init", "-q", "-b", "main");
		git(main, "commit", "--allow-empty", "-qm", "base");
		git(main, "worktree", "add", "-q", "-b", "dev", dev);
		expect(call({}).error).toContain("TERN_PANE");
		env.TERN_PANE = "78";
		expect(call({}).error).toContain("窗格");
		env.TERN_PANE = "77";
		owner.pid = process.pid;
		expect(call({ bind_current: true }).error).toContain("ACP");
		owner.pid = process.ppid;
		expect(call({ cwd: dev }).error).toContain("工作树");
		expect(call({ bind_current: "true" }).error).toContain("布尔");
		expect(call({ verify_cmd: 5 }).error).toContain("verify_cmd");
		expect(call({ session_id: sid }).error).toContain("未知参数");
		expect(call({ target_branch: "release" }).error).toContain("release");
		agent.cwd = dev;
		expect(call({}).error).toContain("main");
		agent.cwd = main;
		git(main, "switch", "--detach", "-q");
		expect(call({}).error).toContain("游离");
		git(main, "switch", "-q", "-c", "feature");
		expect(call({}).error).toContain("main");
		expect(existsSync(queue)).toBe(false);
		git(main, "switch", "-q", "main");
		const args = { bind_current: true, verify_cmd: "echo check > must-not-run" };
		const created = call(args);
		// A second initializer can have observed a missing DB before the first one committed.
		expect(() => initQueue(main, "stale writer", "main", {})).toThrow(/其他实例/);
		expect(created).toMatchObject({ ok: true, initialized_now: true, bound: true,
			meta: { target_branch: "main", verify_cmd: args.verify_cmd } });
		expect(existsSync(path.join(main, "must-not-run"))).toBe(false);
		const status = () => call({ cwd: main }, "merge_queue_status");
		expect(status().permissions).toMatchObject({ bound: true, role: "main", can_write: true, session_id: sid, pane: 77 });
		expect(call(args)).toMatchObject({ already_initialized: true, bound: true });
		expect(call({ verify_cmd: "overwrite" }).error).toContain("未覆盖");
		owner = { sid: "agy:6fb090cb-ad3e-4039-8313-ba1c11ef1d53", pid: process.ppid };
		expect(call({ bind_current: true }).error).toContain("抢占");
		owner.sid = sid;
		expect(status()).toMatchObject({ meta: { verify_cmd: args.verify_cmd, config_version: created.meta.config_version },
			permissions: { bound: true, session_id: sid } });
	} finally {
		rmSync(tmp, { recursive: true, force: true });
	}
}, 30_000);

test("merge_init defaults to no binding and cannot retroactively join a master or custom queue", () => {
	for (const branch of ["master", "integration"]) {
		const cwd = mkdtempSync(path.join(tmpdir(), "agy-unbound-"));
		try {
			git(cwd, "init", "-q", "-b", branch);
			git(cwd, "commit", "--allow-empty", "-qm", "base");
			const handle = createMcpHandler({
				env: { TERN_PANE: "55" },
				listAgents: () => [{ cwd, pane: 55, pid: 25, state: "idle", alive: true }],
				verifyAgySession: () => ({ sid: "agy:bea8852b-04be-43d6-845e-be3ea79de1fa", pid: process.ppid }),
			});
			const init = (args: Record<string, unknown>) => parseToolPayload(handle({ jsonrpc: "2.0", id: 1,
				method: "tools/call", params: { name: "merge_init", arguments: args } })).data;
			const opts = branch === "master" ? {} : { target_branch: branch };
			expect(init(opts)).toMatchObject({ initialized_now: true, bound: false, meta: { target_branch: branch, verify_cmd: "" } });
			expect(init({ bind_current: true }).error).toContain("补绑");
			expect(init({})).toMatchObject({ already_initialized: true, bound: false });
		} finally {
			rmSync(cwd, { recursive: true, force: true });
		}
	}
}, 30_000);

test("mcp-server stdio roundtrip with compliant bound agy sessions executes dev/main writes and blocks weakening", async () => {
	const tmp = mkdtempSync(path.join(tmpdir(), "mcp-server-bound-"));
	const mainRepo = path.join(tmp, "main");
	const devRepo = path.join(tmp, "dev");
	const mainSid = "agy:11111111-1111-4111-8111-111111111111";
	const devSid = "agy:22222222-2222-4222-8222-222222222222";
	try {
		mkdirSync(mainRepo);
		git(mainRepo, "init", "-q", "-b", "main");
		git(mainRepo, "commit", "--allow-empty", "-qm", "base");
		git(mainRepo, "worktree", "add", "-q", "-b", "feat/bound-dev", devRepo);
		initQueue(mainRepo, "echo verify");

		publishAgy(mainRepo, mainSid, { pid: process.pid, pane: 101 }, "idle", true);
		publishAgy(devRepo, devSid, { pid: process.pid, pane: 102 }, "idle", true);

		const mcpUrl = pathToFileURL(mcpServerPath).href;
		const harnessCode =
			`import { startMcpStdioServer } from ${JSON.stringify(mcpUrl)}; ` +
			`startMcpStdioServer({ verifyAgySession: (pid) => ({ sid: process.env.TEST_BOUND_SID!, pid }) });`;

		// 1) Main bound session: sync board, batch create + assign, config preview/update, weakening block
		const mainRes1 = await runMcpSession(
			[
				{ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "merge_config_get", arguments: { cwd: mainRepo, include_export: true } } },
				{ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "merge_config_update", arguments: { cwd: mainRepo, blocked_globs_add: ["infra/prod/**"], reason: "protect prod" } } },
				{ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "merge_config_update", arguments: { cwd: mainRepo, dry_run: true, blocked_globs_remove: ["*security*"] } } },
				{ jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "merge_config_update", arguments: { cwd: mainRepo, blocked_globs_remove: ["*security*"] } } },
				{ jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "todo_sync_board", arguments: { cwd: mainRepo, init_board: true } } },
				{
					jsonrpc: "2.0",
					id: 6,
					method: "tools/call",
					params: {
						name: "todo_create_and_assign",
						arguments: {
							cwd: mainRepo,
							items: [
								{ title: "MCP task 1", body: "details 1", branch: "feat/bound-dev", assign: true },
								{ title: "MCP task 2", body: "unassigned" },
							],
						},
					},
				},
			],
			{
				cwd: mainRepo,
				cmd: [process.execPath, "--no-env-file", "-e", harnessCode],
				env: { TERN_PANE: "101", TEST_BOUND_SID: mainSid },
			},
		);

		expect(mainRes1.code).toBe(0);
		expect(mainRes1.stderr).toBe("");
		const m1 = new Map(mainRes1.responses.map(r => [r.id, parseToolPayload(r)]));

		expect(m1.get(1)!.isError).toBe(false);
		expect(m1.get(1)!.data.permissions.can_write).toBe(true);
		expect(m1.get(1)!.data.permissions.can_weaken).toBe(false);
		expect(m1.get(1)!.data.portable_export.schema).toBe("tern-omp-merge-config/v1");

		// Non-weakening add succeeded
		expect(m1.get(2)!.isError).toBe(false);
		expect(m1.get(2)!.data.applied).toBe(true);
		expect(m1.get(2)!.data.after.blocked_globs).toContain("infra/prod/**");

		// Weakening dry_run preview succeeds without writing
		expect(m1.get(3)!.isError).toBe(false);
		expect(m1.get(3)!.data.dry_run).toBe(true);
		expect(m1.get(3)!.data.is_weakening).toBe(true);
		expect(m1.get(3)!.data.applied).toBe(false);

		// Weakening apply hard-rejected
		expect(m1.get(4)!.isError).toBe(true);
		expect(m1.get(4)!.data.error).toMatch(/削弱|确认/);

		// Sync + batch create & assign
		expect(m1.get(5)!.isError).toBe(false);
		expect(m1.get(5)!.data.sync.created).toBe(true);
		expect(m1.get(6)!.isError).toBe(false);
		expect(m1.get(6)!.data.results.length).toBe(2);
		expect(m1.get(6)!.data.results[0].assigned).toBe(true);
		const task1Id = m1.get(6)!.data.results[0].task.id;
		const task2Id = m1.get(6)!.data.results[1].task.id;

		// 2) Dev bound session: inspect my work, commit, submit without test_notes, verify dev config-update rejected
		writeFileSync(path.join(devRepo, "feature.ts"), "export const v = 42;\n");
		git(devRepo, "add", "feature.ts");
		git(devRepo, "commit", "-qm", "feat: add feature");

		const devRes = await runMcpSession(
			[
				{ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "merge_my_work", arguments: { cwd: devRepo } } },
				{ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "merge_config_update", arguments: { cwd: devRepo, max_rounds: 5 } } },
				{ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "merge_submit", arguments: { cwd: devRepo, summary: "add feature v42" } } },
				{ jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "merge_collab", arguments: { cwd: devRepo, action: "submit", req_type: "plan_confirm", title: "confirm API", message: "is signature ok?" } } },
				{ jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "merge_resource", arguments: { cwd: devRepo, action: "request", kind: "build", note: "compile feature" } } },
			],
			{
				cwd: devRepo,
				cmd: [process.execPath, "--no-env-file", "-e", harnessCode],
				env: { TERN_PANE: "102", TEST_BOUND_SID: devSid },
			},
		);
		expect(devRes.code).toBe(0);
		const d = new Map(devRes.responses.map(r => [r.id, parseToolPayload(r)]));
		expect(d.get(1)!.isError).toBe(false);
		expect(d.get(1)!.data.task.id).toBe(task1Id);
		expect(d.get(2)!.isError).toBe(true);
		expect(d.get(2)!.data.error).toContain("开发分支");
		expect(d.get(3)!.isError).toBe(false);
		const reqId = d.get(3)!.data.request.id;
		expect(d.get(3)!.data.request.status).toBe("QUEUED");
		expect(d.get(4)!.isError).toBe(false);
		const collabId = d.get(4)!.data.request.id;
		expect(d.get(5)!.isError).toBe(false);
		const leaseId = d.get(5)!.data.lease.id;

		// 3) Main bound session: claim -> verdict(approved, no judge) -> merge -> finish -> todo_assign_existing -> todo_unbind -> rework
		// Refresh heartbeat so it stays <20s
		publishAgy(mainRepo, mainSid, { pid: process.pid, pane: 101 }, "idle", false);
		publishAgy(devRepo, devSid, { pid: process.pid, pane: 102 }, "idle", false);

		const mainRes2 = await runMcpSession(
			[
				{ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "merge_claim_next", arguments: { cwd: mainRepo } } },
				{ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "merge_review_verdict", arguments: { cwd: mainRepo, request_id: reqId, verdict: "approved", feedback: "diff reviewed and clean" } } },
				{ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "merge_execute_local", arguments: { cwd: mainRepo, request_id: reqId } } },
				{ jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "merge_finalize_verify", arguments: { cwd: mainRepo, request_id: reqId, passed: true, log: "echo verify passed" } } },
				{ jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "todo_assign_existing", arguments: { cwd: mainRepo, task_id: task2Id, branch: "feat/bound-dev", note: "please handle edge cases" } } },
				{ jsonrpc: "2.0", id: 6, method: "tools/call", params: { name: "todo_unbind", arguments: { cwd: mainRepo, task_id: task2Id, requeue_board: true, note: "reprioritize" } } },
				{ jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "merge_issue_rework", arguments: { cwd: mainRepo, source_branch: "feat/bound-dev", feedback: "add extra unit test" } } },
				{ jsonrpc: "2.0", id: 8, method: "tools/call", params: { name: "merge_collab", arguments: { cwd: mainRepo, action: "reply", collab_id: collabId, reply: "API approved" } } },
				{ jsonrpc: "2.0", id: 9, method: "tools/call", params: { name: "merge_resource", arguments: { cwd: mainRepo, action: "grant", lease_id: leaseId } } },
				{ jsonrpc: "2.0", id: 10, method: "tools/call", params: { name: "merge_resource", arguments: { cwd: mainRepo, action: "release", lease_id: leaseId } } },
				{ jsonrpc: "2.0", id: 11, method: "tools/call", params: { name: "merge_queue_status", arguments: { cwd: mainRepo, request_id: reqId, include_stats: true } } },
			],
			{
				cwd: mainRepo,
				cmd: [process.execPath, "--no-env-file", "-e", harnessCode],
				env: { TERN_PANE: "101", TEST_BOUND_SID: mainSid },
			},
		);
		expect(mainRes2.code).toBe(0);
		const m2 = new Map(mainRes2.responses.map(r => [r.id, parseToolPayload(r)]));
		expect(m2.get(1)!.data.claimed).toBe(true);
		expect(m2.get(1)!.data.request.status).toBe("REVIEWING");
		expect(m2.get(2)!.isError).toBe(false);
		expect(m2.get(2)!.data.request.status).toBe("APPROVED");
		expect(m2.get(3)!.isError).toBe(false);
		expect(m2.get(3)!.data.request.status).toBe("VERIFYING");
		expect(m2.get(4)!.isError).toBe(false);
		expect(m2.get(4)!.data.request.status).toBe("MERGED");
		expect(m2.get(5)!.isError).toBe(false);
		expect(m2.get(5)!.data.task.assigned_branch).toBe("feat/bound-dev");
		expect(m2.get(6)!.isError).toBe(false);
		expect(m2.get(6)!.data.task.status).toBe("PENDING");
		expect(m2.get(7)!.isError).toBe(false);
		expect(m2.get(7)!.data.request.status).toBe("CHANGES_REQUESTED");
		expect(m2.get(8)!.isError).toBe(false);
		expect(m2.get(8)!.data.request.status).toBe("REPLIED");
		expect(m2.get(9)!.isError).toBe(false);
		expect(m2.get(9)!.data.lease.status).toBe("GRANTED");
		expect(m2.get(10)!.isError).toBe(false);
		expect(m2.get(10)!.data.lease.status).toBe("RELEASED");
		expect(m2.get(11)!.isError).toBe(false);
		expect(m2.get(11)!.data.request_detail.request.id).toBe(reqId);
		expect(m2.get(11)!.data.stats.overall.completed_tasks).toBeGreaterThanOrEqual(1);
	} finally {
		rmSync(tmp, { recursive: true, force: true });
	}
}, 60_000);

test("agy-plugin static bundle compliance and install_agy_plugin.ps1 temp-dir installation", async () => {
	// Validate static bundle files
	const manifest = JSON.parse(readFileSync(path.join(pluginDir, "plugin.json"), "utf8"));
	expect(manifest.name).toBe("tern-omp-merge");

	const mcpCfg = JSON.parse(readFileSync(path.join(pluginDir, "mcp_config.json"), "utf8"));
	expect(mcpCfg.mcpServers["tern-omp-merge"].command).toBe("bun");

	const rulesPath = path.join(pluginDir, "rules", "AGENTS.md");
	expect(statSync(rulesPath).size).toBeLessThan(600);

	for (const skillName of ["tern-merge-queue", "tern-todo-board"]) {
		const content = readFileSync(path.join(pluginDir, "skills", skillName, "SKILL.md"), "utf8");
		expect(content.startsWith("---")).toBe(true);
		expect(content).toContain(`name: ${skillName}`);
		expect(content).toContain("description:");
	}

	if (process.platform !== "win32") return;

	const tmp = mkdtempSync(path.join(tmpdir(), "agy-install-test-"));
	const targetDir = path.join(tmp, "tern-omp-merge");
	try {
		const runPs = async (extraArgs: string[]) => {
			const proc = Bun.spawn(
				["powershell", "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", installScriptPath, "-TargetDir", targetDir, ...extraArgs],
				{ cwd: repoRoot, windowsHide: true, stdout: "pipe", stderr: "pipe" },
			);
			const [stdout, stderr, code] = await Promise.all([
				new Response(proc.stdout).text(),
				new Response(proc.stderr).text(),
				proc.exited,
			]);
			return { stdout, stderr, code };
		};

		// DryRun does not create targetDir
		const dry = await runPs(["-DryRun"]);
		expect(dry.code).toBe(0);
		expect(existsSync(targetDir)).toBe(false);

		// Install creates bundle with BOM-free mcp_config.json pointing to executable bun + mcp-server.ts
		const inst = await runPs([]);
		expect(inst.code).toBe(0);
		const installedMcpPath = path.join(targetDir, "mcp_config.json");
		expect(existsSync(installedMcpPath)).toBe(true);
		const rawBytes = readFileSync(installedMcpPath);
		expect(rawBytes[0] === 0xef && rawBytes[1] === 0xbb && rawBytes[2] === 0xbf).toBe(false);

		const installedCfg = JSON.parse(rawBytes.toString("utf8"));
		const srv = installedCfg.mcpServers["tern-omp-merge"];
		expect(srv.args).toContain(mcpServerPath);

		// Real initialize against the installed mcp_config.json command+args
		const probe = await runMcpSession(
			[{ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26" } }],
			{ cwd: repoRoot, cmd: [srv.command, ...srv.args] },
		);
		expect(probe.code).toBe(0);
		expect(probe.responses[0].result.serverInfo.name).toBe("tern-omp-merge");

		// Uninstall cleans targetDir
		const uninst = await runPs(["-Uninstall"]);
		expect(uninst.code).toBe(0);
		expect(existsSync(targetDir)).toBe(false);
	} finally {
		rmSync(tmp, { recursive: true, force: true });
	}
}, 60_000);
