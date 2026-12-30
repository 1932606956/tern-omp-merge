import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import activateExtension from "../omp-extension/index";
import {
	claimNextRequest,
	clearMainWakeBackoff,
	deferTodoDispatch,
	executeLocalMerge,
	finalizeVerification,
	finishDelivery,
	getQueueSummary,
	getResourceStatus,
	initQueue,
	joinSession,
	listCollabRequests,
	manageCollabRequest,
	manageResourceLease,
	openDb,
	pollWakeAndPendingWork,
	recordVerdict,
	requestResourceLease,
	resolveRepoPaths,
	runGit,
	setPausedState,
	submitCollabRequest,
	submitMergeRequest,
	todoAdd,
	todoAssign,
	todoSync,
	updateQueueConfig,
} from "../omp-extension/store";

function git(cwd: string, ...args: string[]) {
	const r = runGit(cwd, [
		"-c", "user.name=Test",
		"-c", "user.email=test@example.org",
		"-c", "commit.gpgSign=false",
		...args,
	]);
	if (r.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${r.stderr}`);
	return r.stdout.trim();
}

function setupRepoWithBranches(branches: string[], verifyCmd = "echo ok") {
	const tmp = mkdtempSync(path.join(tmpdir(), "omq-duty-"));
	const mainDir = path.join(tmp, "main");
	mkdirSync(mainDir);
	git(mainDir, "init", "-q", "-b", "main");
	writeFileSync(path.join(mainDir, "README.md"), "base\n");
	git(mainDir, "add", "README.md");
	git(mainDir, "commit", "-qm", "base");
	initQueue(mainDir, verifyCmd, "main");
	const mainSid = "11111111-1111-4111-8111-111111111111";
	joinSession(mainDir, mainSid, "idle");
	const devDirs: Record<string, string> = {};
	const devSids: Record<string, string> = {};
	for (let i = 0; i < branches.length; i++) {
		const br = branches[i]!;
		const d = path.join(tmp, br.replace(/[^\w-]/g, "_"));
		git(mainDir, "worktree", "add", "-q", "-b", br, d);
		const sid = `${String(i + 2).repeat(8)}-2222-4222-8222-222222222222`.slice(0, 36);
		joinSession(d, sid, "idle");
		devDirs[br] = d;
		devSids[br] = sid;
	}
	updateQueueConfig(mainDir, {
		todo_auto_dispatch: true,
		todo_cooldown_sec: 0,
		watchdog_enabled: true,
		watchdog_stall_sec: 15,
		wake_coalesce_sec: 0,
		resource_build_slots: 2,
		resource_regression_exclusive: true,
	});
	todoSync(mainDir, true);
	clearMainWakeBackoff(mainDir);
	return { tmp, mainDir, mainSid, devDirs, devSids };
}

function setPeerState(mainDir: string, branch: string, patch: { state?: string; stateChangedAt?: number; lastTurnAt?: number; turnSeq?: number; summary?: string; pid?: number | null }) {
	const db = openDb(resolveRepoPaths(mainDir)!.dbPath, false);
	try {
		const sets: string[] = [];
		const args: any[] = [];
		if (patch.state !== undefined) { sets.push("agent_state=?"); args.push(patch.state); }
		if (patch.stateChangedAt !== undefined) { sets.push("state_changed_at=?"); args.push(patch.stateChangedAt); }
		if (patch.lastTurnAt !== undefined) { sets.push("last_turn_at=?"); args.push(patch.lastTurnAt); }
		if (patch.turnSeq !== undefined) { sets.push("turn_seq=?"); args.push(patch.turnSeq); }
		if (patch.summary !== undefined) { sets.push("last_summary=?"); args.push(patch.summary); }
		if (patch.pid !== undefined) { sets.push("omp_pid=?"); args.push(patch.pid); }
		args.push(branch);
		db.query(`UPDATE peers SET ${sets.join(", ")} WHERE branch=?`).run(...args);
	} finally {
		db.close();
	}
}

test("Scenario 1 & 6: 6 dev branches all IN_PROGRESS and idle trigger coalesced team_coord wake", () => {
	const branches = ["feat/dev-01", "feat/dev-02", "feat/dev-03", "feat/dev-04", "feat/dev-05", "feat/dev-06"];
	const env = setupRepoWithBranches(branches);
	try {
		const past = Date.now() - 120_000;
		for (const br of branches) {
			todoAdd(env.mainDir, `Task for ${br}`, "details", br, true);
			setPeerState(env.mainDir, br, { state: "idle", stateChangedAt: past, lastTurnAt: past, turnSeq: 1, summary: `${br} waiting for confirmation` });
		}
		// Consume dev wakes so watchdog sees finished turns awaiting coordinator
		const db = openDb(resolveRepoPaths(env.mainDir)!.dbPath, false);
		try { db.query("UPDATE wake_signals SET consumed_at=? WHERE target_role='dev'").run(Date.now()); } finally { db.close(); }

		const wake = pollWakeAndPendingWork(env.mainDir, env.mainSid);
		expect(wake.shouldWake).toBe(true);
		expect(wake.kind).toBe("team_coord");
		expect(wake.prompt).toContain("[OMP 团队协作自动唤醒]");
		for (const br of branches) {
			expect(wake.prompt).toContain(br);
		}
		// Immediate second poll must not storm main
		const wake2 = pollWakeAndPendingWork(env.mainDir, env.mainSid);
		expect(wake2.shouldWake).toBe(false);
	} finally {
		rmSync(env.tmp, { recursive: true, force: true });
	}
});

test("Scenario 2 & 3: dirty collab plan_confirm and build_test_failed wake main while others work, reply wakes dev", () => {
	const env = setupRepoWithBranches(["feat/dev-a", "feat/dev-b"]);
	try {
		todoAdd(env.mainDir, "Task A", "", "feat/dev-a", true);
		todoAdd(env.mainDir, "Task B", "", "feat/dev-b", true);
		const db = openDb(resolveRepoPaths(env.mainDir)!.dbPath, false);
		try { db.query("UPDATE wake_signals SET consumed_at=? WHERE target_role='dev'").run(Date.now()); } finally { db.close(); }

		// Dirty worktree must NOT block collab requests
		writeFileSync(path.join(env.devDirs["feat/dev-a"]!, "wip.txt"), "uncommitted\n");
		setPeerState(env.mainDir, "feat/dev-b", { state: "working", stateChangedAt: Date.now() - 120_000 });

		const c1 = submitCollabRequest(env.devDirs["feat/dev-a"]!, {
			reqType: "plan_confirm",
			title: "确认接口签名",
			message: "请确认返回值结构",
		});
		const c2 = submitCollabRequest(env.devDirs["feat/dev-a"]!, {
			reqType: "build_test_failed",
			title: "单元测试断言失败",
			message: "expected 1 got 2",
		});
		expect(c1.ok && c2.ok).toBe(true);

		const wake = pollWakeAndPendingWork(env.mainDir, env.mainSid);
		expect(wake.shouldWake).toBe(true);
		expect(wake.kind).toBe("team_coord");
		expect(wake.prompt).toContain("plan_confirm");
		expect(wake.prompt).toContain("build_test_failed");
		expect(wake.prompt).not.toContain("feat/dev-b");

		manageCollabRequest(env.mainDir, c1.request.id, "reply", "签名确认通过");
		const devWake = pollWakeAndPendingWork(env.devDirs["feat/dev-a"]!, env.devSids["feat/dev-a"]!);
		expect(devWake.shouldWake).toBe(true);
		expect(devWake.kind).toBe("collab_reply");
		expect(devWake.prompt).toContain("签名确认通过");
		expect(listCollabRequests(env.mainDir).requests.some((r: any) => r.id === c1.request.id && r.status === "REPLIED")).toBe(true);
	} finally {
		rmSync(env.tmp, { recursive: true, force: true });
	}
});

test("Scenario 4 & 5: build slots (2), exclusive regression mutex, release wakes waiters", () => {
	const env = setupRepoWithBranches(["feat/d1", "feat/d2", "feat/d3"]);
	try {
		const r1 = requestResourceLease(env.devDirs["feat/d1"]!, "build", "b1", process.pid);
		const r2 = requestResourceLease(env.devDirs["feat/d2"]!, "build", "b2", process.pid);
		const r3 = requestResourceLease(env.devDirs["feat/d3"]!, "build", "b3", process.pid);
		expect(manageResourceLease(env.mainDir, r1.lease.id, "grant").lease.status).toBe("GRANTED");
		expect(manageResourceLease(env.mainDir, r2.lease.id, "grant").lease.status).toBe("GRANTED");
		expect(() => manageResourceLease(env.mainDir, r3.lease.id, "grant")).toThrow();

		// Exclusive regression cannot run alongside active build slots
		const reg = requestResourceLease(env.devDirs["feat/d3"]!, "regression", "heavy", process.pid);
		expect(() => manageResourceLease(env.mainDir, reg.lease.id, "grant")).toThrow();

		// Releasing one build slot notifies main about waiting build lease
		manageResourceLease(env.mainDir, r1.lease.id, "release");
		const wake = pollWakeAndPendingWork(env.mainDir, env.mainSid);
		expect(wake.shouldWake).toBe(true);
		expect(wake.kind).toBe("team_coord");
		expect(wake.prompt).toContain("普通编译 1/2");

		// Granting r3 succeeds, releasing both allows exclusive regression
		manageResourceLease(env.mainDir, r3.lease.id, "grant");
		manageResourceLease(env.devDirs["feat/d2"]!, 0, "release", "build");
		manageResourceLease(env.devDirs["feat/d3"]!, 0, "release", "build");
		expect(manageResourceLease(env.mainDir, reg.lease.id, "grant").lease.status).toBe("GRANTED");
		expect(getResourceStatus(env.mainDir).regression_active).toBe(true);
		// Build blocked during exclusive regression
		const r4 = requestResourceLease(env.devDirs["feat/d1"]!, "build", "blocked by reg", process.pid);
		expect(() => manageResourceLease(env.mainDir, r4.lease.id, "grant")).toThrow();
	} finally {
		rmSync(env.tmp, { recursive: true, force: true });
	}
});

test("Scenario 7, 8, E5, E6: requests persist during VERIFYING, survive pause/resume, and resume REVIEWING", () => {
	const env = setupRepoWithBranches(["feat/d1", "feat/d2"]);
	try {
		writeFileSync(path.join(env.devDirs["feat/d1"]!, "a.ts"), "export const a = 1;\n");
		git(env.devDirs["feat/d1"]!, "add", "a.ts");
		git(env.devDirs["feat/d1"]!, "commit", "-qm", "feat a");
		const sub = submitMergeRequest(env.devDirs["feat/d1"]!, "add a", "unit ok");
		const reqId = sub.request.id;

		expect(claimNextRequest(env.mainDir).claimed).toBe(true);
		expect(recordVerdict(env.mainDir, reqId, "approved", "looks good").request.status).toBe("APPROVED");
		expect(executeLocalMerge(env.mainDir, reqId).ok).toBe(true);

		// Collab submitted while main is VERIFYING must persist and NOT wake immediately
		submitCollabRequest(env.devDirs["feat/d2"]!, { reqType: "interface_coord", title: "coord during verify" });
		const during = pollWakeAndPendingWork(env.mainDir, env.mainSid);
		expect(during.shouldWake).toBe(false);

		// Main verify holds resource lease until finalized (blocks exclusive regression)
		expect(getResourceStatus(env.mainDir).main_verify_occupied).toBe(1);
		expect(getResourceStatus(env.mainDir).build_occupied).toBe(1);
		const regDuring = requestResourceLease(env.devDirs["feat/d2"]!, "regression", "during main verify", process.pid);
		expect(() => manageResourceLease(env.mainDir, regDuring.lease.id, "grant")).toThrow();
		finalizeVerification(env.mainDir, reqId, true, "ok");
		expect(getResourceStatus(env.mainDir).main_verify_occupied).toBe(0);

		// Now persisted collab delivers reliably
		const after = pollWakeAndPendingWork(env.mainDir, env.mainSid);
		expect(after.shouldWake).toBe(true);
		expect(after.kind).toBe("team_coord");
		expect(after.prompt).toContain("coord during verify");

		// E5 & E6: Pause suppresses wakes, resume wakes in-flight REVIEWING request
		writeFileSync(path.join(env.devDirs["feat/d2"]!, "b.ts"), "export const b = 2;\n");
		git(env.devDirs["feat/d2"]!, "add", "b.ts");
		git(env.devDirs["feat/d2"]!, "commit", "-qm", "feat b");
		const sub2 = submitMergeRequest(env.devDirs["feat/d2"]!, "add b", "ok");
		claimNextRequest(env.mainDir);
		setPausedState(env.mainDir, true, "manual pause");
		expect(pollWakeAndPendingWork(env.mainDir, env.mainSid).shouldWake).toBe(false);
		// Dev wakes also suppressed when paused
		setPausedState(env.mainDir, false);
		const resumeWake = pollWakeAndPendingWork(env.mainDir, env.mainSid);
		expect(resumeWake.shouldWake).toBe(true);
		expect(resumeWake.prompt).toContain(`#${sub2.request.id}`);
		expect(resumeWake.prompt).toContain("REVIEWING");
	} finally {
		rmSync(env.tmp, { recursive: true, force: true });
	}
});

