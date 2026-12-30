import { Database } from "bun:sqlite";
import * as path from "node:path";
import { judgeReport, resolveJudge } from "./judge";
import {
	getMeta, isPidAlive, resolveRepoPaths, reviewWithJudge, runGit, updateQueueConfig, worktreeKey,
	type JudgeThresholds, type MergeRequestRecord, type QueueMeta, type RepoPaths,
} from "./store";

// A standalone Bun process has no ExtensionContext. Use only the operator's
// OMP profile, with the same credential broker, registry and native transport.
async function withOperatorJudge<T>(expected: string | undefined, use: (
	registry: Parameters<typeof resolveJudge>[1], judge: ReturnType<typeof resolveJudge>, recheck: () => Promise<unknown>,
) => Promise<T>): Promise<T> {
	const { distrustProject, getModelDbPath } = await import("@oh-my-pi/pi-utils");
	distrustProject();
	const { Settings } = await import("@oh-my-pi/pi-coding-agent/config/settings");
	const { cfgOffline, cfgNoJudge } = await import("@oh-my-pi/pi-coding-agent/config/auxiliary-model-policy");
	const loadSettings = async () => {
		const settings = await Settings.loadReadOnly();
		// There is no active OMP provider against which to check a restricted call.
		if (cfgOffline.get(settings) || cfgNoJudge.get(settings) || (expected !== undefined && settings.getModelRole("judge")?.trim() !== expected)) {
			throw new Error("OMP judge 角色不可用或受限。");
		}
		return settings;
	};
	const settings = await loadSettings();
	const agentDir = settings.getAgentDir();
	const { ModelRegistry } = await import("@oh-my-pi/pi-coding-agent/config/model-registry");
	const { discoverSessionAuthStorage } = await import("@oh-my-pi/pi-coding-agent/session/auth-broker-config");
	const auth = await discoverSessionAuthStorage(agentDir, { settings });
	let registry: InstanceType<typeof ModelRegistry> | undefined;
	try {
		registry = new ModelRegistry(auth, path.join(agentDir, "models.yml"), { settings, cacheDbPath: getModelDbPath(agentDir) });
		return await use(registry, resolveJudge(settings.getModelRole("judge"), registry), loadSettings);
	} finally {
		registry?.dispose();
		auth.close();
	}
}

async function teamJudgeApproval(
	sessionId: string,
	expected: string,
	request: MergeRequestRecord,
	review: string,
	policy: QueueMeta["judge_policy"],
	thresholds: JudgeThresholds,
) {
	return withOperatorJudge(expected, async (registry, { model }, recheck) => {
		const decision = await judgeReport(registry, sessionId, model, request, review, policy, undefined, thresholds);
		if (decision.approved) await recheck();
		return decision;
	});
}

class VerdictError extends Error {}

// Only the human-facing settings panel uses this mode. A preview never submits a judgment or changes policy.
async function judgeSettings() {
	const { mode, cwd, commonDir, current, candidate } = JSON.parse(await Bun.stdin.text());
	if (!["preview", "enable", "disable"].includes(mode) || typeof cwd !== "string" || !path.isAbsolute(cwd) ||
		typeof commonDir !== "string" || !path.isAbsolute(commonDir) || typeof current !== "string" ||
		(mode === "enable" && (typeof candidate !== "string" || !candidate))) throw new VerdictError("无效的审批配置。");
	let role = "";
	if (mode !== "disable") {
		try {
			role = await withOperatorJudge(mode === "enable" ? candidate : undefined, async (_, judge) => {
				await import("@oh-my-pi/pi-ai/judgment");
				return judge.role;
			});
		} catch {
			throw new VerdictError("无法验证 OMP judge 角色。请检查模型、认证和离线限制，角色变更后需重新确认。");
		}
	}
	if (mode !== "preview") {
		try {
			updateQueueConfig(cwd, { judge_model: role }, { commonDir, judgeModel: current });
		} catch {
			throw new VerdictError("未能更新审批设置，请刷新并检查主工作树及当前授权。");
		}
	}
	return { ok: true, role };
}

