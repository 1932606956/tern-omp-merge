import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import ompMergeQueueExtension from "../omp-extension/index";
import {
	getQueueSummary,
	initQueue,
	openDb,
	resetPollBackoffState,
	resolveRepoPaths,
	setPausedState,
	submitMergeRequest,
	todoAdd,
	updateHeartbeat,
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

function createMockZod() {
	const makeSchema = (): any => {
		const s: any = {
			optional: () => makeSchema(),
			strict: () => s,
			describe: () => s,
		};
		return s;
	};
	return {
		object: (_shape: any) => makeSchema(),
		string: () => makeSchema(),
		number: () => makeSchema(),
		boolean: () => makeSchema(),
		enum: (_vals: any) => makeSchema(),
		array: (_inner: any) => makeSchema(),
	};
}

interface MockHarness {
	commands: Map<string, { description: string; handler: (args: string, ctx: any) => Promise<void> | void }>;
	tools: Map<string, { name: string; execute: (...args: any[]) => Promise<any> }>;
	events: Map<string, Array<(event: any, ctx: any) => Promise<void> | void>>;
	notices: string[];
	userMessages: Array<{ text: string; opts: any }>;
	setSendUserMessageImpl: (fn: (text: string, opts: any) => any) => void;
	makeCtx: (
		cwd: string,
		overrides?: { agentKind?: string },
	) => {
		ctx: any;
		notifications: Array<{ msg: string; level: string }>;
		intervals: Array<() => void>;
		clearedTimers: any[];
	};
}

function createHarness(): MockHarness {
	const commands = new Map<string, { description: string; handler: (args: string, ctx: any) => Promise<void> | void }>();
	const tools = new Map<string, { name: string; execute: (...args: any[]) => Promise<any> }>();
	const events = new Map<string, Array<(event: any, ctx: any) => Promise<void> | void>>();
	const notices: string[] = [];
	const userMessages: Array<{ text: string; opts: any }> = [];

	let sendUserMessageImpl: (text: string, opts: any) => any = (text: string, opts: any) => {
		userMessages.push({ text, opts });
	};

	const api: any = {
		zod: createMockZod(),
		setLabel: () => {},
		on: (name: string, fn: (event: any, ctx: any) => Promise<void> | void) => {
			const list = events.get(name) ?? [];
			list.push(fn);
			events.set(name, list);
		},
		registerCommand: (name: string, def: any) => {
			commands.set(name, def);
		},
		registerTool: (def: any) => {
			tools.set(def.name, def);
		},
		sendMessage: (msg: any) => {
			notices.push(String(msg?.content ?? ""));
		},
		sendUserMessage: (text: string, opts: any) => {
			return sendUserMessageImpl(text, opts);
		},
	};

	ompMergeQueueExtension(api);

	return {
		commands,
		tools,
		events,
		notices,
		userMessages,
		setSendUserMessageImpl: fn => {
			sendUserMessageImpl = fn;
		},
		makeCtx: (cwd: string, overrides?: { agentKind?: string }) => {
			const notifications: Array<{ msg: string; level: string }> = [];
			const intervals: Array<() => void> = [];
			const clearedTimers: any[] = [];
			let nextTimerId = 100;
			const ctx = {
				cwd,
				agent: { kind: overrides?.agentKind ?? "main" },
				isIdle: () => true,
				hasPendingMessages: () => false,
				sessionManager: { getSessionId: () => "mock-session" },
				setInterval: (fn: () => void, _ms: number) => {
					intervals.push(fn);
					return ++nextTimerId;
				},
				clearInterval: (id: any) => {
					clearedTimers.push(id);
				},
				ui: {
					notify: (msg: string, level = "info") => {
						notifications.push({ msg, level });
					},
				},
			};
			return { ctx, notifications, intervals, clearedTimers };
		},
	};
}

beforeEach(() => {
	savedConfig = process.env.OMP_MERGE_CONFIG;
	process.env.OMP_MERGE_CONFIG = "off";
	resetPollBackoffState();

	tmp = fs.mkdtempSync(path.join(os.tmpdir(), "omq-ext-cmd-"));
	mainDir = path.join(tmp, "repo-main");
	devADir = path.join(tmp, "repo-a");
	devBDir = path.join(tmp, "repo-b");

	fs.mkdirSync(mainDir, { recursive: true });
	git(mainDir, "init", "-q", "-b", "main");
	git(mainDir, "config", "user.name", "Test Engineer");
	git(mainDir, "config", "user.email", "engineer@example.com");
	git(mainDir, "config", "core.autocrlf", "false");
	commitFile(mainDir, "base.txt", "base\n", "base");

	git(mainDir, "worktree", "add", "-q", "-b", "feat/a", devADir);
	git(mainDir, "worktree", "add", "-q", "-b", "feat/b", devBDir);

	initQueue(mainDir, "echo verify", "main");
	updateHeartbeat(mainDir, "idle", "main-s");
	updateHeartbeat(devADir, "idle", "dev-a-s");
	updateHeartbeat(devBDir, "idle", "dev-b-s");
});

afterEach(() => {
	if (savedConfig === undefined) delete process.env.OMP_MERGE_CONFIG;
	else process.env.OMP_MERGE_CONFIG = savedConfig;
	resetPollBackoffState();
	fs.rmSync(tmp, { recursive: true, force: true });
});

describe("OMP extension commands and tools contracts", () => {
	test("registers all 16 slash commands and 12 LLM tools", () => {
		const h = createHarness();
		const expectedCommands = [
			"merge-init",
			"merge-status",
			"merge-ready",
			"merge-run",
			"merge-pause",
			"merge-resume",
			"merge-approve",
			"merge-reject",
			"merge-rework",
			"merge-requeue",
			"merge-config",
			"todo-status",
			"todo-add",
			"todo-dispatch",
			"todo-auto",
			"todo-sync",
		];
		for (const cmd of expectedCommands) {
			expect(h.commands.has(cmd)).toBe(true);
		}
		expect(h.commands.size).toBe(16);

		const expectedTools = [
			"merge_queue_status",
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
		];
		for (const tool of expectedTools) {
			expect(h.tools.has(tool)).toBe(true);
		}
		expect(h.tools.size).toBe(12);
	});

	test("dev branch hard-rejects all TODO write commands/tools and /merge-run, while allowing read-only status", async () => {
		const h = createHarness();
		const dev = h.makeCtx(devADir);

		// Write commands must fail cleanly on dev branch
		for (const [name, args] of [
			["todo-add", "非法建卡"],
			["todo-dispatch", ""],
			["todo-auto", "on"],
			["todo-sync", ""],
			["merge-run", ""],
		] as const) {
			const beforeCount = dev.notifications.length;
			await h.commands.get(name)!.handler(args, dev.ctx);
			expect(dev.notifications.length).toBeGreaterThan(beforeCount);
			expect(dev.notifications[dev.notifications.length - 1]!.level).toBe("error");
		}
		expect(fs.existsSync(path.join(mainDir, "TODO.md"))).toBe(false);
		expect(fs.existsSync(path.join(devADir, "TODO.md"))).toBe(false);

		// Write tools must return caught Chinese errors on dev branch (never throw)
		const createRes = await h.tools
			.get("todo_create_and_assign")!
			.execute("1", { title: "dev write" }, undefined, undefined, dev.ctx);
		expect(createRes.content[0].text).toMatch(/主.*分支|main/);

		const assignRes = await h.tools
			.get("todo_assign_existing")!
			.execute("2", { task_id: 1, branch: "feat/b" }, undefined, undefined, dev.ctx);
		expect(assignRes.isError).toBe(true);
		expect(assignRes.content[0].text).toMatch(/主.*分支|main/);

		const syncRes = await h.tools.get("todo_sync_board")!.execute("3", {}, undefined, undefined, dev.ctx);
		expect(syncRes.content[0].text).toMatch(/主.*分支|main/);

		const unbindRes = await h.tools
			.get("todo_unbind")!
			.execute("4", { task_id: 1 }, undefined, undefined, dev.ctx);
		expect(unbindRes.content[0].text).toMatch(/主.*分支|main/);

		// Read-only /todo-status and todo_list_board succeed on dev branch
		const noticeBefore = h.notices.length;
		await h.commands.get("todo-status")!.handler("", dev.ctx);
		expect(h.notices.length).toBe(noticeBefore + 1);
		expect(h.notices[h.notices.length - 1]).toContain("TODO");

		const listRes = await h.tools.get("todo_list_board")!.execute("5", {}, undefined, undefined, dev.ctx);
		expect(listRes.details?.ok).toBe(true);
	});

	test("main branch batch todo_create_and_assign, strict positive int IDs, and upgraded merge tools/commands", async () => {
		const h = createHarness();
		const main = h.makeCtx(mainDir);
		const devA = h.makeCtx(devADir);

		// 1. Batch todo_create_and_assign creates 2 cards in TODO.md and assigns feat/a & feat/b
		const batchRes = await h.tools.get("todo_create_and_assign")!.execute(
			"t1",
			{
				items: [
					{ title: "模块A缓存优化", body: "  - 降低内存占用", branch: "feat/a" },
					{ title: "模块B日志清理", branch: "feat/b" },
				],
			},
			undefined,
			undefined,
			main.ctx,
		);
		expect(batchRes.isError).not.toBe(true);
		expect(batchRes.details.results.length).toBe(2);
		expect(batchRes.details.errors.length).toBe(0);
		expect(batchRes.content[0].text).toContain("[T1]");
		expect(batchRes.content[0].text).toContain("[T2]");
		expect(batchRes.content[0].text).toContain(String(process.pid));

		const boardText = fs.readFileSync(path.join(mainDir, "TODO.md"), "utf-8");
		expect(boardText).toContain("- [ ] 模块A缓存优化 [T1 @feat/a]");
		expect(boardText).toContain("- [ ] 模块B日志清理 [T2 @feat/b]");

		// 2. Strict positive integer validation rejects "12abc", "0", "-1"
		await h.commands.get("merge-approve")!.handler("12abc note", main.ctx);
		expect(main.notifications[main.notifications.length - 1]!.level).toBe("warning");
		await h.commands.get("merge-reject")!.handler("0 bad", main.ctx);
		expect(main.notifications[main.notifications.length - 1]!.level).toBe("warning");
		await h.commands.get("merge-requeue")!.handler("-5", main.ctx);
		expect(main.notifications[main.notifications.length - 1]!.level).toBe("warning");

		// 3. Submit from feat/a -> duplicate submit reports duplicate
		commitFile(devADir, "cache.ts", "export const cache = new Map();\n", "add cache");
		const typo = await h.tools.get("merge_submit")!.execute(
			"typo", { summary: "缓存优化", testNotes: "缓存命中用例通过" }, undefined, undefined, devA.ctx,
		);
		expect(typo.isError).toBe(true);
		expect(typo.content[0].text).toContain("test_notes");
		expect(getQueueSummary(mainDir).requests).toEqual([]);
		const sub1 = await h.tools
			.get("merge_submit")!
			.execute("m1", { summary: "缓存优化", test_notes: "缓存命中用例通过" }, undefined, undefined, devA.ctx);
		expect(sub1.details.duplicate).toBe(false);

		const subDup = await h.tools
			.get("merge_submit")!
			.execute("m2", { summary: "重复提单" }, undefined, undefined, devA.ctx);
		expect(subDup.details.duplicate).toBe(true);
		expect(subDup.content[0].text).toMatch(/duplicate|重复/);

		// 4. Pause queue & verify /merge-status shows pause_reason and [T1], and /merge-run warns on pause
		setPausedState(mainDir, true, "等待发版窗口");
		await h.commands.get("merge-status")!.handler("", main.ctx);
		const statusNotice = h.notices[h.notices.length - 1]!;
		expect(statusNotice).toContain("等待发版窗口");
		expect(statusNotice).toContain("[T1]");

		const msgsBefore = h.userMessages.length;
		await h.commands.get("merge-run")!.handler("", main.ctx);
		expect(h.userMessages.length).toBe(msgsBefore);
		expect(main.notifications[main.notifications.length - 1]!.msg).toContain("等待发版窗口");

		await h.commands.get("merge-run")!.handler("--force", main.ctx);
		expect(h.userMessages.length).toBe(msgsBefore + 1);

		setPausedState(mainDir, false);

		// 5. Human approve with --direct note -> verify merge_claim_next exposes human_override, source_worktree, todo_task_id
		await h.commands.get("merge-approve")!.handler(`--direct ${sub1.details.request.id} 人工已复核`, main.ctx);
		const claimed = await h.tools.get("merge_claim_next")!.execute("m3", {}, undefined, undefined, main.ctx);
		const claimText = claimed.content[0].text as string;
		expect(claimText).toContain("human_override");
		expect(claimText).toContain("人工已复核");
		expect(claimText).toContain("[T1]");
		expect(claimText).toContain(claimed.details.request.source_worktree);
		expect(claimText).toContain("缓存命中用例通过");

		// 6. Execute local merge -> fail verify -> verify merge_finalize_verify outputs devOmpPid and todoSyncWarning
		const execRes = await h.tools
			.get("merge_execute_local")!
			.execute("m4", { request_id: sub1.details.request.id }, undefined, undefined, main.ctx);
		expect(execRes.details.ok).toBe(true);

		// Induce non-fatal flush warning via invalid OMP_MERGE_PYTHON while keeping main worktree clean so rollback -> CHANGES_REQUESTED
		const prevPy = process.env.OMP_MERGE_PYTHON;
		process.env.OMP_MERGE_PYTHON = "nonexistent-python-bin-for-test";
		let finRes: any;
		try {
			finRes = await h.tools
				.get("merge_finalize_verify")!
				.execute(
					"m5",
					{ request_id: sub1.details.request.id, passed: false, log: "err TS2345" },
					undefined,
					undefined,
					main.ctx,
				);
		} finally {
			if (prevPy === undefined) delete process.env.OMP_MERGE_PYTHON;
			else process.env.OMP_MERGE_PYTHON = prevPy;
		}
		const finText = finRes.content[0].text as string;
		expect(finRes.details.request.status).toBe("CHANGES_REQUESTED");
		expect(finText).toContain(String(process.pid));
		expect(finText).toContain("TODO.md");

		// Recover flush via todo_sync_board & test todo_unbind + todo_assign_existing + /merge-requeue
		const syncRes = await h.tools.get("todo_sync_board")!.execute("t2", {}, undefined, undefined, main.ctx);
		expect(syncRes.details.ok).toBe(true);

		const unbindRes = await h.tools
			.get("todo_unbind")!
			.execute("t3", { task_id: 2, requeue_board: true, note: "改派" }, undefined, undefined, main.ctx);
		expect(unbindRes.details.task.status).toBe("PENDING");

		const reassignRes = await h.tools
			.get("todo_assign_existing")!
			.execute("t4", { task_id: 2, branch: "feat/b", note: "重新分配" }, undefined, undefined, main.ctx);
		expect(reassignRes.details.task.assigned_branch).toBe("feat/b");
		expect(reassignRes.content[0].text).toContain(String(process.pid));

		await h.commands.get("merge-reject")!.handler(`${sub1.details.request.id} 暂停该方案`, main.ctx);
		await h.commands.get("merge-requeue")!.handler(`${sub1.details.request.id} 恢复评审`, main.ctx);
		expect(h.notices[h.notices.length - 1]!).toContain("QUEUED");

		// 7. /merge-config updates verify_cmd and max_rounds
		await h.commands.get("merge-config")!.handler('verify_cmd="bun test --fast" max_rounds=5', main.ctx);
		const cfgNotice = h.notices[h.notices.length - 1]!;
		expect(cfgNotice).toContain("bun test --fast");
		expect(cfgNotice).toContain("5");

		// 8. /todo-add with pipe body & /todo-auto
		await h.commands.get("todo-add")!.handler("补充文档 | 包含快捷键说明", main.ctx);
		expect(fs.readFileSync(path.join(mainDir, "TODO.md"), "utf-8")).toContain("- [ ] 补充文档 [T3]");
		await h.commands.get("todo-auto")!.handler("on 12", main.ctx);
		expect(h.notices[h.notices.length - 1]!).toContain("12");
	});

	test("merge_execute_local reports an unsuccessful fast-forward as a tool error with the rework status", async () => {
		const h = createHarness();
		const { ctx } = h.makeCtx(mainDir);
		await h.commands.get("merge-config")!.handler("merge_strategy=ff-only", ctx);
		commitFile(devADir, "feature.txt", "dev\n", "feature");
		const { request } = submitMergeRequest(devADir, "feature", "");
		await h.commands.get("merge-approve")!.handler(`--direct ${request.id}`, ctx);
		const base = commitFile(mainDir, "main.txt", "main\n", "advance main");

		const result = await h.tools.get("merge_execute_local")!.execute(
			"ff", { request_id: request.id }, undefined, undefined, ctx,
		);
		expect(result.isError).toBe(true);
		expect(result.details.request.status).toBe("CHANGES_REQUESTED");
		expect(git(mainDir, "rev-parse", "HEAD")).toBe(base);
	});

	test("tryAutoWake rolls back consumed wake_signals when sendUserMessage fails", async () => {
		const h = createHarness();
		const dev = h.makeCtx(devADir);

		// Assign a task to feat/a so a dev wake signal is queued
		todoAdd(mainDir, "测试唤醒失败回滚", "", "feat/a", true);

		// Trigger session_start on dev branch to register 2.5s interval
		for (const fn of h.events.get("session_start") ?? []) {
			await fn({}, dev.ctx);
		}
		expect(dev.intervals.length).toBeGreaterThan(0);

		// First tick: sendUserMessage throws -> signal must be unconsumed!
		h.setSendUserMessageImpl(() => {
			throw new Error("transient transport failure");
		});
		dev.intervals[0]!();

		const paths = resolveRepoPaths(devADir)!;
		const db = openDb(paths.dbPath, false);
		try {
			const unconsumed = db
				.query("SELECT COUNT(*) AS cnt FROM wake_signals WHERE target_role = 'dev' AND target_branch = 'feat/a' AND consumed_at IS NULL")
				.get() as { cnt: number };
			expect(unconsumed.cnt).toBeGreaterThan(0);
		} finally {
			db.close();
		}

		// Second tick: sendUserMessage succeeds -> signal delivered and consumed!
		h.setSendUserMessageImpl((text, opts) => {
			h.userMessages.push({ text, opts });
		});
		dev.intervals[0]!();
		expect(h.userMessages.length).toBe(1);
		expect(h.userMessages[0]!.text).toContain("测试唤醒失败回滚");
	});

	test("covers remaining slash commands: /merge-init, /merge-ready, /merge-pause, /merge-resume, /merge-rework, /todo-dispatch, /todo-sync --init-board, /merge-config Windows backslash & edge cases", async () => {
		const h = createHarness();
		const main = h.makeCtx(mainDir);
		const devA = h.makeCtx(devADir);

		// 1. /merge-init on a fresh repo
		const freshDir = path.join(tmp, "fresh-repo");
		fs.mkdirSync(freshDir, { recursive: true });
		git(freshDir, "init", "-q", "-b", "main");
		git(freshDir, "config", "user.name", "Test Engineer");
		git(freshDir, "config", "user.email", "engineer@example.com");
		commitFile(freshDir, "init.txt", "init\n", "init");
		const fresh = h.makeCtx(freshDir);
		await h.commands.get("merge-init")!.handler("cmake --build build", fresh.ctx);
		expect(h.notices[h.notices.length - 1]!).toContain("cmake --build build");
		expect(getQueueSummary(freshDir).initialized).toBe(true);

		// 2. /merge-ready on devA (submit + duplicate)
		commitFile(devADir, "cmd-ready.ts", "export const r = 1;\n", "cmd ready");
		await h.commands.get("merge-ready")!.handler("命令行提单", devA.ctx);
		expect(h.notices[h.notices.length - 1]!).toContain("#1");
		await h.commands.get("merge-ready")!.handler("重复提单", devA.ctx);
		expect(h.notices[h.notices.length - 1]!).toContain("duplicate");

		// 3. /merge-pause & /merge-resume (resume triggers auto wake on pending MR)
		await h.commands.get("merge-pause")!.handler("例行维护", main.ctx);
		expect(getQueueSummary(mainDir).meta?.paused).toBe(true);
		expect(getQueueSummary(mainDir).meta?.pause_reason).toBe("例行维护");

		const msgsBeforeResume = h.userMessages.length;
		await h.commands.get("merge-resume")!.handler("", main.ctx);
		expect(getQueueSummary(mainDir).meta?.paused).toBe(false);
		expect(h.userMessages.length).toBe(msgsBeforeResume + 1);
		expect(h.userMessages[h.userMessages.length - 1]!.text).toContain("#1");

		// 4. /merge-rework (missing args warning + valid rework order)
		await h.commands.get("merge-rework")!.handler("feat/a", main.ctx);
		expect(main.notifications[main.notifications.length - 1]!.level).toBe("warning");
		await h.commands.get("merge-rework")!.handler("feat/a 请补充边界检查", main.ctx);
		expect(h.notices[h.notices.length - 1]!).toContain("CHANGES_REQUESTED");

		// 5. /todo-sync --init-board creates default board template
		await h.commands.get("todo-sync")!.handler("--init-board", main.ctx);
		expect(fs.existsSync(path.join(mainDir, "TODO.md"))).toBe(true);
		expect(h.notices[h.notices.length - 1]!).toContain("已初始化默认看板模板 `TODO.md`");

		// 6. /todo-dispatch: no args (coordinator prompt), invalid ID, missing branch, and T<id> branch note
		const added = todoAdd(mainDir, "定向派发任务", "");
		const msgsBeforeDispatch = h.userMessages.length;
		await h.commands.get("todo-dispatch")!.handler("", main.ctx);
		expect(h.userMessages.length).toBe(msgsBeforeDispatch + 1);
		expect(h.userMessages[h.userMessages.length - 1]!.text).toContain("todo_list_board");

		await h.commands.get("todo-dispatch")!.handler("T1", main.ctx);
		expect(main.notifications[main.notifications.length - 1]!.level).toBe("warning");

		await h.commands.get("todo-dispatch")!.handler("badid feat/b", main.ctx);
		expect(main.notifications[main.notifications.length - 1]!.level).toBe("warning");

		await h.commands.get("todo-dispatch")!.handler(`T${added.task.id} feat/b 请优先处理`, main.ctx);
		expect(h.notices[h.notices.length - 1]!).toContain(`feat/b`);

		// 7. /merge-config: Windows backslash preservation, clearing verify_cmd=, unclosed quote, missing '='
		await h.commands.get("merge-config")!.handler('verify_cmd="C:\\build\\run.bat"', main.ctx);
		expect(getQueueSummary(mainDir).meta?.verify_cmd).toBe("C:\\build\\run.bat");
		expect(h.notices[h.notices.length - 1]!).toContain("C:\\build\\run.bat");

		await h.commands.get("merge-config")!.handler("verify_cmd=", main.ctx);
		expect(getQueueSummary(mainDir).meta?.verify_cmd).toBe("");

		const errBefore1 = main.notifications.length;
		await h.commands.get("merge-config")!.handler('verify_cmd="C:\\unclosed', main.ctx);
		expect(main.notifications.length).toBe(errBefore1 + 1);
		expect(main.notifications[main.notifications.length - 1]!.level).toBe("error");
		expect(main.notifications[main.notifications.length - 1]!.msg).toContain("未闭合");

		const errBefore2 = main.notifications.length;
		await h.commands.get("merge-config")!.handler("verify_cmd_no_equals", main.ctx);
		expect(main.notifications.length).toBe(errBefore2 + 1);
		expect(main.notifications[main.notifications.length - 1]!.level).toBe("error");
		expect(main.notifications[main.notifications.length - 1]!.msg).toContain("key=value");
	});

	test("covers remaining LLM tools: merge_queue_status, merge_review_verdict, merge_issue_rework, partial todo_create_and_assign, card_line assign, unbind(false), and claim edge cases", async () => {
		const h = createHarness();
		const main = h.makeCtx(mainDir);

		// 1. merge_claim_next when queue is empty (!claimed)
		const emptyClaim = await h.tools.get("merge_claim_next")!.execute("c0", {}, undefined, undefined, main.ctx);
		expect(emptyClaim.details.claimed).toBe(false);
		expect(emptyClaim.content[0].text).toContain("未认领到可执行单据");

		// 2. merge_queue_status
		const stRes = await h.tools.get("merge_queue_status")!.execute("s1", {}, undefined, undefined, main.ctx);
		expect(stRes.details.initialized).toBe(true);
		expect(stRes.content[0].text).toContain("OMP 串行合入队列");

		// 3. merge_claim_next with broken external review_provider -> blocked guidance text
		commitFile(devADir, "prov.ts", "export const p = 1;\n", "prov commit");
		const sub = submitMergeRequest(devADir, "prov mr", "");
		process.env.OMP_MERGE_CONFIG = path.join(tmp, "nonexistent-omp-merge.json");
		let blockedClaim: any;
		try {
			blockedClaim = await h.tools.get("merge_claim_next")!.execute("c1", {}, undefined, undefined, main.ctx);
		} finally {
			process.env.OMP_MERGE_CONFIG = "off";
		}
		expect(blockedClaim.details.claimed).toBe(true);
		expect(blockedClaim.details.request.diff_review?.mode).toBe("blocked");
		expect(blockedClaim.content[0].text).toContain("审校已阻断");
		expect(blockedClaim.content[0].text).toContain("不得提交 approved");

		// 4. merge_review_verdict (changes_requested)
		const verdRes = await h.tools.get("merge_review_verdict")!.execute(
			"v1",
			{ request_id: sub.request.id, verdict: "changes_requested", feedback: "补单测" },
			undefined,
			undefined,
			main.ctx,
		);
		expect(verdRes.details.request.status).toBe("CHANGES_REQUESTED");
		expect(verdRes.content[0].text).toContain("CHANGES_REQUESTED");
		expect(verdRes.content[0].text).toContain(String(process.pid));

		// 5. merge_issue_rework to feat/b
		commitFile(devBDir, "b-work.ts", "export const b = 1;\n", "b work");
		const rwRes = await h.tools.get("merge_issue_rework")!.execute(
			"rw1",
			{ source_branch: "feat/b", feedback: "修复内存泄漏" },
			undefined,
			undefined,
			main.ctx,
		);
		expect(rwRes.details.request.status).toBe("CHANGES_REQUESTED");
		expect(rwRes.content[0].text).toContain("返工单");
		expect(rwRes.content[0].text).toContain(String(process.pid));

		// Clear active MRs so feat/a & feat/b are eligible for TODO dispatch tests
		await h.commands.get("merge-reject")!.handler(`${sub.request.id} clear`, main.ctx);
		await h.commands.get("merge-reject")!.handler(`${rwRes.details.request.id} clear`, main.ctx);

		// 6. todo_create_and_assign: mixed assign/no-assign + partial success / partial failure
		const mixedRes = await h.tools.get("todo_create_and_assign")!.execute(
			"ta1",
			{
				items: [
					{ title: "直接派发A", branch: "feat/a", assign: true },
					{ title: "仅入待做列", assign: false },
					{ title: "派发不存在分支", branch: "feat/does-not-exist", assign: true },
				],
			},
			undefined,
			undefined,
			main.ctx,
		);
		expect(mixedRes.isError).toBe(true);
		expect(mixedRes.details.ok).toBe(false);
		expect(mixedRes.details.results.length).toBe(2);
		expect(mixedRes.details.errors.length).toBe(1);
		expect(mixedRes.content[0].text).toContain("已派发至 `feat/a`");
		expect(mixedRes.content[0].text).toContain("状态 PENDING");
		expect(mixedRes.content[0].text).toContain("失败");
		expect(mixedRes.content[0].text).toContain("仅处理失败项");

		// 7. todo_assign_existing using hand-written card_line
		const todoPath = path.join(mainDir, "TODO.md");
		const curBoard = fs.readFileSync(todoPath, "utf-8");
		const injected = curBoard.replace("## 待做\n", "## 待做\n- [ ] 手填待做卡片行号派发\n");
		fs.writeFileSync(todoPath, injected, "utf-8");
		const cardLine = injected.split(/\r?\n/).findIndex(l => l.includes("手填待做卡片行号派发")) + 1;
		expect(cardLine).toBeGreaterThan(0);

		const listed = await h.tools.get("todo_list_board")!.execute("list", {}, undefined, undefined, main.ctx);
		const { fingerprint } = listed.details.untracked_cards.find((c: any) => c.line_no === cardLine);
		expect(listed.content[0].text).toContain(fingerprint);
		const stale = await h.tools.get("todo_assign_existing")!.execute(
			"stale", { card_line: cardLine, card_fingerprint: "stale", branch: "feat/b" }, undefined, undefined, main.ctx,
		);
		expect(stale.isError).toBe(true);
		expect(stale.details.error).toContain("指纹");
		const lineAssign = await h.tools.get("todo_assign_existing")!.execute(
			"ta2",
			{ card_line: cardLine, card_fingerprint: fingerprint, branch: "feat/b", note: "按行号派发" },
			undefined,
			undefined,
			main.ctx,
		);
		expect(lineAssign.details.ok).toBe(true);
		expect(lineAssign.details.task.assigned_branch).toBe("feat/b");
		expect(lineAssign.details.task.title).toBe("手填待做卡片行号派发");

		// 8. todo_unbind with requeue_board=false -> CANCELLED & frees worktree
		const unbindCancel = await h.tools.get("todo_unbind")!.execute(
			"tu1",
			{ task_id: lineAssign.details.task.id, requeue_board: false, note: "取消托管" },
			undefined,
			undefined,
			main.ctx,
		);
		expect(unbindCancel.details.task.status).toBe("CANCELLED");
		expect(unbindCancel.content[0].text).toContain("已取消托管");
	});

	test("lifecycle hooks: turn_start, agent_end, session_shutdown interval cleanup, non-main agent ignored, and Promise reject rolls back signals + mainWakeBackoff", async () => {
		const h = createHarness();
		const main = h.makeCtx(mainDir);
		const subagent = h.makeCtx(mainDir, { agentKind: "subagent" });
		const paths = resolveRepoPaths(mainDir)!;

		// 1. Non-main agent kind is ignored by all lifecycle hooks
		for (const ev of ["session_start", "turn_start", "agent_end", "session_shutdown"]) {
			for (const fn of h.events.get(ev) ?? []) {
				await fn({}, subagent.ctx);
			}
		}
		expect(subagent.intervals.length).toBe(0);

		// 2. Main agent lifecycle transitions: session_start -> turn_start -> agent_end -> session_shutdown
		for (const fn of h.events.get("session_start") ?? []) {
			await fn({}, main.ctx);
		}
		expect(main.intervals.length).toBe(1);

		for (const fn of h.events.get("turn_start") ?? []) {
			await fn({}, main.ctx);
		}
		let db = openDb(paths.dbPath, false);
		try {
			const p = db.query("SELECT agent_state FROM peers WHERE branch = 'main'").get() as any;
			expect(p.agent_state).toBe("working");
		} finally {
			db.close();
		}

		for (const fn of h.events.get("agent_end") ?? []) {
			await fn({}, main.ctx);
		}
		db = openDb(paths.dbPath, false);
		try {
			const p = db.query("SELECT agent_state FROM peers WHERE branch = 'main'").get() as any;
			expect(p.agent_state).toBe("idle");
		} finally {
			db.close();
		}

		// 3. Promise reject in sendUserMessage rolls back BOTH wake_signals and mainWakeBackoff so next tick retries immediately
		commitFile(devADir, "async-rej.ts", "export const x = 1;\n", "async rej");
		const sub = submitMergeRequest(devADir, "async rej", "");

		h.setSendUserMessageImpl(() => Promise.reject(new Error("async transport reject")));
		main.intervals[0]!();
		// Flush rejected promise microtask queue
		await new Promise(resolve => setTimeout(resolve, 10));

		db = openDb(paths.dbPath, false);
		try {
			const unconsumed = db
				.query("SELECT COUNT(*) AS cnt FROM wake_signals WHERE target_role = 'main' AND request_id = ? AND consumed_at IS NULL")
				.get(sub.request.id) as { cnt: number };
			expect(unconsumed.cnt).toBeGreaterThan(0);
		} finally {
			db.close();
		}

		// Verify pure mainWakeBackoff rollback even when no wake_signals exist
		db = openDb(paths.dbPath, false);
		try {
			db.query("DELETE FROM wake_signals").run();
		} finally {
			db.close();
		}
		h.setSendUserMessageImpl(() => Promise.reject(new Error("async reject without signal")));
		main.intervals[0]!();
		await new Promise(resolve => setTimeout(resolve, 10));

		// Next immediate tick must succeed (NOT suppressed by 15s mainWakeBackoff!)
		h.setSendUserMessageImpl((text, opts) => {
			h.userMessages.push({ text, opts });
		});
		main.intervals[0]!();
		expect(h.userMessages.length).toBe(1);
		expect(h.userMessages[0]!.text).toContain(`#${sub.request.id}`);

		// 4. session_shutdown clears saved interval and marks main offline
		for (const fn of h.events.get("session_shutdown") ?? []) {
			await fn({}, main.ctx);
		}
		expect(main.clearedTimers.length).toBe(1);
		db = openDb(paths.dbPath, false);
		try {
			const p = db.query("SELECT omp_pid, agent_state FROM peers WHERE branch = 'main'").get() as any;
			expect(p.omp_pid).toBeNull();
			expect(p.agent_state).toBe("offline");
		} finally {
			db.close();
		}
	});

	test("todo-sync auto-initializes missing board by default (unless --no-init / init_board:false) and todo_assign_existing handles 0/positive combinations", async () => {
		const h = createHarness();
		const main = h.makeCtx(mainDir);
		const todoPath = path.join(mainDir, "TODO.md");
		expect(fs.existsSync(todoPath)).toBe(false);

		// 1. /todo-sync --no-init does NOT create board when missing
		await h.commands.get("todo-sync")!.handler("--no-init", main.ctx);
		expect(fs.existsSync(todoPath)).toBe(false);

		// 2. /todo-sync (no args) auto-creates default TODO.md template and notifies clearly
		await h.commands.get("todo-sync")!.handler("", main.ctx);
		expect(fs.existsSync(todoPath)).toBe(true);
		expect(h.notices[h.notices.length - 1]!).toContain("已初始化默认看板模板 `TODO.md`");

		// 3. Remove board and test todo_sync_board tool: init_board:false skips creation, default {} auto-creates
		fs.unlinkSync(todoPath);
		const syncNoInit = await h.tools.get("todo_sync_board")!.execute(
			"ts1",
			{ init_board: false },
			undefined,
			undefined,
			main.ctx,
		);
		expect(syncNoInit.details.sync.created).toBe(false);
		expect(fs.existsSync(todoPath)).toBe(false);

		const syncAutoInit = await h.tools.get("todo_sync_board")!.execute("ts2", {}, undefined, undefined, main.ctx);
		expect(syncAutoInit.details.sync.created).toBe(true);
		expect(fs.existsSync(todoPath)).toBe(true);
		expect(syncAutoInit.content[0].text).toContain("已初始化默认看板模板 `TODO.md`");

		// 4. todo_assign_existing three-layer defense: (0, line), (id, 0), same-card (id, line), conflicting (id, line)
		const t1 = todoAdd(mainDir, "工具派发任务一").task.id;
		const t2 = todoAdd(mainDir, "工具派发任务二").task.id;
		const cur = fs.readFileSync(todoPath, "utf-8");
		fs.writeFileSync(todoPath, cur.replace("## 待做\n", "## 待做\n- [ ] 受限模式手填卡\n"), "utf-8");
		const lineOf = (sub: string) => fs.readFileSync(todoPath, "utf-8").split(/\r?\n/).findIndex(l => l.includes(sub)) + 1;

		// task_id=0 + card_line=N -> succeeds
		const snapshot = await h.tools.get("todo_list_board")!.execute("list", {}, undefined, undefined, main.ctx);
		const card = snapshot.details.untracked_cards[0];
		const assignZeroId = await h.tools.get("todo_assign_existing")!.execute(
			"ta-zero-id",
			{ task_id: 0, card_line: card.line_no, card_fingerprint: card.fingerprint, branch: "feat/a" },
			undefined,
			undefined,
			main.ctx,
		);
		expect(assignZeroId.isError).not.toBe(true);
		expect(assignZeroId.details.ok).toBe(true);
		expect(assignZeroId.details.task.title).toBe("受限模式手填卡");
		await h.tools.get("todo_unbind")!.execute(
			"tu-free-a",
			{ task_id: assignZeroId.details.task.id, requeue_board: false },
			undefined,
			undefined,
			main.ctx,
		);

		// task_id=t1 + card_line=0 -> succeeds
		const assignZeroLine = await h.tools.get("todo_assign_existing")!.execute(
			"ta-zero-line",
			{ task_id: t1, card_line: 0, branch: "feat/a" },
			undefined,
			undefined,
			main.ctx,
		);
		expect(assignZeroLine.details.ok).toBe(true);
		expect(assignZeroLine.details.task.id).toBe(t1);
		await h.tools.get("todo_unbind")!.execute(
			"tu-requeue-t1",
			{ task_id: t1, requeue_board: true },
			undefined,
			undefined,
			main.ctx,
		);

		// Same card both positive -> succeeds
		const assignSame = await h.tools.get("todo_assign_existing")!.execute(
			"ta-same",
			{ task_id: t1, card_line: lineOf(`[T${t1}]`), branch: "feat/a" },
			undefined,
			undefined,
			main.ctx,
		);
		expect(assignSame.details.ok).toBe(true);
		expect(assignSame.details.task.id).toBe(t1);

		// Conflicting both positive -> fails cleanly
		const assignConflict = await h.tools.get("todo_assign_existing")!.execute(
			"ta-conflict",
			{ task_id: t1, card_line: lineOf(`[T${t2}]`), branch: "feat/b" },
			undefined,
			undefined,
			main.ctx,
		);
		expect(assignConflict.isError).toBe(true);
		expect(assignConflict.details.ok).toBe(false);
		expect(assignConflict.details.error).toContain("不一致");
	});
});
