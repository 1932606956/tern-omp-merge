import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
	claimNextRequest,
	executeLocalMerge,
	finalizeVerification,
	humanGateOverride,
	initQueue,
	joinSession,
	openDb,
	pollWakeAndPendingWork,
	recordVerdict,
	resetPollBackoffState,
	resolveRepoPaths,
	setPausedState,
	submitMergeRequest,
	todoAdd,
	todoAssign,
	todoAuto,
	todoStatus,
	todoSync,
	todoUnbind,
	unconsumeWakeSignals,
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
	resetPollBackoffState();

	tmp = fs.mkdtempSync(path.join(os.tmpdir(), "omq-cross-todo-"));
	mainDir = path.join(tmp, "repo-main");
	devADir = path.join(tmp, "repo-a");
	devBDir = path.join(tmp, "repo-b");

	fs.mkdirSync(mainDir, { recursive: true });
	git(mainDir, "init", "-q", "-b", "main");
	git(mainDir, "config", "user.name", "Test Engineer");
	git(mainDir, "config", "user.email", "engineer@example.com");
	git(mainDir, "config", "core.autocrlf", "false");
	commitFile(mainDir, "base.txt", "hello\n", "base commit");

	git(mainDir, "worktree", "add", "-q", "-b", "feat/a", devADir);
	git(mainDir, "worktree", "add", "-q", "-b", "feat/b", devBDir);

	initQueue(mainDir, "echo verify-ok", "main");
	joinSession(mainDir, "main-sess");
	joinSession(devADir, "dev-a-sess");
	joinSession(devBDir, "dev-b-sess");
});

afterEach(() => {
	if (savedConfig === undefined) delete process.env.OMP_MERGE_CONFIG;
	else process.env.OMP_MERGE_CONFIG = savedConfig;
	resetPollBackoffState();
	fs.rmSync(tmp, { recursive: true, force: true });
});