const AGY_SESSION = /^agy:[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;

async function main() {
	// Neither OMP's dotenv reader nor a credential command may run in the submitted worktree.
	process.chdir(import.meta.dir);
	if (process.argv[2] === "--judge-settings") return judgeSettings();
	const { cwd, session_id, pid, request_id, verdict, feedback, findings, rework_category } = JSON.parse(await Bun.stdin.text());
	if (typeof cwd !== "string" || !path.isAbsolute(cwd) || /[\0\r\n]/.test(cwd) ||
		typeof session_id !== "string" || !AGY_SESSION.test(session_id) ||
		!Number.isSafeInteger(pid) || pid <= 0 || pid > 0x7fffffff || !Number.isSafeInteger(request_id) || request_id <= 0 ||
		!["approved", "changes_requested", "blocked_human"].includes(verdict) || typeof feedback !== "string") {
		throw new VerdictError("无效的 agy 审校参数。");
	}
	const root = resolveRepoPaths(cwd);
	const key = worktreeKey(cwd);
	if (!root || worktreeKey(root.toplevel) !== key) throw new VerdictError("必须指定主工作树根目录。");
	const guard = (db: Database, paths: RepoPaths, meta: QueueMeta) => {
		const branch = runGit(paths.toplevel, ["symbolic-ref", "--quiet", "HEAD"]);
		if (worktreeKey(paths.toplevel) !== key || paths.dbPath !== root.dbPath || branch.status !== 0 ||
			branch.stdout.trim() !== "refs/heads/" + meta.target_branch) {
			throw new VerdictError("主工作树或目标分支已变化。");
		}
		const now = Date.now();
		const owner = db.query(
			"SELECT p.worktree_path FROM peers p JOIN session_bindings USING(worktree_key,session_id) " +
			"JOIN merge_requests r ON r.target_branch=p.branch AND r.claimed_by_pid=p.omp_pid " +
			"WHERE p.worktree_key=? AND p.session_id=? AND p.omp_pid=? AND p.role='main' AND p.branch=? " +
			"AND p.agent_state!='offline' AND p.updated_at BETWEEN ? AND ? AND r.id=? AND r.status='REVIEWING'",
		).get(key, session_id, pid, meta.target_branch, now - 20_000, now, request_id) as { worktree_path: string } | null;
		if (!owner || worktreeKey(owner.worktree_path) !== key || !isPidAlive(pid)) {
			throw new VerdictError("agy 主会话绑定、心跳或认领状态已变化，拒绝提交审校结论。");
		}
	};

	// Reject stale/foreign callers before opening a writable queue. The store
	// repeats this guard in the verdict transaction, including after any await.
	const db = new Database(root.dbPath, { readonly: true });
	try {
		guard(db, root, getMeta(db));
	} finally {
		db.close();
	}
	const result = await reviewWithJudge(
		root.toplevel,
		request_id,
		verdict,
		feedback,
		(model, request, policy, thresholds) => teamJudgeApproval(session_id, model, request, feedback, policy, thresholds),
		guard,
		{
			findings: Array.isArray(findings) ? findings : undefined,
			reworkCategory: typeof rework_category === "string" && rework_category ? rework_category : undefined,
		},
	);
	return { ok: true, request: result.request, devOmpPid: result.devOmpPid, paused: result.paused,
		todoSyncWarning: result.todoSyncWarning ? "审校已落盘，请检查 TODO 看板同步。" : undefined };
}

if (import.meta.main) {
	try {
		console.log(JSON.stringify(await main()));
	} catch (error) {
		// Provider exceptions and external review stderr are not a public API.
		const message = error instanceof VerdictError ? error.message : "无法写入审校结论，请检查队列、认领状态和审批策略。";
		console.log(JSON.stringify({ ok: false, error: message }));
		process.exitCode = 1;
	}
}