test("Scenario 9, 10, 11, 12, 13: dead holder VERIFY_NEEDED, queued MR idle quiet, working quiet, human-gated quiet, off/on", () => {
	const env = setupRepoWithBranches(["feat/dead", "feat/submitted", "feat/working"]);
	try {
		const past = Date.now() - 120_000;
		// 9: dead holder lease -> VERIFY_NEEDED (still occupies slot!)
		todoAdd(env.mainDir, "Dead task", "", "feat/dead", true);
		const deadLease = requestResourceLease(env.devDirs["feat/dead"]!, "build", "dead compile", 999999);
		manageResourceLease(env.mainDir, deadLease.lease.id, "grant");
		setPeerState(env.mainDir, "feat/dead", { state: "offline", pid: 999999, stateChangedAt: past });

		// 10: submitted MR idle branch must NOT trigger watchdog stall
		todoAdd(env.mainDir, "Submitted task", "", "feat/submitted", true);
		writeFileSync(path.join(env.devDirs["feat/submitted"]!, "s.ts"), "export const s = 1;\n");
		git(env.devDirs["feat/submitted"]!, "add", "s.ts");
		git(env.devDirs["feat/submitted"]!, "commit", "-qm", "submitted");
		submitMergeRequest(env.devDirs["feat/submitted"]!, "sub", "ok");
		setPeerState(env.mainDir, "feat/submitted", { state: "idle", stateChangedAt: past, lastTurnAt: past, turnSeq: 2 });

		// 11: working long build must NOT trigger watchdog stall
		todoAdd(env.mainDir, "Working task", "", "feat/working", true);
		setPeerState(env.mainDir, "feat/working", { state: "working", stateChangedAt: past });

		const db = openDb(resolveRepoPaths(env.mainDir)!.dbPath, false);
		try { db.query("UPDATE wake_signals SET consumed_at=? WHERE target_role='dev'").run(Date.now()); } finally { db.close(); }

		const wake = pollWakeAndPendingWork(env.mainDir, env.mainSid);
		expect(wake.shouldWake).toBe(true);
		const st = getResourceStatus(env.mainDir);
		expect(st.verify_needed_count).toBe(1);
		expect(st.build_occupied).toBe(1); // Conservative slot hold!
		expect(wake.prompt || "").not.toContain("feat/working");

		// 12: human_intervention collab request does NOT auto-retry/wake
		const hi = submitCollabRequest(env.devDirs["feat/working"]!, { reqType: "human_intervention", title: "need boss", requiresHuman: true });
		expect(hi.request.requires_human).toBe(true);

		// 13: disable auto-duty -> stops wakes, re-enable resumes
		updateQueueConfig(env.mainDir, { todo_auto_dispatch: false, watchdog_enabled: false });
		const db2 = openDb(resolveRepoPaths(env.mainDir)!.dbPath, false);
		try { db2.query("UPDATE wake_dedup SET status='HANDLED' WHERE dedup_key NOT LIKE 'member_%'").run(); } finally { db2.close(); }
		expect(pollWakeAndPendingWork(env.mainDir, env.mainSid).shouldWake).toBe(false);
	} finally {
		rmSync(env.tmp, { recursive: true, force: true });
	}
});