describe("cross-engine TS + Python TODO.md lifecycle", () => {
	test("end-to-end todoAdd -> todoAssign -> dev wake -> submit -> claim -> verdict -> merge -> verify -> TODO.md done", () => {
		// 1. Main adds card and assigns to feat/a via TS bridge -> Python single writer
		const added = todoAdd(mainDir, "实现日志脱敏模块", "  - 屏蔽手机号与 Token");
		expect(added.ok).toBe(true);
		expect(added.task.id).toBe(1);
		expect(added.task.status).toBe("PENDING");

		const todoPath = path.join(mainDir, "TODO.md");
		expect(fs.existsSync(todoPath)).toBe(true);
		expect(fs.readFileSync(todoPath, "utf-8")).toContain("- [ ] 实现日志脱敏模块 [T1]");

		const assigned = todoAssign(mainDir, { id: 1, branch: "feat/a", note: "优先处理" });
		expect(assigned.ok).toBe(true);
		expect(assigned.task.status).toBe("IN_PROGRESS");
		expect(assigned.task.assigned_branch).toBe("feat/a");
		expect(assigned.dev_omp_pid).toBe(process.pid);
		expect(fs.readFileSync(todoPath, "utf-8")).toContain("[T1 @feat/a]");

		// 2. Dev branch pollWakeAndPendingWork receives task_assigned wake with sync main & no-TODO.md rules
		const devWake = pollWakeAndPendingWork(devADir, "dev-a-sess");
		expect(devWake.shouldWake).toBe(true);
		expect(devWake.role).toBe("dev");
		expect(devWake.kind).toBe("task_assigned");
		expect(devWake.prompt).toContain("[T1]");
		expect(devWake.prompt).toContain("main");
		expect(devWake.prompt).toContain("TODO.md");
		expect(devWake.signalIds?.length).toBeGreaterThan(0);

		// Verify unconsumeWakeSignals rolls back consumption if delivery fails
		unconsumeWakeSignals(devADir, devWake.signalIds!);
		const devWakeRetry = pollWakeAndPendingWork(devADir, "dev-a-sess");
		expect(devWakeRetry.shouldWake).toBe(true);
		expect(devWakeRetry.prompt).toContain("[T1]");

		// 3. Dev commits and submits MR via TS -> binds todo_task_id in SQLite without touching TODO.md
		const todoMtimeBefore = fs.statSync(todoPath).mtimeMs;
		commitFile(devADir, "mask.ts", "export const mask = (s: string) => '***';\n", "add log mask");
		const sub = submitMergeRequest(devADir, "实现日志脱敏", "单测通过");
		expect(sub.request.todo_task_id).toBe(1);
		expect(fs.statSync(todoPath).mtimeMs).toBe(todoMtimeBefore);

		// 4. Main claims -> TODO.md moves to 审校中 with #MR1 · 审校中
		const claimed = claimNextRequest(mainDir);
		expect(claimed.claimed).toBe(true);
		expect(claimed.request?.todo_task_id).toBe(1);
		expect(claimed.todoSyncWarning).toBeUndefined();
		const boardInReview = fs.readFileSync(todoPath, "utf-8");
		expect(boardInReview).toContain("[T1 @feat/a #MR1 · 审校中]");

		// 5. Verdict approved -> executeLocalMerge -> finalizeVerification(passed=true) -> TODO.md [x] in 已完成
		recordVerdict(mainDir, sub.request.id, "approved", "clean impl");
		const merged = executeLocalMerge(mainDir, sub.request.id);
		expect(merged.ok).toBe(true);
		const verified = finalizeVerification(mainDir, sub.request.id, true, "all tests green");
		expect(verified.request.status).toBe("MERGED");
		expect(verified.todoSyncWarning).toBeUndefined();

		const boardDone = fs.readFileSync(todoPath, "utf-8");
		expect(boardDone).toContain("- [x] 实现日志脱敏模块 [T1 @feat/a #MR1]");
		expect(boardDone).toContain("  - 屏蔽手机号与 Token");

		// feat/a should now be released and eligible again
		const st = todoStatus(mainDir);
		expect(st.eligible_worktrees.some(w => w.branch === "feat/a")).toBe(true);
	});

	test("reassignment revokes stale wakes and detaches the previous MR across engines", () => {
		const { task } = todoAdd(mainDir, "handoff", "", "feat/a", true);
		const pending = pollWakeAndPendingWork(devADir, "dev-a-sess");
		expect(pending.kind).toBe("task_assigned");
		todoUnbind(mainDir, task.id, true);
		unconsumeWakeSignals(devADir, pending.signalIds!);
		expect(pollWakeAndPendingWork(devADir, "dev-a-sess").shouldWake).toBe(false);
		todoAssign(mainDir, { id: task.id, branch: "feat/a" });
		commitFile(devADir, "a.txt", "first", "first pass");
		const { request } = submitMergeRequest(devADir, "first", "");
		todoUnbind(mainDir, task.id, true);
		todoAssign(mainDir, { id: task.id, branch: "feat/b" });
		humanGateOverride(mainDir, request.id, "reject", "old branch");
		const current = todoStatus(mainDir).tasks[0]!;
		expect(current.assigned_branch).toBe("feat/b");
		expect(current.status).toBe("IN_PROGRESS");
		expect(current.merge_request_id).toBeNull();
		expect(pollWakeAndPendingWork(devBDir, "dev-b-sess").prompt).toContain("handoff");
	});

	test("test_merged_flush_failure_is_nonfatal_and_recovers_via_poll", () => {
		const added = todoAdd(mainDir, "测试非致命刷盘降级", "", "feat/a", true);
		expect(added.task.id).toBe(1);

		commitFile(devADir, "nonfatal.ts", "export const ok = true;\n", "nonfatal change");
		const sub = submitMergeRequest(devADir, "nonfatal", "");

		claimNextRequest(mainDir);
		recordVerdict(mainDir, sub.request.id, "approved", "ok");
		executeLocalMerge(mainDir, sub.request.id);

		// Simulate TODO.md flush failure during finalizeVerification by tracking TODO.md in git index
		// (only staged in index -> assert_todo_untracked fails closed, while main merge commit stays intact!)
		git(mainDir, "add", "-f", "TODO.md");

		const verified = finalizeVerification(mainDir, sub.request.id, true, "verify green");
		expect(verified.request.status).toBe("MERGED");
		expect(verified.todoSyncWarning).toBeTruthy();
		expect(verified.todoSyncWarning).toContain("TODO.md");

		// Verify board_dirty is still 1 in SQLite and MR remains MERGED (NOT rolled back)
		const paths = resolveRepoPaths(mainDir)!;
		const db = openDb(paths.dbPath, false);
		try {
			const dirtyRow = db.query("SELECT status, board_dirty FROM todo_tasks WHERE id = 1").get() as any;
			expect(dirtyRow.status).toBe("DONE");
			expect(dirtyRow.board_dirty).toBe(1);
		} finally {
			db.close();
		}

		// Fix the git tracking conflict, pause the queue (and keep todo_auto_dispatch=false),
		// then verify pollWakeAndPendingWork unconditionally flushes board_dirty=1!
		git(mainDir, "rm", "--cached", "-q", "TODO.md");
		setPausedState(mainDir, true, "manual pause");

		const pollRes = pollWakeAndPendingWork(mainDir, "main-sess");
		expect(pollRes.shouldWake).toBe(false);
		expect(pollRes.todoSyncWarning).toBeUndefined();

		const db2 = openDb(paths.dbPath, false);
		try {
			const cleanRow = db2.query("SELECT status, board_dirty FROM todo_tasks WHERE id = 1").get() as any;
			expect(cleanRow.status).toBe("DONE");
			expect(cleanRow.board_dirty).toBe(0);
		} finally {
			db2.close();
		}
		expect(fs.readFileSync(path.join(mainDir, "TODO.md"), "utf-8")).toContain("- [x] 测试非致命刷盘降级 [T1 @feat/a #MR1]");
	});

	test("dev-branch humanGateOverride marks board_dirty without touching TODO.md and main poll flushes it", () => {
		todoAdd(mainDir, "开发分支驳回测试", "", "feat/a", true);
		commitFile(devADir, "rej.ts", "export const r = 1;\n", "rej");
		const sub = submitMergeRequest(devADir, "rej", "");

		const todoPath = path.join(mainDir, "TODO.md");
		const beforeText = fs.readFileSync(todoPath, "utf-8");

		// Reject from dev branch -> updates SQLite todo_tasks.status=REJECTED & board_dirty=1, NEVER touches TODO.md
		const rejected = humanGateOverride(devADir, sub.request.id, "reject", "需求变更");
		expect(rejected.status).toBe("REJECTED");
		expect(fs.readFileSync(todoPath, "utf-8")).toBe(beforeText);

		// Main poll flushes TODO.md automatically
		pollWakeAndPendingWork(mainDir, "main-sess");
		const afterText = fs.readFileSync(todoPath, "utf-8");
		expect(afterText).toContain("✕ 已驳回");
	});

	test("priority watchdog: merge queue preempts TODO auto-dispatch, respects cooldown, and applies backoff", () => {
		todoSync(mainDir, true);
		const todoPath = path.join(mainDir, "TODO.md");
		fs.writeFileSync(
			todoPath,
			"# TODO\n\n## 待做\n- [ ] 优化查询性能\n\n## 进行中\n\n## 审校中\n\n## 已完成\n",
			"utf-8",
		);

		// Enable auto dispatch with 30s cooldown
		const autoRes = todoAuto(mainDir, true, 30);
		expect(autoRes.auto_dispatch).toBe(true);
		expect(autoRes.cooldown_sec).toBe(30);

		// Fresh mtime (< 30s cooldown) -> should NOT wake for TODO dispatch
		const pollCooldown = pollWakeAndPendingWork(mainDir, "main-sess");
		expect(pollCooldown.shouldWake).toBe(false);

		// Backdate TODO.md mtime by 60s -> past cooldown
		const oldTime = new Date(Date.now() - 60_000);
		fs.utimesSync(todoPath, oldTime, oldTime);

		// Submit an MR on feat/a -> Priority 1 (merge queue) MUST preempt TODO auto-dispatch!
		commitFile(devADir, "prio.ts", "export const p = 1;\n", "prio");
		const sub = submitMergeRequest(devADir, "prio mr", "");

		const pollMerge = pollWakeAndPendingWork(mainDir, "main-sess");
		expect(pollMerge.shouldWake).toBe(true);
		expect(pollMerge.kind).toBe("merge");
		expect(pollMerge.prompt).toContain(`#${sub.request.id}`);

		// Immediate second poll for same (request_id, status) is suppressed by backoff
		const pollMergeBackoff = pollWakeAndPendingWork(mainDir, "main-sess");
		expect(pollMergeBackoff.shouldWake).toBe(false);

		// Reject MR so merge queue becomes idle (feat/b is still clean & idle!)
		humanGateOverride(mainDir, sub.request.id, "reject", "done testing priority");

		// Now queue is idle, TODO.md mtime > cooldown, and feat/a & feat/b are eligible -> Priority 2 wakes!
		const pollTodo = pollWakeAndPendingWork(mainDir, "main-sess");
		expect(pollTodo.shouldWake).toBe(true);
		expect(pollTodo.kind).toBe("todo_dispatch");
		expect(pollTodo.prompt).toContain("todo_list_board");
		expect(pollTodo.prompt).toContain("todo_assign_existing");

		// Immediate second poll with identical (mtimeMs, eligibleSig) is suppressed by dedupe backoff
		const pollTodoBackoff = pollWakeAndPendingWork(mainDir, "main-sess");
		expect(pollTodoBackoff.shouldWake).toBe(false);

		// Unbind helper check
		const created = todoAdd(mainDir, "可解绑任务", "", "feat/b", true);
		const unbound = todoUnbind(mainDir, created.task.id, true, "改派其他分支");
		expect(unbound.task.status).toBe("PENDING");
		expect(unbound.task.assigned_branch).toBe("");
	});

	test("rework resubmit sets board_dirty=1 without touching TODO.md and main poll refreshes #MR tag", () => {
		const added = todoAdd(mainDir, "返工重提刷新MR号", "", "feat/a", true);
		expect(added.task.id).toBe(1);
		const todoPath = path.join(mainDir, "TODO.md");

		// Round 1 submit -> claim -> changes_requested -> TODO.md shows #MR1
		commitFile(devADir, "rw.ts", "export const v = 1;\n", "rw v1");
		const sub1 = submitMergeRequest(devADir, "rw v1", "");
		expect(sub1.request.id).toBe(1);
		claimNextRequest(mainDir);
		recordVerdict(mainDir, sub1.request.id, "changes_requested", "need v2");
		expect(fs.readFileSync(todoPath, "utf-8")).toContain("#MR1");

		// Round 2 rework resubmit on dev branch: sets board_dirty=1 and merge_request_id=2, NEVER touches TODO.md
		const todoBeforeText = fs.readFileSync(todoPath, "utf-8");
		const todoBeforeMtime = fs.statSync(todoPath).mtimeMs;
		commitFile(devADir, "rw.ts", "export const v = 2;\n", "rw v2");
		const sub2 = submitMergeRequest(devADir, "rw v2", "");
		expect(sub2.request.id).toBe(2);
		expect(sub2.request.todo_task_id).toBe(1);
		expect(fs.readFileSync(todoPath, "utf-8")).toBe(todoBeforeText);
		expect(fs.statSync(todoPath).mtimeMs).toBe(todoBeforeMtime);

		const paths = resolveRepoPaths(mainDir)!;
		const dbBefore = openDb(paths.dbPath, false);
		try {
			const row = dbBefore.query("SELECT merge_request_id, board_dirty FROM todo_tasks WHERE id = 1").get() as any;
			expect(row.merge_request_id).toBe(2);
			expect(row.board_dirty).toBe(1);
		} finally {
			dbBefore.close();
		}

		// Main branch poll flushes board_dirty=1 and refreshes #MR2 in TODO.md
		const pollRes = pollWakeAndPendingWork(mainDir, "main-sess");
		expect(pollRes.todoSyncWarning).toBeUndefined();
		const boardAfter = fs.readFileSync(todoPath, "utf-8");
		expect(boardAfter).toContain("#MR2");
		expect(boardAfter).not.toContain("#MR1");

		const dbAfter = openDb(paths.dbPath, false);
		try {
			const row = dbAfter.query("SELECT board_dirty FROM todo_tasks WHERE id = 1").get() as any;
			expect(row.board_dirty).toBe(0);
		} finally {
			dbAfter.close();
		}
	});

	test("cross-process TS -> Python CLI handles space+Chinese cwd and leading-dash option values", () => {
		const cnMainDir = path.join(tmp, "repo main 测试");
		const cnDevDir = path.join(tmp, "repo dev 测试");
		fs.mkdirSync(cnMainDir, { recursive: true });
		git(cnMainDir, "init", "-q", "-b", "main");
		git(cnMainDir, "config", "user.name", "Test Engineer");
		git(cnMainDir, "config", "user.email", "engineer@example.com");
		git(cnMainDir, "config", "core.autocrlf", "false");
		commitFile(cnMainDir, "README.md", "cn repo\n", "init cn");
		git(cnMainDir, "worktree", "add", "-q", "-b", "feat/cn", cnDevDir);

		initQueue(cnMainDir, "", "main");
		joinSession(cnMainDir, "cn-main");
		joinSession(cnDevDir, "cn-dev");

		// --title=--assign and --body=-fix must NOT confuse Python argparse
		const added = todoAdd(cnMainDir, "--assign", "-fix", "feat/cn", true);
		expect(added.ok).toBe(true);
		expect(added.task.title).toBe("--assign");
		expect(added.task.body).toContain("-fix");
		expect(added.task.assigned_branch).toBe("feat/cn");

		const unbound = todoUnbind(cnMainDir, added.task.id, true, "--requeue-reason");
		expect(unbound.ok).toBe(true);
		expect(unbound.task.status).toBe("PENDING");

		const reassigned = todoAssign(cnMainDir, { id: added.task.id, branch: "feat/cn", note: "-urgent-note" });
		expect(reassigned.ok).toBe(true);
		expect(reassigned.task.assigned_branch).toBe("feat/cn");

		const boardText = fs.readFileSync(path.join(cnMainDir, "TODO.md"), "utf-8");
		expect(boardText).toContain("--assign");
		expect(boardText).toContain("-fix");
	});

	test("pollWakeAndPendingWork handles dev human_rejected without rework prompt and mixed human_rejected + task_assigned", () => {
		// Case A: pure human_rejected must NOT append rework/resubmit prompt
		commitFile(devADir, "rej1.ts", "export const a = 1;\n", "rej1");
		const subA = submitMergeRequest(devADir, "rej1", "");
		humanGateOverride(mainDir, subA.request.id, "reject", "需求已取消");

		const wakeRej = pollWakeAndPendingWork(devADir, "dev-a-sess");
		expect(wakeRej.shouldWake).toBe(true);
		expect(wakeRej.role).toBe("dev");
		expect(wakeRej.kind).toBe("human_rejected");
		expect(wakeRej.prompt).toContain("人工驳回");
		expect(wakeRej.prompt).not.toContain("请完成修复");
		expect(wakeRej.prompt).not.toContain("重新提单");
		expect(wakeRej.prompt).not.toContain("merge_submit");

		// Case B: mixed human_rejected + task_assigned guides dev ONLY to start the new task
		commitFile(devBDir, "rej2.ts", "export const b = 1;\n", "rej2");
		const subB = submitMergeRequest(devBDir, "rej2", "");
		humanGateOverride(mainDir, subB.request.id, "reject", "旧实现废弃");
		todoAdd(mainDir, "全新看板任务B", "  - 独立实现模块B", "feat/b", true);

		const wakeMixed = pollWakeAndPendingWork(devBDir, "dev-b-sess");
		expect(wakeMixed.shouldWake).toBe(true);
		expect(wakeMixed.role).toBe("dev");
		expect(wakeMixed.kind).toBe("task_assigned");
		expect(wakeMixed.prompt).toContain("全新看板任务B");
		expect(wakeMixed.prompt).toContain("人工驳回");
		expect(wakeMixed.prompt).toContain("新任务开工");
		expect(wakeMixed.prompt).not.toContain("请完成修复");
		expect(wakeMixed.prompt).not.toContain("重新提单");
	});
});
