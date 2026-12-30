import * as fs from "node:fs";
import {
	bindingFor, currentBranchAndHead, getMeta, isPidAlive, listGitWorktrees, logEvent, openDb, resolveRepoPaths,
	ownsSession, runGit, withImmediateTx, worktreeKey,
} from "./store";

interface MemberRequest {
	branch: string;
	agent?: "omp" | "agy";
	create?: boolean;
	task?: string;
	resumeId?: string;
}

function clean(dir: string) {
	const status = runGit(dir, ["status", "--porcelain", "--untracked-files=normal"]);
	return status.status === 0 && !status.stdout;
}

// Only the owning Tern window can open a tab. Never put a prompt, executable
// path, branch name or user-provided arguments into a shell command.
export function launchMember(cwd: string, mainSessionId: string, request?: MemberRequest, pid = process.pid) {
	const paths = resolveRepoPaths(cwd);
	if (!paths) throw new Error("需要 Git 工作树。");
	const db = openDb(paths.dbPath, false);
	try {
		const main = currentBranchAndHead(paths.toplevel);
		const meta = getMeta(db);
		if (main.branch !== meta.target_branch || !main.headSha || main.branch === "(detached)") throw new Error("只有主集成分支可以启动成员。");
		const requireOwner = () => {
			if (!ownsSession(db, worktreeKey(paths.toplevel), main.branch, mainSessionId, pid)) throw new Error("仅绑定主会话可补员。");
		};
		requireOwner();
		if (meta.paused) throw new Error("队列已暂停。");
		const configured = request?.agent === undefined;
		const preferred = request?.agent ?? meta.member_agent;
		if (request && (preferred !== "omp" && preferred !== "agy" || request.branch === main.branch ||
			!request.branch || request.branch === "(detached)" || request.branch.startsWith("-") ||
			(request.task && (preferred !== "agy" || request.task.length > 4096 || request.task.includes("\0"))))) {
			throw new Error("请指定开发分支及 omp 或 agy；仅 agy 接受初始任务（最多 4096 字）。");
		}
		const worktrees = listGitWorktrees(paths.toplevel);
		if (!worktrees.some(w => w.key === worktreeKey(paths.toplevel) && w.branch === main.branch)) throw new Error("无法确认主工作树。");
		const mainKey = worktreeKey(paths.toplevel);
		if (!bindingFor(db, mainKey)?.tern_pane) throw new Error("请从 Tern 内的主会话启动成员。");
		const online = (key: string) => {
			const peer = bindingFor(db, key);
			return isPidAlive(peer?.omp_pid);
		};
		const hasActiveWork = (branchName: string) => Boolean(
			db.query("SELECT 1 FROM merge_requests WHERE source_branch=? AND status NOT IN ('MERGED','SUPERSEDED','REJECTED')").get(branchName) ||
			db.query("SELECT 1 FROM todo_tasks WHERE assigned_branch=? AND status IN ('ASSIGNED','IN_PROGRESS','IN_REVIEW','BLOCKED')").get(branchName),
		);
		const hasRecentLaunch = (wtKey: string, branchName: string) => Boolean(
			db.query("SELECT 1 FROM team_launch WHERE worktree_key=? AND expires>? LIMIT 1").get(wtKey, Date.now()) ||
			db.query("SELECT 1 FROM queue_events WHERE action=? AND created_at>? LIMIT 1").get("start_member:" + branchName, Date.now() - 30_000),
		);
		if (!request && !meta.todo_auto_dispatch) throw new Error("看板值守未开启。");
		const auto = !request || !!request.resumeId;
		if (!request) {
			const freePool = worktrees.filter(w =>
				w.branch && w.branch !== main.branch && w.branch !== "(detached)" &&
				!online(w.key) && clean(w.path) && !hasActiveWork(w.branch) && !hasRecentLaunch(w.key, w.branch),
			);
			const pick =
				freePool.find(w => {
					const b = bindingFor(db, w.key);
					return !!b && (b.session_id.startsWith("agy:") ? "agy" : "omp") === preferred;
				}) ??
				freePool.find(w => !bindingFor(db, w.key)) ??
				freePool.find(w => !!bindingFor(db, w.key));
			request = pick ? { branch: pick.branch } : { branch: `feat/${preferred}-${Date.now()}`, create: true };
		}
		const { branch, create, task } = request;
		let wt = worktrees.find(w => w.branch === branch);
		if (create) {
			if (wt || !/^[\p{L}\p{N}_.\/-]+$/u.test(branch) || runGit(paths.toplevel, ["check-ref-format", `refs/heads/${branch}`]).status !== 0) {
				throw new Error("需要尚未使用的合法新分支名。");
			}
			const dir = `${paths.toplevel}--${branch.replaceAll("/", "-")}`;
			if (fs.existsSync(dir)) throw new Error(`工作树路径已存在：${dir}`);
			const added = runGit(paths.toplevel, ["worktree", "add", "-b", branch, dir, main.headSha], 60_000);
			if (added.status !== 0) throw new Error(added.stderr || "创建工作树失败。");
			wt = listGitWorktrees(paths.toplevel).find(w => w.branch === branch && w.key === worktreeKey(dir));
		}
		if (!wt) throw new Error(`没有找到分支 ${branch} 的工作树，新建请显式指定 --new。`);
		const { path: dir, key } = wt;
		const binding = bindingFor(db, key);
		if (request.resumeId && binding?.session_id !== request.resumeId) throw new Error("原会话绑定已变化，已取消补员。");
		const bindingAgent: "omp" | "agy" | null = binding ? (binding.session_id.startsWith("agy:") ? "agy" : "omp") : null;
		const worktreeClean = clean(dir);
		const busyWork = hasActiveWork(branch);
		let agent: "omp" | "agy";
		let resume = false;
		let switchingOffline = false;
		if (binding) {
			if (request.resumeId || bindingAgent === preferred) {
				agent = bindingAgent!;
				resume = true;
			} else if (online(key)) {
				throw new Error(`${branch} 已有在线成员。`);
			} else if (worktreeClean && !busyWork) {
				agent = preferred;
				resume = false;
				switchingOffline = true;
			} else if (request.agent || task) {
				throw new Error("工作树已绑定其他程序且存在未提交改动或在途任务，只能恢复原会话。");
			} else {
				agent = bindingAgent!;
				resume = true;
			}
		} else {
			agent = preferred;
			resume = false;
		}
		if ((request.agent && agent !== request.agent) || (task && agent !== "agy")) {
			throw new Error("工作树已绑定其他程序，只能恢复原会话。");
		}
		const target = resolveRepoPaths(dir);
		if (!target || worktreeKey(target.commonDir) !== worktreeKey(paths.commonDir) || worktreeKey(target.toplevel) !== key ||
			currentBranchAndHead(dir).branch !== branch || (!resume && !worktreeClean)) {
			throw new Error("目标工作树不可用、分支已变化或含未提交文件。");
		}
		if (!resume && busyWork) {
			throw new Error("已有在途任务，请原会话使用 /merge-join，禁止自动接管。");
		}
		const action = "start_member:" + branch;
		const fresh = currentBranchAndHead(paths.toplevel);
		const sessionId = resume ? binding!.session_id : (agent === "omp" ? crypto.randomUUID() : null);
		const ticket = crypto.randomUUID();
		withImmediateTx(db, () => {
			requireOwner();
			const policy = getMeta(db);
			if (policy.paused || policy.target_branch !== main.branch || fresh.branch !== main.branch || fresh.headSha !== main.headSha ||
				(auto && !policy.todo_auto_dispatch) || (configured && policy.member_agent !== meta.member_agent)) {
				throw new Error("配置或主分支已变化，已取消启动。");
			}
			if (bindingFor(db, key)?.session_id !== binding?.session_id) throw new Error("绑定已变化，请刷新。");
			if (online(key)) throw new Error(`${branch} 已有在线成员。`);
			if (switchingOffline && hasActiveWork(branch)) {
				throw new Error("工作树已绑定其他程序且存在在途任务，只能恢复原会话。");
			}
			if (db.query("SELECT 1 FROM queue_events WHERE action = ? AND created_at > ? LIMIT 1").get(action, Date.now() - 30_000)) {
				throw new Error(`${branch} 近期已请求启动，请 30 秒后重试。`);
			}
			if (auto) {
				if (db.query("SELECT 1 FROM team_launch WHERE expires>? LIMIT 1").get(Date.now())) throw new Error("已有成员正在启动。");
				if (!db.query("UPDATE team_runtime SET budget=budget-1 WHERE worktree_key=? AND session_id=? AND pid=? AND budget>0")
					.run(mainKey, mainSessionId, pid).changes) throw new Error("没有自动补员额度。");
			}
			db.query("DELETE FROM team_launch WHERE expires<=?").run(Date.now());
			if (switchingOffline && binding) {
				db.query("DELETE FROM session_bindings WHERE worktree_key=? AND session_id=?").run(key, binding.session_id);
				db.query("DELETE FROM team_runtime WHERE worktree_key=?").run(key);
				db.query("DELETE FROM panel_membership WHERE worktree_key=?").run(key);
				db.query(
					"UPDATE peers SET agent_state='offline', omp_pid=NULL, session_id=NULL, tern_pane=NULL, updated_at=? WHERE worktree_key=?",
				).run(Date.now(), key);
				logEvent(db, null, "main", "member_agent_switch", binding.session_id, agent, JSON.stringify({
					branch, from_agent: bindingAgent, to_agent: agent, auto,
				}));
			}
			db.query("INSERT INTO team_launch(worktree_key,branch,directory,agent,session_id,resume,owner,owner_pid,ticket,expires,task) VALUES(?,?,?,?,?,?,?,?,?,?,?)")
				.run(key, branch, dir, agent, sessionId, Number(resume), mainSessionId, pid, ticket, Date.now() + 90_000, task ?? null);
			if (sessionId && !resume) {
				db.query("INSERT INTO session_bindings(worktree_key,session_id) VALUES(?,?)").run(key, sessionId);
				db.query("INSERT INTO peers(worktree_key,worktree_path,branch,role,agent_state,updated_at) VALUES(?,?,?,'dev','offline',?) " +
					"ON CONFLICT(worktree_key) DO UPDATE SET worktree_path=excluded.worktree_path, branch=excluded.branch, role='dev', " +
					"agent_state='offline', omp_pid=NULL, session_id=NULL, tern_pane=NULL, updated_at=excluded.updated_at").run(key, dir, branch, Date.now());
			}
			logEvent(db, null, "main", action, null, null, sessionId ?? agent);
		});
		return {
			branch, agent, session_id: sessionId, resumed: resume, worktree_path: dir, created: Boolean(create),
			...(switchingOffline && binding ? { replaced_offline_session: binding.session_id } : {}),
			message: switchingOffline
				? "已释放 " + branch + " 的离线旧绑定，并请求 Tern 在新标签页启动 " + branch + " · " + agent + "。请等待工作树面板显示在线后再派发。"
				: "已请求 Tern 在新标签页启动 " + branch + " · " + agent + "。请等待工作树面板显示在线后再派发。",
		};
	} finally { db.close(); }
}