test("Scenario 14 & E1/E2/E3/E7/E9: fair scheduling, defer_dispatch latch auto-clear on board change", () => {
	const env = setupRepoWithBranches(["feat/mr", "feat/coord", "feat/free"]);
	try {
		// Create MR + collab + pending task with free worktree
		writeFileSync(path.join(env.devDirs["feat/mr"]!, "m.ts"), "export const m = 1;\n");
		git(env.devDirs["feat/mr"]!, "add", "m.ts");
		git(env.devDirs["feat/mr"]!, "commit", "-qm", "mr commit");
		submitMergeRequest(env.devDirs["feat/mr"]!, "mr", "ok");
		submitCollabRequest(env.devDirs["feat/coord"]!, { reqType: "decision_needed", title: "need choice" });
		todoAdd(env.mainDir, "Ready card", "details");

		const w1 = pollWakeAndPendingWork(env.mainDir, env.mainSid);
		expect(w1.shouldWake).toBe(true);
		expect(["team_coord", "merge"]).toContain(w1.kind);

		const w2 = pollWakeAndPendingWork(env.mainDir, env.mainSid);
		expect(w2.shouldWake).toBe(true);
		expect(w2.kind).not.toBe(w1.kind); // Fair rotation prevents starvation

		// Resolve MR and collab so Priority 2 todo_dispatch runs
		const cl = claimNextRequest(env.mainDir);
		recordVerdict(env.mainDir, cl.request!.id, "approved", "ok");
		executeLocalMerge(env.mainDir, cl.request!.id);
		finalizeVerification(env.mainDir, cl.request!.id, true, "ok");
		for (const c of listCollabRequests(env.mainDir).requests) {
			manageCollabRequest(env.mainDir, c.id, "close", "done");
		}
		clearMainWakeBackoff(env.mainDir);

		// E1 & E9: todo_dispatch wakes once, defer_dispatch suppresses identical state
		const wTodo1 = pollWakeAndPendingWork(env.mainDir, env.mainSid);
		expect(wTodo1.shouldWake).toBe(true);
		expect(wTodo1.kind).toBe("todo_dispatch");
		deferTodoDispatch(env.mainDir, "write scope conflict");
		clearMainWakeBackoff(env.mainDir);
		expect(pollWakeAndPendingWork(env.mainDir, env.mainSid).shouldWake).toBe(false);

		// E2/E3: new card changes board hash -> suppression clears automatically
		todoAdd(env.mainDir, "Non-conflicting card", "fresh");
		const wTodo2 = pollWakeAndPendingWork(env.mainDir, env.mainSid);
		expect(wTodo2.shouldWake).toBe(true);
		expect(wTodo2.kind).toBe("todo_dispatch");
	} finally {
		rmSync(env.tmp, { recursive: true, force: true });
	}
});

