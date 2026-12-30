import { Database } from "bun:sqlite";
import * as path from "node:path";
import { runPreReview } from "./pre-review";
import { getMeta, isPidAlive, resolveRepoPaths, runGit, worktreeKey } from "./store";

const AGY_SESSION = /^agy:[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;

class PreReviewError extends Error {}

async function main() {
	// Never read dotenv or project configuration from the submitted worktree.
	process.chdir(import.meta.dir);
	const raw = JSON.parse(await Bun.stdin.text()) as {
		cwd?: unknown;
		session_id?: unknown;
		pid?: unknown;
		summary?: unknown;
		test_notes?: unknown;
		contract?: unknown;
		write_scope?: unknown;
	};
	const cwd = raw.cwd;
	const session_id = raw.session_id;
	const pid = raw.pid;
	if (
		typeof cwd !== "string" ||
		!path.isAbsolute(cwd) ||
		/[\0\r\n]/.test(cwd) ||
		typeof session_id !== "string" ||
		!AGY_SESSION.test(session_id) ||
		typeof pid !== "number" ||
		!Number.isSafeInteger(pid) ||
		pid <= 0 ||
		pid > 0x7fffffff
	) {
		throw new PreReviewError("无效的 agy 预审参数。");
	}
	const root = resolveRepoPaths(cwd);
	const key = worktreeKey(cwd);
	if (!root || worktreeKey(root.toplevel) !== key) {
		throw new PreReviewError("必须指定开发工作树根目录。");
	}
	const db = new Database(root.dbPath, { readonly: true });
	try {
		const meta = getMeta(db);
		const branch = runGit(root.toplevel, ["symbolic-ref", "--quiet", "--short", "HEAD"]);
		const curBranch = branch.status === 0 ? branch.stdout.trim() : "";
		if (!curBranch || curBranch === meta.target_branch) {
			throw new PreReviewError("独立预审仅限开发分支工作树执行。");
		}
		const now = Date.now();
		const owner = db
			.query(
				"SELECT p.worktree_path FROM peers p JOIN session_bindings USING(worktree_key,session_id) " +
					"WHERE p.worktree_key=? AND p.session_id=? AND p.omp_pid=? AND p.role='dev' AND p.branch=? " +
					"AND p.agent_state!='offline' AND p.updated_at BETWEEN ? AND ?",
			)
			.get(key, session_id, pid, curBranch, now - 20_000, now) as { worktree_path: string } | null;
		if (!owner || worktreeKey(owner.worktree_path) !== key || !isPidAlive(pid)) {
			throw new PreReviewError("agy 开发会话绑定或心跳已变化，拒绝执行独立预审。");
		}
	} finally {
		db.close();
	}
	const writeScope = Array.isArray(raw.write_scope)
		? raw.write_scope.filter((x): x is string => typeof x === "string")
		: undefined;
	const result = await runPreReview(root.toplevel, {
		summary: typeof raw.summary === "string" ? raw.summary : undefined,
		testNotes: typeof raw.test_notes === "string" ? raw.test_notes : undefined,
		contract: typeof raw.contract === "string" ? raw.contract : undefined,
		writeScope,
	});
	return { ...result };
}

if (import.meta.main) {
	try {
		console.log(JSON.stringify(await main()));
	} catch (error) {
		const message = error instanceof PreReviewError ? error.message : "预审执行失败，请检查模型、工作树干净状态和门禁配置。";
		console.log(JSON.stringify({ ok: false, status: "UNAVAILABLE", error: message }));
		process.exitCode = 1;
	}
}
