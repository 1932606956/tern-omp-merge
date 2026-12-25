import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import ompMergeQueueExtension from "../omp-extension/index";
import {
	initQueue,
	openDb,
	resetPollBackoffState,
	resolveRepoPaths,
	setPausedState,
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
	setSendUserMessageImpl: (fn: (text: string, opts: any) => void) => void;
	makeCtx: (cwd: string) => {
		ctx: any;
		notifications: Array<{ msg: string; level: string }>;
		intervals: Array<() => void>;
	};
}

function createHarness(): MockHarness {
	const commands = new Map<string, { description: string; handler: (args: string, ctx: any) => Promise<void> | void }>();
	const tools = new Map<string, { name: string; execute: (...args: any[]) => Promise<any> }>();
	const events = new Map<string, Array<(event: any, ctx: any) => Promise<void> | void>>();
	const notices: string[] = [];
	const userMessages: Array<{ text: string; opts: any }> = [];

	let sendUserMessageImpl = (text: string, opts: any) => {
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
		makeCtx: (cwd: string) => {
			const notifications: Array<{ msg: string; level: string }> = [];
			const intervals: Array<() => void> = [];
			const ctx = {
				cwd,
				agent: { kind: "main" },
				isIdle: () => true,
				hasPendingMessages: () => false,
				sessionManager: { getSessionId: () => "mock-session" },
				setInterval: (fn: () => void, _ms: number) => {
					intervals.push(fn);
					return 1;
				},
				ui: {
					notify: (msg: string, level = "info") => {
						notifications.push({ msg, level });
					},
				},
			};
			return { ctx, notifications, intervals };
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
		const sub1 = await h.tools
			.get("merge_submit")!
			.execute("m1", { summary: "缓存优化", test_notes: "ok" }, undefined, undefined, devA.ctx);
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
});