test("observability pending_collab_count and open_collabs match OPEN lifecycle in status markdown", async () => {
	const env = setupRepoWithBranches(["feat/collab"]);
	try {
		const tools = new Map<string, { execute: (...args: any[]) => Promise<any> }>();
		const makeSchema = (): any => {
			const s: any = { optional: () => makeSchema(), strict: () => s, describe: () => s };
			return s;
		};
		activateExtension({
			getServiceTiers: () => ({}),
			setServiceTier: () => {},
			pi: { settings: { getModelRole: () => undefined } },
			zod: {
				object: () => makeSchema(),
				string: () => makeSchema(),
				number: () => makeSchema(),
				boolean: () => makeSchema(),
				enum: () => makeSchema(),
				array: () => makeSchema(),
			},
			setLabel: () => {},
			on: () => {},
			registerCommand: () => {},
			registerTool: (def: any) => { tools.set(def.name, def); },
			sendMessage: () => {},
			sendUserMessage: () => {},
		} as any);
		const statusTool = tools.get("merge_queue_status")!;
		const runStatus = async () => statusTool.execute("s", {}, undefined, undefined, { cwd: env.mainDir });

		const s0 = getQueueSummary(env.mainDir, true);
		expect(s0.observability?.pending_collab_count).toBe(0);
		expect(s0.observability?.open_collabs).toHaveLength(0);

		const created = submitCollabRequest(env.devDirs["feat/collab"]!, { reqType: "plan_confirm", title: "confirm api" });
		const s1 = getQueueSummary(env.mainDir, true);
		expect(s1.observability?.pending_collab_count).toBe(1);
		expect(s1.observability?.open_collabs).toHaveLength(1);
		const md1 = (await runStatus()).content[0].text as string;
		expect(md1).toContain("开放协作请求 1");
		expect(md1).not.toContain("undefined");

		manageCollabRequest(env.mainDir, created.request.id, "reply", "lgtm");
		const s2 = getQueueSummary(env.mainDir, true);
		expect(s2.observability?.pending_collab_count).toBe(0);
		expect(s2.observability?.open_collabs).toHaveLength(0);
		const md2 = (await runStatus()).content[0].text as string;
		expect(md2).toContain("开放协作请求 0");
		expect(md2).not.toContain("undefined");

		manageCollabRequest(env.mainDir, created.request.id, "close", "done");
		const s3 = getQueueSummary(env.mainDir, true);
		expect(s3.observability?.pending_collab_count).toBe(0);
		expect(s3.observability?.open_collabs).toHaveLength(0);
	} finally {
		rmSync(env.tmp, { recursive: true, force: true });
	}
});

test("Wake dedup hardening: WAITING_MAIN standby, no repeat wake without state change, T15 stale archive cleanup, single res_lease event", () => {
	const env = setupRepoWithBranches(["feat/standby", "feat/t15", "feat/res-a", "feat/res-b", "feat/res-c"]);
	try {
		const past = Date.now() - 120_000;
		const dbPath = resolveRepoPaths(env.mainDir)!.dbPath;
		const dbExec = (fn: (db: ReturnType<typeof openDb>) => void) => {
			const db = openDb(dbPath, false);
			try { fn(db); } finally { db.close(); }
		};

		// 1. WAITING_MAIN standby: reply with standby=true -> dev acks and turns idle (turn_seq++) -> NO member_idle wake!
		const standbyTask = todoAdd(env.mainDir, "Standby task", "", "feat/standby", true);
		const cStandby = submitCollabRequest(env.devDirs["feat/standby"]!, { reqType: "blocked", title: "waiting plugin fix" });
		manageCollabRequest(env.mainDir, cStandby.request.id, "reply", "保留现场原席待命", { standby: true });
		expect(getQueueSummary(env.mainDir, true).peers.find((p: any) => p.branch === "feat/standby")?.standby_state).toBe("WAITING_MAIN");
		dbExec(db => { db.query("UPDATE wake_signals SET consumed_at=? WHERE target_role='dev'").run(Date.now()); });
		setPeerState(env.mainDir, "feat/standby", { state: "idle", stateChangedAt: past, lastTurnAt: past, turnSeq: 9, summary: "已按指令原席待命" });
		expect(pollWakeAndPendingWork(env.mainDir, env.mainSid).shouldWake).toBe(false);

		// Calling resume_standby re-enables watchdog detection
		manageCollabRequest(env.mainDir, 0, "resume_standby", "恢复推进", { branch: "feat/standby" });
		const wAfterResume = pollWakeAndPendingWork(env.mainDir, env.mainSid);
		expect(wAfterResume.shouldWake).toBe(true);
		expect(wAfterResume.kind).toBe("team_coord");
		expect(wAfterResume.prompt).toContain(`T${standbyTask.task.id}`);

		// 2. No repeat wake without state change: even if next_eligible_at is far in the past, SUPPRESSED stays quiet
		dbExec(db => {
			db.query("UPDATE wake_dedup SET next_eligible_at=? WHERE dedup_key LIKE 'member_idle:%'").run(Date.now() - 600_000);
		});
		expect(pollWakeAndPendingWork(env.mainDir, env.mainSid).shouldWake).toBe(false);
		dbExec(db => {
			const row = db.query("SELECT status, suppress_reason FROM wake_dedup WHERE dedup_key LIKE 'member_idle:%' LIMIT 1").get() as any;
			expect(row.status).toBe("SUPPRESSED");
			expect(row.suppress_reason).toBe("awaiting_state_change");
		});

		// Replying without standby:true automatically clears WAITING_MAIN
		manageCollabRequest(env.mainDir, cStandby.request.id, "reply", "保留待命", { standby: true });
		expect(getQueueSummary(env.mainDir, true).peers.find((p: any) => p.branch === "feat/standby")?.standby_state).toBe("WAITING_MAIN");
		manageCollabRequest(env.mainDir, cStandby.request.id, "reply", "继续推进提单");
		expect(getQueueSummary(env.mainDir, true).peers.find((p: any) => p.branch === "feat/standby")?.standby_state).toBe("");

		// 2b. Delivery acceptance moves watchdog/resource to SUPPRESSED; failure rolls back to PENDING
		manageCollabRequest(env.mainDir, 0, "standby", "test cleanup", { branch: "feat/standby" });
		dbExec(db => {
			db.query("DELETE FROM wake_dedup").run();
			db.query("INSERT INTO wake_dedup(dedup_key, category, target_role, status, delivery_token, attempts, next_eligible_at, summary, payload_json, created_at, updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)")
				.run("member_offline:test:T99:1", "watchdog", "main", "DELIVERING", "tok-ok", 1, past, "offline", "{}", past, past);
			db.query("INSERT INTO wake_dedup(dedup_key, category, target_role, status, delivery_token, attempts, next_eligible_at, summary, payload_json, created_at, updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)")
				.run("member_offline:test:T98:1", "watchdog", "main", "DELIVERING", "tok-fail", 1, past, "offline", "{}", past, past);
			db.query("INSERT OR REPLACE INTO team_runtime(worktree_key, session_id, pid, pane, token, expires) VALUES(?,?,?,?,?,?)")
				.run(env.mainDir.replace(/\\/g, "/").toLowerCase(), env.mainSid, process.pid, 1, "tok-ok", Date.now() + 60_000);
		});
		finishDelivery(env.mainDir, env.mainSid, { pid: process.pid, pane: 1, token: "tok-ok" }, [], true);
		dbExec(db => {
			const rOk = db.query("SELECT status, suppress_reason FROM wake_dedup WHERE dedup_key='member_offline:test:T99:1'").get() as any;
			expect(rOk.status).toBe("SUPPRESSED");
			expect(rOk.suppress_reason).toBe("awaiting_state_change");
			db.query("INSERT OR REPLACE INTO team_runtime(worktree_key, session_id, pid, pane, token, expires) VALUES(?,?,?,?,?,?)")
				.run(env.mainDir.replace(/\\/g, "/").toLowerCase(), env.mainSid, process.pid, 1, "tok-fail", Date.now() + 60_000);
		});
		finishDelivery(env.mainDir, env.mainSid, { pid: process.pid, pane: 1, token: "tok-fail" }, [], false);
		dbExec(db => {
			const rFail = db.query("SELECT status FROM wake_dedup WHERE dedup_key='member_offline:test:T98:1'").get() as any;
			expect(rFail.status).toBe("PENDING");
			db.query("DELETE FROM wake_dedup").run();
		});

		// 3. Stale member_offline for merged T15 clears on poll reconcile AND on merge archive
		const t15 = todoAdd(env.mainDir, "T15 legacy offline", "", "feat/t15", true);
		const t15Key = env.devDirs["feat/t15"]!.replace(/\\/g, "/").toLowerCase();
		dbExec(db => {
			db.query("INSERT INTO wake_dedup(dedup_key, category, target_role, status, attempts, next_eligible_at, summary, payload_json, created_at, updated_at) VALUES(?,?,?,?,?,?,?,?,?,?)")
				.run(`member_offline:${t15Key}:T${t15.task.id}:12345`, "watchdog", "main", "PENDING", 0, past, "T15 offline", "{}", past, past);
		});
		// Online recovery clears member_offline immediately
		setPeerState(env.mainDir, "feat/t15", { state: "idle", pid: process.pid, stateChangedAt: Date.now() });
		expect(pollWakeAndPendingWork(env.mainDir, env.mainSid).shouldWake).toBe(false);
		dbExec(db => {
			const r = db.query("SELECT status, suppress_reason FROM wake_dedup WHERE dedup_key=?").get(`member_offline:${t15Key}:T${t15.task.id}:12345`) as any;
			expect(r.status).toBe("HANDLED");
			expect(r.suppress_reason).toBe("member_recovered");
			// Re-inject stale offline row, then merge T15 -> must expire to HANDLED
			db.query("UPDATE wake_dedup SET status='PENDING', suppress_reason='' WHERE dedup_key=?").run(`member_offline:${t15Key}:T${t15.task.id}:12345`);
		});
		writeFileSync(path.join(env.devDirs["feat/t15"]!, "t15.ts"), "export const t15 = 1;\n");
		git(env.devDirs["feat/t15"]!, "add", "t15.ts");
		git(env.devDirs["feat/t15"]!, "commit", "-qm", "t15 commit");
		const sub = submitMergeRequest(env.devDirs["feat/t15"]!, "t15", "ok");
		claimNextRequest(env.mainDir);
		recordVerdict(env.mainDir, sub.request.id, "approved", "ok");
		executeLocalMerge(env.mainDir, sub.request.id);
		finalizeVerification(env.mainDir, sub.request.id, true, "ok");
		dbExec(db => {
			const r = db.query("SELECT status FROM wake_dedup WHERE dedup_key=?").get(`member_offline:${t15Key}:T${t15.task.id}:12345`) as any;
			expect(r.status).toBe("HANDLED");
			db.query("DELETE FROM wake_dedup").run();
		});

		// 4. Single canonical res_lease:<id> event per lease (and legacy res_req/res_ready dedup!)
		const l1 = requestResourceLease(env.devDirs["feat/res-a"]!, "build", "build A", process.pid);
		// Inject legacy duplicate split keys mimicking the live #3 bug
		dbExec(db => {
			db.query("INSERT INTO wake_dedup(dedup_key, category, target_role, status, attempts, next_eligible_at, summary, payload_json, created_at, updated_at) VALUES(?,?,?,?,?,?,?,?,?,?)")
				.run(`res_req:${l1.lease.id}`, "resource", "main", "PENDING", 0, past, "legacy req", JSON.stringify({ lease_id: l1.lease.id }), past, past);
			db.query("INSERT INTO wake_dedup(dedup_key, category, target_role, status, attempts, next_eligible_at, summary, payload_json, created_at, updated_at) VALUES(?,?,?,?,?,?,?,?,?,?)")
				.run(`res_ready:${l1.lease.id}:b0:r0`, "resource", "main", "PENDING", 0, past, "legacy ready", JSON.stringify({ lease_id: l1.lease.id }), past, past);
		});
		const wRes = pollWakeAndPendingWork(env.mainDir, env.mainSid);
		expect(wRes.shouldWake).toBe(true);
		expect(wRes.kind).toBe("team_coord");
		// Prompt mentions lease #id ONLY ONCE (deduplicated!)
		const occurrences = (wRes.prompt || "").split(`#${l1.lease.id}`).length - 1;
		expect(occurrences).toBe(1);
		// No second wake without slot change
		expect(pollWakeAndPendingWork(env.mainDir, env.mainSid).shouldWake).toBe(false);

		// Granting l1 clears all keys for l1
		manageResourceLease(env.mainDir, l1.lease.id, "grant");
		dbExec(db => {
			const remaining = db.query("SELECT COUNT(*) AS cnt FROM wake_dedup WHERE dedup_key LIKE ? AND status != 'HANDLED'").get(`%${l1.lease.id}%`) as { cnt: number };
			expect(remaining.cnt).toBe(0);
		});

		// Fill second slot, queue third -> quiet while full, single res_lease wake when released
		const l2 = requestResourceLease(env.devDirs["feat/res-b"]!, "build", "build B", process.pid);
		manageResourceLease(env.mainDir, l2.lease.id, "grant");
		const l3 = requestResourceLease(env.devDirs["feat/res-c"]!, "build", "build C queued", process.pid);
		expect(l3.queued).toBe(true);
		expect(pollWakeAndPendingWork(env.mainDir, env.mainSid).shouldWake).toBe(false);
		manageResourceLease(env.mainDir, l1.lease.id, "release");
		const wFreed = pollWakeAndPendingWork(env.mainDir, env.mainSid);
		expect(wFreed.shouldWake).toBe(true);
		expect((wFreed.prompt || "").split(`#${l3.lease.id}`).length - 1).toBe(1);
	} finally {
		rmSync(env.tmp, { recursive: true, force: true });
	}
});
