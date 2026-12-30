import { Database } from "bun:sqlite";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { launchMember } from "./members";
import { getPreReviewStatus } from "./pre-review";
import {
	COLLAB_REQ_TYPES,
	REWORK_CATEGORIES,
	V3_PORTABLE_KEYS,
	allowedRecoveryActions,
	applyConfigImport,
	bindingFor,
	buildBudgetSnapshot,
	claimNextRequest,
	clearMainWakeBackoff,
	DEFAULT_TODO_COOLDOWN_SEC,
	DEFAULT_TODO_FILE,
	deferTodoDispatch,
	executeLocalMerge,
	finalizeVerification,
	getConfigInspection,
	getMeta,
	getQueueSummary,
	getResourceStatus,
	initQueue,
	issueReworkOrder,
	listCollabRequests,
	manageCollabRequest,
	manageResourceLease,
	memberBudget,
	openDb,
	planAndUpdateConfig,
	planConfigImport,
	requestResourceLease,
	resolveRepoPaths,
	runGit,
	setPausedState,
	submitCollabRequest,
	submitMergeRequest,
	todoAdd,
	todoAssign,
	todoStatus,
	todoSync,
	todoUnbind,
	worktreeKey,
	type CollabReqType,
	type ConfigImportMode,
	type QueueConfigPatch,
	type RepoPaths,
	type ReviewFinding,
	type ReworkCategory,
} from "./store";
import { acpSession } from "./team";
import { safeJsonParse } from "./v3-engine";

export type AgyChannel = "cli" | "mcp";

export interface AgySessionIdentity {
	sid: string;
	pid: number;
}

export interface AgyVerdictInput {
	cwd: string;
	session_id: string;
	pid: number;
	request_id: number;
	verdict: "approved" | "changes_requested" | "blocked_human";
	feedback: string;
	findings?: ReviewFinding[];
	rework_category?: ReworkCategory;
}

export interface AgyPreReviewInput {
	cwd: string;
	session_id: string;
	pid: number;
	summary?: string;
	test_notes?: string;
	contract?: string;
	write_scope?: string[];
	timeout_ms?: number;
}

type AgyPane = { pane: number; pid: number; cwd: string; state: string; alive: boolean; omp_session_file?: string };

export interface AgyCoreDeps {
	env?: Record<string, string | undefined>;
	now?: () => number;
	verifyAgySession?: (pid: number) => AgySessionIdentity | null;
	listAgents?: () => AgyPane[];
	runVerdict?: (input: AgyVerdictInput) => unknown;
	runPreReview?: (input: AgyPreReviewInput) => unknown;
}

export interface AgyPermissionsInfo {
	can_read: boolean;
	can_write: boolean;
	can_weaken: boolean;
	bound: boolean;
	role: "main" | "dev" | "unknown";
	session_id?: string;
	pid?: number;
	pane?: number;
	reason: string;
	fallback_command?: string;
}

export interface AgyActionRequest {
	op: string;
	args?: Record<string, unknown>;
	cwd?: string;
	channel?: AgyChannel;
}

const HEARTBEAT_MAX_AGE_MS = 20_000;

const FORBIDDEN_HUMAN_OPS = new Set([
	"approve",
	"reject",
	"requeue",
	"recover",
	"judge",
	"resume",
	"join",
	"leave",
	"restore",
]);

const CONFIG_UPDATE_ALLOWED_FIELDS = new Set([
	"dry_run",
	"expected_config_version",
	"judge_policy",
	"judge_review_pct",
	"judge_tests_pct",
	"judge_sensitive_pct",
	"blocked_globs",
	"blocked_globs_add",
	"blocked_globs_remove",
	"sensitive_rules",
	"sensitive_rules_add",
	"sensitive_rules_remove",
	"conflict_resolution",
	"target_branch",
	"verify_cmd",
	"max_rounds",
	"merge_strategy",
	"member_agent",
	"member_fast",
	"todo_auto_dispatch",
	"todo_cooldown_sec",
	"todo_file",
	"stale_lock_ttl_sec",
	"reset_defaults",
	"reason",
	"import_payload",
	"import_mode",
	"accept_verify_cmd",
	...V3_PORTABLE_KEYS,
]);

const CONFIG_PATCH_KEYS: Array<keyof QueueConfigPatch> = [
	"expected_config_version",
	"judge_policy",
	"judge_review_pct",
	"judge_tests_pct",
	"judge_sensitive_pct",
	"blocked_globs",
	"blocked_globs_add",
	"blocked_globs_remove",
	"sensitive_rules",
	"sensitive_rules_add",
	"sensitive_rules_remove",
	"conflict_resolution",
	"target_branch",
	"verify_cmd",
	"max_rounds",
	"merge_strategy",
	"member_agent",
	"member_fast",
	"todo_auto_dispatch",
	"todo_cooldown_sec",
	"todo_file",
	"stale_lock_ttl_sec",
	"reset_defaults",
	...(V3_PORTABLE_KEYS as Array<keyof QueueConfigPatch>),
];

function teamActionFallbackCommand(): string {
	return `& "${process.execPath}" --no-env-file --no-install "${path.join(import.meta.dir, "team-action.ts")}" --json-stdin`;
}

export function parsePositiveInt(value: unknown, label = "编号"): number {
	if (typeof value === "number") {
		if (!Number.isSafeInteger(value) || value <= 0) throw new Error(`${label}必须为正整数。`);
		return value;
	}
	if (typeof value === "string") {
		const trimmed = value.trim().replace(/^[Tt]/, "");
		if (!/^[1-9]\d*$/.test(trimmed)) throw new Error(`${label}必须为正整数。`);
		const n = Number(trimmed);
		if (!Number.isSafeInteger(n) || n <= 0) throw new Error(`${label}必须为正整数。`);
		return n;
	}
	throw new Error(`${label}必须为正整数。`);
}

function parsePaneEnv(raw: string | undefined): number | null {
	if (!raw || !/^[1-9]\d*$/.test(raw.trim())) return null;
	const n = Number(raw.trim());
	return Number.isSafeInteger(n) && n > 0 ? n : null;
}

function listTernAgents(): AgyPane[] {
	const tern = process.platform === "win32" ? "tern.com" : "tern";
	const result = spawnSync(tern, ["agents", "--all-windows", "--json"], {
		cwd: import.meta.dir, windowsHide: true, encoding: "utf8", timeout: 5000,
	});
	if (result.status !== 0) throw new Error("无法查询 Tern 窗格，请在 Tern 合入队列面板初始化。");
	return JSON.parse(result.stdout);
}

// The MCP server runs in the plugin directory. Only the live parent ACP's pane
// can supply the workspace and the durable identity for first-use enrollment.
function currentAgyPane(pane: number, deps: AgyCoreDeps) {
	const matches = (deps.listAgents ?? listTernAgents)().filter(a => a.pane === pane);
	const agent = matches[0];
	if (matches.length !== 1 || !agent?.alive || agent.omp_session_file || !agent.cwd || !Number.isSafeInteger(agent.pid) || agent.pid <= 0) {
		throw new Error("未找到唯一在线的本地 Tern AGY 窗格。");
	}
	const identity = (deps.verifyAgySession ?? acpSession)(agent.pid);
	if (!identity?.sid.startsWith("agy:") || identity.pid !== process.ppid) {
		throw new Error("当前 MCP 进程不属于该 Tern AGY ACP 会话，拒绝初始化。");
	}
	return {
		cwd: agent.cwd,
		session: { pane, sid: identity.sid, pid: identity.pid, state: agent.state === "idle" ? "idle" as const : agent.state === "waiting_input" ? "waiting_input" as const : "working" as const },
	};
}

function parseBudgetCount(value: unknown): number {
	if (typeof value === "number") {
		if (!Number.isInteger(value) || value < 0 || value > 8) throw new Error("自动补员额度必须为 0-8 的整数。");
		return value;
	}
	if (typeof value === "string" && /^[0-8]$/.test(value.trim())) {
		return Number(value.trim());
	}
	throw new Error("自动补员额度必须为 0-8 的整数。");
}

function currentBranch(toplevel: string): string {
	const r = runGit(toplevel, ["symbolic-ref", "--quiet", "--short", "HEAD"]);
	return r.status === 0 && r.stdout.trim() ? r.stdout.trim() : "(detached)";
}

function defaultRunVerdict(input: AgyVerdictInput): unknown {
	const out = spawnSync(
		process.execPath,
		["--no-env-file", "--no-install", path.join(import.meta.dir, "team-verdict.ts")],
		{
			windowsHide: true,
			encoding: "utf8",
			cwd: import.meta.dir,
			timeout: 65_000,
			input: JSON.stringify(input),
		},
	);
	if (!out.stdout) throw new Error("审校未完成，请检查模型及门禁状态。");
	let result: any;
	try {
		result = JSON.parse(out.stdout);
	} catch {
		throw new Error("审校输出格式异常，请检查模型及门禁状态。");
	}
	if (out.status !== 0 || !result.ok) throw new Error(result.error || "审校未通过。");
	return result;
}

interface BindingEval {
	initialized: boolean;
	paths: RepoPaths;
	branch: string;
	targetBranch?: string;
	isMain: boolean;
	paused: boolean;
	permissions: AgyPermissionsInfo;
	sid?: string;
	pid?: number;
	pane?: number;
}

function evaluateAgyAccess(
	cwd: string,
	channel: AgyChannel,
	deps: AgyCoreDeps,
	verifyForWrite: boolean,
): BindingEval {
	const paths = resolveRepoPaths(cwd);
	if (!paths) {
		throw new Error(`目录不是有效的 Git 工作树: ${cwd}`);
	}
	const toplevel = paths.toplevel;
	const branch = currentBranch(toplevel);
	const env = deps.env ?? process.env;
	const now = deps.now ?? Date.now;
	const verifyAgy = deps.verifyAgySession ?? acpSession;
	const envPane = parsePaneEnv(env.TERN_PANE);
	const fallbackCmd = channel === "mcp" ? teamActionFallbackCommand() : undefined;

	if (!fs.existsSync(paths.dbPath)) {
		const reason = envPane
			? "当前仓库尚未初始化合入队列；可在主分支 Tern AGY 会话调用 merge_init 或在 Tern 队列面板（Ctrl+Alt+Shift+Q）初始化。"
			: "当前仓库尚未初始化合入队列，且未检测到 TERN_PANE；请先在 Tern 队列面板（Ctrl+Alt+Shift+Q）初始化。";
		return {
			initialized: false,
			paths,
			branch,
			isMain: false,
			paused: false,
			permissions: {
				can_read: true,
				can_write: false,
				can_weaken: false,
				bound: false,
				role: "unknown",
				reason,
				...(fallbackCmd && !envPane ? { fallback_command: fallbackCmd } : {}),
			},
		};
	}

	const key = worktreeKey(toplevel);
	const db = new Database(paths.dbPath, { readonly: true });
	let meta: ReturnType<typeof getMeta>;
	let owner: ReturnType<typeof bindingFor>;
	try {
		meta = getMeta(db);
		owner = bindingFor(db, key);
	} finally {
		db.close();
	}

	const isMain = branch !== "(detached)" && branch === meta.target_branch;
	const role: "main" | "dev" | "unknown" = branch === "(detached)" ? "unknown" : isMain ? "main" : "dev";

	if (!owner) {
		const reason = !envPane
			? channel === "mcp"
				? `当前工作树尚未绑定会话，且 MCP 进程未检测到 TERN_PANE。请在 Tern 中启动 ACP 标签页（tern acp --typed=agy）并在工作树页(4)（Ctrl+Alt+Shift+Q → 4）按 b 绑定；若已在绑定窗格内可回退执行：${fallbackCmd}`
				: "当前工作树尚未绑定会话，且未检测到 TERN_PANE。请在 Tern 中启动 ACP 标签页（tern acp --typed=agy）并在工作树页(4)按 b 绑定。"
			: "当前工作树尚未绑定任何会话。请在 Tern 合入队列面板工作树页(4)（Ctrl+Alt+Shift+Q → 4）按 b 或点击「一键绑定在线实例」绑定当前 agy ACP 会话。";
		return {
			initialized: true,
			paths,
			branch,
			targetBranch: meta.target_branch,
			isMain,
			paused: meta.paused,
			permissions: {
				can_read: true,
				can_write: false,
				can_weaken: false,
				bound: false,
				role,
				reason,
				...(fallbackCmd && !envPane ? { fallback_command: fallbackCmd } : {}),
			},
		};
	}

	if (!owner.session_id.startsWith("agy:")) {
		return {
			initialized: true,
			paths,
			branch,
			targetBranch: meta.target_branch,
			isMain,
			paused: meta.paused,
			permissions: {
				can_read: true,
				can_write: false,
				can_weaken: false,
				bound: false,
				role,
				reason: `当前工作树绑定的是非 agy 会话（${owner.session_id}），agy 仅支持只读查询。若原会话已离线，请在 Tern 工作树页(4)确认强制解绑离线会话后再绑定 agy ACP。`,
			},
		};
	}

	if (!owner.omp_pid || !owner.tern_pane) {
		return {
			initialized: true,
			paths,
			branch,
			targetBranch: meta.target_branch,
			isMain,
			paused: meta.paused,
			permissions: {
				can_read: true,
				can_write: false,
				can_weaken: false,
				bound: false,
				role,
				reason: "当前工作树绑定的 agy 会话处于离线态（无在线 PID 或 Tern 窗格）。请在 Tern 工作树页(4)按 s 恢复原会话或人工解绑后重绑。",
			},
		};
	}

	if (!envPane) {
		const reason =
			channel === "mcp"
				? `当前 MCP 进程未检测到 TERN_PANE 环境变量（可能运行在普通非 Tern 终端，或 AGY 语言服务未透传窗格环境）。只读查询不受影响；若当前位于已绑定的 Tern agy ACP 窗格，请通过终端回退调用：${fallbackCmd}（stdin 传入 {"op":"...","args":{...}}）。`
				: "未检测到 TERN_PANE 环境变量，当前不在已绑定的 Tern 窗格内，仅支持只读查询。请在 Tern 原生 ACP 标签页（tern acp --typed=agy）中执行写操作。";
		return {
			initialized: true,
			paths,
			branch,
			targetBranch: meta.target_branch,
			isMain,
			paused: meta.paused,
			permissions: {
				can_read: true,
				can_write: false,
				can_weaken: false,
				bound: false,
				role,
				reason,
				...(fallbackCmd ? { fallback_command: fallbackCmd } : {}),
			},
		};
	}

	if (owner.tern_pane !== envPane) {
		return {
			initialized: true,
			paths,
			branch,
			targetBranch: meta.target_branch,
			isMain,
			paused: meta.paused,
			permissions: {
				can_read: true,
				can_write: false,
				can_weaken: false,
				bound: false,
				role,
				reason: `当前 Tern 窗格 (TERN_PANE=${envPane}) 与当前工作树绑定的 agy 窗格 (pane=${owner.tern_pane}) 不一致，拒绝跨窗格写操作。`,
			},
		};
	}

	if (owner.branch !== branch) {
		return {
			initialized: true,
			paths,
			branch,
			targetBranch: meta.target_branch,
			isMain,
			paused: meta.paused,
			permissions: {
				can_read: true,
				can_write: false,
				can_weaken: false,
				bound: false,
				role,
				reason: `当前工作树分支 (${branch}) 与绑定记录分支 (${owner.branch ?? "未知"}) 不一致，请切回原分支或刷新绑定。`,
			},
		};
	}

	const heartbeatAge = now() - owner.updated_at;
	if (heartbeatAge < 0 || heartbeatAge > HEARTBEAT_MAX_AGE_MS) {
		return {
			initialized: true,
			paths,
			branch,
			targetBranch: meta.target_branch,
			isMain,
			paused: meta.paused,
			permissions: {
				can_read: true,
				can_write: false,
				can_weaken: false,
				bound: false,
				role,
				reason:
					heartbeatAge < 0
						? "当前工作树 agy 会话心跳时间戳异常（晚于当前系统时间），拒绝写操作。"
						: "当前工作树 agy 会话心跳已超时（超过 20 秒未刷新），请确认 Tern ACP 标签页在线并等待心跳同步。",
			},
		};
	}

	// Verify live ACP process identity against the bound session_id.
	// On read-only ops we also run this when the pane matches so permissions.can_write is truthful.
	const liveAcp = verifyAgy(owner.omp_pid);
	if (!liveAcp || liveAcp.sid !== owner.session_id) {
		const reason = verifyForWrite
			? `无法核实本地 agy ACP 会话身份（PID ${owner.omp_pid} 与绑定会话 ${owner.session_id} 不一致或非 Tern ACP 模式），拒绝写操作。请确认运行在 Tern 原生 ACP 标签页（tern acp --typed=agy）且会话已就绪。`
			: `检测到绑定记录 (${owner.session_id})，但当前未能核实在线 agy ACP 会话身份（可能为非 ACP 终端或会话尚未就绪），仅允许只读查询。`;
		return {
			initialized: true,
			paths,
			branch,
			targetBranch: meta.target_branch,
			isMain,
			paused: meta.paused,
			permissions: {
				can_read: true,
				can_write: false,
				can_weaken: false,
				bound: false,
				role,
				reason,
			},
		};
	}

	return {
		initialized: true,
		paths,
		branch,
		targetBranch: meta.target_branch,
		isMain,
		paused: meta.paused,
		sid: owner.session_id,
		pid: owner.omp_pid,
		pane: owner.tern_pane,
		permissions: {
			can_read: true,
			can_write: true,
			can_weaken: false,
			bound: true,
			role,
			session_id: owner.session_id,
			pid: owner.omp_pid,
			pane: owner.tern_pane,
			reason: isMain
				? "主分支在线绑定 agy 会话：允许受控写入（削弱保护与人工裁决须在 Tern 界面确认）。"
				: "开发分支在线绑定 agy 会话：允许提单（submit）与只读查询。",
		},
	};
}

function assertBoundWrite(access: BindingEval): { sid: string; pid: number; pane: number; cwd: string } {
	if (!access.initialized) {
		throw new Error(access.permissions.reason);
	}
	if (!access.permissions.bound || !access.sid || !access.pid || !access.pane) {
		throw new Error(access.permissions.reason);
	}
	return { sid: access.sid, pid: access.pid, pane: access.pane, cwd: access.paths.toplevel };
}

function parseStringArray(value: unknown, label: string): string[] | undefined {
	if (value === undefined || value === null) return undefined;
	if (Array.isArray(value)) {
		if (!value.every(x => typeof x === "string")) {
			throw new Error(`${label} 必须为字符串数组。`);
		}
		return value;
	}
	if (typeof value === "string") {
		const trimmed = value.trim();
		if (!trimmed) return undefined;
		if (trimmed.startsWith("[")) {
			const parsed = JSON.parse(trimmed);
			if (!Array.isArray(parsed) || !parsed.every(x => typeof x === "string")) {
				throw new Error(`${label} 必须为字符串 JSON 数组。`);
			}
			return parsed;
		}
		return trimmed
			.split(",")
			.map(s => s.trim())
			.filter(Boolean);
	}
	throw new Error(`${label} 必须为字符串数组。`);
}

function validateConfigUpdateArgs(raw: Record<string, unknown>): void {
	if ("judge_model" in raw) {
		throw new Error("agy 通道严禁修改 judge_model，请由人工在 Tern 自动化设置界面（Ctrl+Alt+Shift+Q → t）或 OMP /merge-judge 授权。");
	}
	if ("confirm_weakening" in raw || "confirmWeakening" in raw) {
		throw new Error("agy 通道严禁传入 confirm_weakening 绕过人工确认，削弱保护操作必须由人工在 Tern 界面确认。");
	}
	for (const key of Object.keys(raw)) {
		if (!CONFIG_UPDATE_ALLOWED_FIELDS.has(key)) {
			throw new Error(`config-update 包含未知或禁止的参数: ${key}`);
		}
	}
}

function defaultRunPreReview(input: AgyPreReviewInput): unknown {
	const out = spawnSync(
		process.execPath,
		["--no-env-file", "--no-install", path.join(import.meta.dir, "team-pre-review.ts")],
		{
			windowsHide: true,
			encoding: "utf8",
			cwd: import.meta.dir,
			timeout: input.timeout_ms ?? 135_000,
			input: JSON.stringify(input),
		},
	);
	if (!out.stdout) {
		return { ok: false, status: "UNAVAILABLE", error: "预审进程未返回结果，请检查模型或超时设置。" };
	}
	try {
		return JSON.parse(out.stdout);
	} catch {
		return { ok: false, status: "UNAVAILABLE", error: "预审输出格式异常，未伪造通过。" };
	}
}

function tableExistsReadOnly(db: Database, name: string): boolean {
	return Boolean(db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name));
}

function readWork(paths: RepoPaths, branch: string, initialized: boolean, permissions: AgyPermissionsInfo) {
	if (!initialized) {
		return {
			ok: true,
			initialized: false,
			branch,
			task: null,
			request: null,
			chain_budget: null,
			open_findings: [],
			latest_pre_review: null,
			collab_requests: [],
			resource_leases: [],
			permissions,
		};
	}
	const db = new Database(paths.dbPath, { readonly: true });
	try {
		const meta = getMeta(db);
		const task = db
			.query(
				"SELECT id,title,body,status,assigned_worktree FROM todo_tasks WHERE assigned_branch=? AND status IN ('ASSIGNED','IN_PROGRESS','IN_REVIEW','BLOCKED')",
			)
			.get(branch) as { id: number; title: string; body: string; status: string; assigned_worktree: string } | null;
		const request = db
			.query(
				"SELECT * FROM merge_requests WHERE source_branch=? AND status IN ('CHANGES_REQUESTED','BLOCKED_HUMAN','QUEUED','REVIEWING','APPROVED','VERIFYING') ORDER BY id DESC LIMIT 1",
			)
			.get(branch) as any;
		let chainBudget: unknown = null;
		let openFindings: unknown[] = [];
		if (tableExistsReadOnly(db, "task_chains")) {
			const chainId = request?.chain_id || (task ? `todo:${task.id}` : "");
			const chain = chainId
				? (db.query("SELECT * FROM task_chains WHERE chain_id = ?").get(chainId) as any)
				: null;
			if (chain) {
				chainBudget = buildBudgetSnapshot(
					chain,
					meta,
					Number(request?.round ?? 1),
					Number(request?.max_rounds ?? meta.max_rounds),
				);
				openFindings = safeJsonParse<unknown[]>(chain.open_findings_json, []);
			}
		}
		let latestPreReview: unknown = null;
		if (tableExistsReadOnly(db, "pre_reviews")) {
			const pr = db
				.query("SELECT * FROM pre_reviews WHERE source_branch=? ORDER BY id DESC LIMIT 1")
				.get(branch) as any;
			if (pr) {
				latestPreReview = {
					...pr,
					write_scope: safeJsonParse<string[]>(pr.write_scope_json, []),
					findings: safeJsonParse<unknown[]>(pr.findings_json, []),
				};
			}
		}
		let collabRequests: unknown[] = [];
		if (tableExistsReadOnly(db, "collab_requests")) {
			collabRequests = (
				db
					.query("SELECT * FROM collab_requests WHERE branch=? AND status IN ('OPEN','REPLIED') ORDER BY id DESC LIMIT 20")
					.all(branch) as any[]
			).map(({ payload_json, requires_human, ...r }) => ({
				...r,
				payload: safeJsonParse(payload_json, {}),
				requires_human: Boolean(requires_human),
			}));
		}
		let resourceLeases: unknown[] = [];
		if (tableExistsReadOnly(db, "resource_leases")) {
			resourceLeases = db
				.query("SELECT * FROM resource_leases WHERE branch=? AND status IN ('QUEUED','GRANTED','VERIFY_NEEDED') ORDER BY id DESC LIMIT 10")
				.all(branch) as any[];
		}
		const activeRework =
			request && request.status === "CHANGES_REQUESTED"
				? {
						id: request.id,
						head_sha: request.head_sha,
						source_worktree: request.source_worktree,
						review_feedback: request.review_feedback,
						verify_log: request.verify_log,
					}
				: null;
		return {
			ok: true,
			initialized: true,
			branch,
			task: task ?? null,
			request: activeRework,
			active_request: request
				? {
						id: request.id,
						status: request.status,
						head_sha: request.head_sha,
						blocked_reason: request.blocked_reason ?? "",
						rework_category: request.rework_category ?? "",
						review_feedback: request.review_feedback ?? "",
					}
				: null,
			chain_budget: chainBudget,
			open_findings: openFindings,
			latest_pre_review: latestPreReview,
			collab_requests: collabRequests,
			resource_leases: resourceLeases,
			permissions,
		};
	} finally {
		db.close();
	}
}

export function executeAgyAction(req: AgyActionRequest, deps: AgyCoreDeps = {}): any {
	const op = String(req.op ?? "").trim();
	if (!op) {
		throw new Error("缺少操作名 op。");
	}
	if (FORBIDDEN_HUMAN_OPS.has(op)) {
		throw new Error(
			`操作 "${op}" 属于人工独占治理操作，agy 通道严禁代理执行。请由人工在 Tern 合入队列面板（Ctrl+Alt+Shift+Q）亲自操作。`,
		);
	}

	const args = req.args && typeof req.args === "object" && !Array.isArray(req.args) ? req.args : {};
	const targetCwd = typeof req.cwd === "string" && req.cwd.trim() ? req.cwd.trim() : process.cwd();
	const channel: AgyChannel = req.channel ?? "cli";

	// Early hard-reject forbidden config-update keys even before binding checks so safety guarantees fail fast.
	if (op === "config-update") {
		validateConfigUpdateArgs(args);
	}

	// =========================================================================
	// Read-only operations: decoupled from TERN_PANE / ACP binding & init state
	// =========================================================================
	if (op === "status") {
		const access = evaluateAgyAccess(targetCwd, channel, deps, false);
		const requestId =
			args.request_id !== undefined && args.request_id !== null && args.request_id !== 0
				? parsePositiveInt(args.request_id, "合入单号")
				: undefined;
		const includeStats = Boolean(args.include_stats);
		const summary = getQueueSummary(access.paths.toplevel, true, { requestId, includeStats });
		return {
			ok: true,
			...summary,
			repo: {
				toplevel: access.paths.toplevel,
				current_branch: access.branch,
				is_main_branch: access.isMain,
			},
			permissions: access.permissions,
		};
	}

	if (op === "config-get") {
		const access = evaluateAgyAccess(targetCwd, channel, deps, false);
		const includeExport = Boolean(args.include_export ?? args.export);
		const testPaths = parseStringArray(args.test_paths, "test_paths");
		const info = getConfigInspection(access.paths.toplevel, {
			sessionId: access.permissions.bound ? access.sid : undefined,
			pid: access.permissions.bound ? access.pid : undefined,
			agentKind: "main",
			testPaths,
			includeExport,
		});
		return {
			...info,
			permissions: {
				can_read: true,
				can_write: access.permissions.bound && access.isMain,
				can_weaken: false,
				reason: access.permissions.bound
					? access.isMain
						? access.permissions.reason
						: `当前位于开发分支 ${access.branch}，仅主集成分支 ${access.targetBranch} 可修改配置。`
					: access.permissions.reason,
				...(access.permissions.fallback_command ? { fallback_command: access.permissions.fallback_command } : {}),
			},
		};
	}

	if (op === "board") {
		const access = evaluateAgyAccess(targetCwd, channel, deps, false);
		if (!access.initialized) {
			return {
				ok: true,
				initialized: false,
				exists: false,
				todo_file: DEFAULT_TODO_FILE,
				auto_dispatch: false,
				cooldown_sec: DEFAULT_TODO_COOLDOWN_SEC,
				tracked_warning: "",
				tasks: [],
				untracked_cards: [],
				manual_cards: [],
				peers: [],
				eligible_worktrees: [],
				counts: {
					pending: 0,
					in_progress: 0,
					in_review: 0,
					blocked: 0,
					done: 0,
					rejected: 0,
					cancelled: 0,
					untracked: 0,
					total: 0,
				},
				progress: {
					pending: 0,
					in_progress: 0,
					in_review: 0,
					blocked: 0,
					done: 0,
				},
				permissions: access.permissions,
			};
		}
		const board = todoStatus(access.paths.toplevel);
		return {
			...board,
			permissions: access.permissions,
		};
	}

	if (op === "work") {
		const access = evaluateAgyAccess(targetCwd, channel, deps, false);
		return readWork(access.paths, access.branch, access.initialized, access.permissions);
	}

	if (op === "pre-review" && (args.action === undefined || args.action === "" || args.action === "status")) {
		const access = evaluateAgyAccess(targetCwd, channel, deps, false);
		const sha = typeof args.candidate_sha === "string" && args.candidate_sha.trim() ? args.candidate_sha.trim() : undefined;
		const res = getPreReviewStatus(access.paths.toplevel, sha);
		return { ...res, permissions: access.permissions };
	}

	if (op === "collab" && (args.action === undefined || args.action === "" || args.action === "list")) {
		const access = evaluateAgyAccess(targetCwd, channel, deps, false);
		const res = listCollabRequests(access.paths.toplevel);
		return { ...res, permissions: access.permissions };
	}

	if (op === "resource" && (args.action === undefined || args.action === "" || args.action === "status")) {
		const access = evaluateAgyAccess(targetCwd, channel, deps, false);
		const res = getResourceStatus(access.paths.toplevel);
		return { ...res, permissions: access.permissions };
	}

	if (op === "init") {
		for (const key of Object.keys(args)) {
			if (!["verify_cmd", "target_branch", "bind_current"].includes(key)) throw new Error(`init 包含未知参数: ${key}。`);
		}
		for (const key of ["verify_cmd", "target_branch"]) {
			const value = args[key];
			if (value !== undefined && (typeof value !== "string" || !value.trim() || value.includes("\0"))) {
				throw new Error(`${key} 必须为非空字符串。`);
			}
		}
		if (args.bind_current !== undefined && typeof args.bind_current !== "boolean") throw new Error("bind_current 必须为布尔值。");
		if (args.bind_current && channel !== "mcp") throw new Error("首次绑定当前 AGY 会话仅支持原生 MCP 工具 merge_init。");
		const pane = parsePaneEnv((deps.env ?? process.env).TERN_PANE);
		if (!pane) throw new Error("未检测到 TERN_PANE，请在 Tern 主分支 AGY 会话或队列面板初始化。");
		const live = channel === "mcp" ? currentAgyPane(pane, deps) : undefined;
		const cwd = req.cwd?.trim() || live?.cwd || targetCwd;
		const access = evaluateAgyAccess(cwd, channel, deps, true);
		if (live && cwd !== live.cwd) {
			const current = resolveRepoPaths(live.cwd);
			if (!current || current.toplevel !== access.paths.toplevel || current.commonDir !== access.paths.commonDir) {
				throw new Error("仅可初始化当前 Tern AGY 窗格所在的工作树，请在目标仓库内启动会话。");
			}
		}
		if (access.branch === "(detached)") throw new Error("游离 HEAD 状态禁止初始化合入队列。");
		const verifyCmd = typeof args.verify_cmd === "string" ? args.verify_cmd.trim() : undefined;
		const targetBranch = typeof args.target_branch === "string" ? args.target_branch.trim() : undefined;
		if (access.initialized) {
			if (!access.isMain) throw new Error(`仅主集成分支 ${access.targetBranch} 可执行初始化检查。`);
			const meta = getQueueSummary(access.paths.toplevel, true).meta;
			if ((verifyCmd && verifyCmd !== meta?.verify_cmd) || (targetBranch && targetBranch !== meta?.target_branch)) {
				throw new Error("合入队列已初始化，未覆盖现有配置。请使用 merge_config_update（削弱保护须人工确认）。");
			}
			if (args.bind_current && !access.permissions.bound) {
				throw new Error(`合入队列已初始化，禁止通过 merge_init 补绑或抢占。${access.permissions.reason}`);
			}
			return { ok: true, already_initialized: true, bound: access.permissions.bound, meta };
		}
		const session = args.bind_current ? live?.session : undefined;
		const { meta } = initQueue(access.paths.toplevel, verifyCmd, targetBranch, { session });
		return { ok: true, initialized_now: true, bound: !!session, meta };
	}

	// =========================================================================
	// All other mutating operations: strict Fail-Closed Tern ACP agy auth
	// =========================================================================
	const access = evaluateAgyAccess(targetCwd, channel, deps, true);
	const { sid, pid, cwd } = assertBoundWrite(access);

	// Dev branch mutating surface
	if (!access.isMain) {
		if (op === "config-update") {
			throw new Error("开发分支仅支持只读查询 config-get，禁止修改仓库配置。");
		}
		if (op === "submit") {
			for (const key of Object.keys(args)) {
				if (key !== "summary" && key !== "test_notes") {
					throw new Error(`submit 包含未知参数: ${key}（仅接受 summary 和可选的 test_notes）。`);
				}
			}
			const summary = typeof args.summary === "string" ? args.summary.trim() : "";
			if (!summary) {
				throw new Error("submit 需要提供非空变更摘要 summary。");
			}
			const testNotes = typeof args.test_notes === "string" ? args.test_notes : "";
			return submitMergeRequest(cwd, summary, testNotes);
		}
		if (op === "pre-review") {
			if (args.action !== "run") {
				throw new Error("pre-review 仅支持 action=status 或 action=run。");
			}
			const writeScope = parseStringArray(args.write_scope, "write_scope");
			const runner = deps.runPreReview ?? defaultRunPreReview;
			let timeoutMs = 135_000;
			const db = new Database(access.paths.dbPath, { readonly: true });
			try {
				const meta = getMeta(db);
				timeoutMs = Math.min(145_000, Math.max(120_000, (meta.pre_review_timeout_sec + 30) * 1000));
			} finally {
				db.close();
			}
			return runner({
				cwd,
				session_id: sid,
				pid,
				summary: typeof args.summary === "string" ? args.summary : undefined,
				test_notes: typeof args.test_notes === "string" ? args.test_notes : undefined,
				contract: typeof args.contract === "string" ? args.contract : undefined,
				write_scope: writeScope,
				timeout_ms: timeoutMs,
			});
		}
		if (op === "collab") {
			if (args.action !== "submit") {
				throw new Error(`开发分支 collab 仅支持 list 或 submit，禁止执行 "${String(args.action)}"。`);
			}
			const reqType = String(args.req_type ?? "").trim() as CollabReqType;
			if (!(COLLAB_REQ_TYPES as readonly string[]).includes(reqType) || reqType === "recovery_proposal") {
				throw new Error(`开发分支不支持的协作请求类型: ${reqType}`);
			}
			const payload =
				args.payload && typeof args.payload === "object" && !Array.isArray(args.payload)
					? (args.payload as Record<string, unknown>)
					: undefined;
			return submitCollabRequest(cwd, {
				reqType,
				title: typeof args.title === "string" ? args.title : undefined,
				message: typeof args.message === "string" ? args.message : undefined,
				payload,
				sessionId: sid,
				agentPid: pid,
				requiresHuman: reqType === "human_intervention",
			});
		}
		if (op === "resource") {
			const action = String(args.action ?? "");
			if (action === "request") {
				const kind = args.kind === "regression" ? "regression" : args.kind === "build" || args.kind === undefined ? "build" : null;
				if (!kind) throw new Error("resource request 的 kind 仅支持 build 或 regression。");
				return requestResourceLease(cwd, kind, typeof args.note === "string" ? args.note : "", pid, sid);
			}
			if (action === "release") {
				const leaseId =
					args.lease_id !== undefined && args.lease_id !== null && args.lease_id !== 0
						? parsePositiveInt(args.lease_id, "资源租约编号")
						: 0;
				const kind = args.kind === "regression" ? "regression" : args.kind === "build" ? "build" : undefined;
				if (leaseId <= 0 && !kind) {
					throw new Error("resource release 需要提供 lease_id 或 kind（build/regression）。");
				}
				return manageResourceLease(cwd, leaseId, "release", kind);
			}
			throw new Error(`开发分支 resource 仅支持 status / request / release，禁止执行 "${action}"。`);
		}
		throw new Error(
			`当前处于开发分支 ${access.branch}，仅支持只读查询（status / board / config-get / work / pre-review:status / collab:list / resource:status）及 submit / pre-review:run / collab:submit / resource:request|release；主分支操作 "${op}" 仅允许在 ${access.targetBranch} 执行。`,
		);
	}

	// Main branch mutating surface
	if (op === "config-update") {
		const dryRun = args.dry_run === true;
		const reason = typeof args.reason === "string" ? args.reason : undefined;
		if (args.import_payload !== undefined) {
			const mode: ConfigImportMode = args.import_mode === "overwrite" ? "overwrite" : "merge";
			const acceptVerifyCmd = args.accept_verify_cmd === true;
			const conflictResolution = args.conflict_resolution === "incoming" ? "incoming" : "keep";
			if (dryRun) {
				return planConfigImport(cwd, args.import_payload, mode, acceptVerifyCmd, conflictResolution);
			}
			return applyConfigImport(cwd, args.import_payload, {
				mode,
				acceptVerifyCmd,
				conflictResolution,
				confirmWeakening: false,
				expectedConfigVersion:
					typeof args.expected_config_version === "number" ? args.expected_config_version : undefined,
				actor: "agy:main",
				actorType: "main_agent",
				source: "agy-cli",
				reason,
				userAuthorized: false,
				sessionId: sid,
				pid,
				agentKind: "main",
				allowWeakening: false,
			});
		}
		const patch: QueueConfigPatch = {};
		for (const key of CONFIG_PATCH_KEYS) {
			if (args[key] !== undefined) {
				(patch as any)[key] = args[key];
			}
		}
		return planAndUpdateConfig(cwd, patch, {
			sessionId: sid,
			pid,
			agentKind: "main",
			channel: "agy-cli",
			actor: "agy:main",
			actorType: "main_agent",
			reason,
			userAuthorized: false,
			dryRun,
			confirmWeakening: false,
			allowJudgeModel: false,
			allowWeakening: false,
		});
	}

	if (op === "pause") {
		const reason = typeof args.reason === "string" ? args.reason.trim() : "";
		const meta = setPausedState(cwd, true, reason);
		return { ok: true, paused: meta.paused, pause_reason: meta.pause_reason, meta };
	}

	if (op === "sync") {
		const initBoard = args.init_board !== false;
		return todoSync(cwd, initBoard);
	}

	if (op === "unbind") {
		const taskId = parsePositiveInt(args.task_id ?? args.id, "任务编号");
		const requeueBoard = Boolean(args.requeue_board);
		const note = typeof args.note === "string" ? args.note : "";
		return todoUnbind(cwd, taskId, requeueBoard, note);
	}

	if (op === "finish") {
		const reqId = parsePositiveInt(args.request_id ?? args.id, "合入单号");
		let passed: boolean;
		if (typeof args.passed === "boolean") {
			passed = args.passed;
		} else if (args.passed === "1" || args.passed === 1) {
			passed = true;
		} else if (args.passed === "0" || args.passed === 0) {
			passed = false;
		} else {
			throw new Error("finish 需要明确指定 passed（true/false 或 1/0）。");
		}
		const log = typeof args.log === "string" ? args.log : "";
		if (!log.trim()) {
			throw new Error("finish 需要提供验证结果日志 log。");
		}
		const db = openDb(access.paths.dbPath, false);
		try {
			const owned = db
				.query("SELECT 1 FROM merge_requests WHERE id=? AND claimed_by_pid=? AND status='VERIFYING'")
				.get(reqId, pid);
			if (!owned) throw new Error("门禁验证归属已变化。");
		} finally {
			db.close();
		}
		return finalizeVerification(cwd, reqId, passed, log);
	}

	if (op === "claim") {
		const force = Boolean(args.force);
		if (access.paused && !force) {
			throw new Error("队列已暂停。如需强制单次认领，请由用户明确指定 force=true。");
		}
		return claimNextRequest(cwd, force, pid);
	}

	if (op === "verdict") {
		const reqId = parsePositiveInt(args.request_id ?? args.id, "合入单号");
		const verdict = args.verdict;
		if (verdict !== "approved" && verdict !== "changes_requested" && verdict !== "blocked_human") {
			throw new Error("verdict 仅支持 approved、changes_requested 或 blocked_human。");
		}
		const feedback = typeof args.feedback === "string" ? args.feedback : "";
		if (!feedback.trim()) {
			throw new Error("verdict 需要提供非空审校意见 feedback。");
		}
		const findings = Array.isArray(args.findings) ? (args.findings as ReviewFinding[]) : undefined;
		const reworkCatRaw = typeof args.rework_category === "string" ? args.rework_category.trim() : "";
		const reworkCategory = reworkCatRaw
			? (REWORK_CATEGORIES as readonly string[]).includes(reworkCatRaw)
				? (reworkCatRaw as ReworkCategory)
				: (() => {
						throw new Error(`不支持的返工分类 rework_category: ${reworkCatRaw}`);
					})()
			: undefined;
		const runner = deps.runVerdict ?? defaultRunVerdict;
		return runner({
			cwd,
			session_id: sid,
			pid,
			request_id: reqId,
			verdict,
			feedback,
			...(findings ? { findings } : {}),
			...(reworkCategory ? { rework_category: reworkCategory } : {}),
		});
	}

	if (op === "collab") {
		const action = String(args.action ?? "");
		if (action === "standby" || action === "resume_standby") {
			const collabId = args.collab_id !== undefined && args.collab_id !== null && args.collab_id !== 0
				? parsePositiveInt(args.collab_id, "协作请求编号")
				: (args.id !== undefined && args.id !== null && args.id !== 0 ? parsePositiveInt(args.id, "协作请求编号") : 0);
			const branch = typeof args.branch === "string" ? args.branch.trim() : "";
			const reason = typeof args.reason === "string" ? args.reason : typeof args.reply === "string" ? args.reply : typeof args.message === "string" ? args.message : "";
			return manageCollabRequest(cwd, collabId, action, reason, { branch });
		}
		if (action === "reply" || action === "resolve" || action === "close" || action === "escalate_human") {
			const collabId = parsePositiveInt(args.collab_id ?? args.id, "协作请求编号");
			const reply = typeof args.reply === "string" ? args.reply : typeof args.message === "string" ? args.message : "";
			return manageCollabRequest(cwd, collabId, action, reply, { standby: Boolean(args.standby) });
		}
		if (action === "defer_dispatch") {
			const reason = typeof args.reason === "string" ? args.reason : typeof args.message === "string" ? args.message : "";
			return deferTodoDispatch(cwd, reason);
		}
		if (action === "propose_recovery") {
			const reqId = parsePositiveInt(args.request_id ?? args.id, "合入单号");
			const extraRounds =
				args.extra_rounds !== undefined && args.extra_rounds !== null
					? Math.max(1, Math.min(5, parsePositiveInt(args.extra_rounds, "追加轮次")))
					: 1;
			const reason = typeof args.reason === "string" ? args.reason.trim() : typeof args.message === "string" ? args.message.trim() : "";
			const db = openDb(access.paths.dbPath, false);
			let targetBranch = "";
			try {
				const row = db.query("SELECT * FROM merge_requests WHERE id=?").get(reqId) as any;
				if (!row) throw new Error(`未找到单据 #${reqId}`);
				if (row.status !== "BLOCKED_HUMAN") {
					throw new Error(`单据 #${reqId} 当前状态为 ${row.status}，仅 BLOCKED_HUMAN 可发起恢复提案。`);
				}
				const chain = row.chain_id && tableExistsReadOnly(db, "task_chains")
					? (db.query("SELECT safety_blocked_shas_json FROM task_chains WHERE chain_id=?").get(row.chain_id) as any)
					: null;
				const safetyShas = new Set(safeJsonParse<string[]>(chain?.safety_blocked_shas_json, []));
				const blockedReason = String(row.blocked_reason ?? "");
				if (blockedReason === "SAFETY_RISK" || blockedReason === "USER_DECISION" || safetyShas.has(String(row.head_sha))) {
					throw new Error(`单据 #${reqId} 属于安全风险/人工决策阻断（${blockedReason || "SAFETY_RISK"}），严禁通过普通追加额度恢复提案绕过；请由人工在 Tern 面板使用「人工授权退回修复」。`);
				}
				targetBranch = String(row.source_branch);
			} finally {
				db.close();
			}
			const created = submitCollabRequest(cwd, {
				reqType: "recovery_proposal",
				title: `单据 #${reqId} 申请追加 +${extraRounds} 轮返工额度`,
				message: reason || `建议对 ${targetBranch} 的单据 #${reqId} 追加 +${extraRounds} 轮额度并退回原分支修复（须人工在 Tern 确认）。`,
				payload: { request_id: reqId, target_branch: targetBranch, extra_rounds: extraRounds, proposed_action: "extend_rework" },
				sessionId: sid,
				agentPid: pid,
				requiresHuman: true,
			});
			const dbLink = openDb(access.paths.dbPath, false);
			try {
				dbLink.query("UPDATE collab_requests SET request_id=? WHERE id=?").run(reqId, created.request.id);
			} finally {
				dbLink.close();
			}
			return {
				ok: true,
				applied: false,
				requires_human_confirmation: true,
				proposal: { ...created.request, request_id: reqId },
				message: `已登记待人工确认的恢复提案 #${created.request.id}，未自动解除 #${reqId} 的人工锁；请由人工在 Tern 面板确认或执行 /merge-recover extend ${reqId}。`,
			};
		}
		throw new Error(`主分支 collab 不支持 action="${action}"（可用：list / reply / resolve / close / escalate_human / defer_dispatch / propose_recovery）。`);
	}

	if (op === "resource") {
		const action = String(args.action ?? "");
		if (action === "grant" || action === "release" || action === "cancel" || action === "force_release") {
			const leaseId =
				args.lease_id !== undefined && args.lease_id !== null && args.lease_id !== 0
					? parsePositiveInt(args.lease_id, "资源租约编号")
					: 0;
			const kind = args.kind === "regression" ? "regression" : args.kind === "build" ? "build" : undefined;
			if (leaseId <= 0 && !(action === "release" && kind)) {
				throw new Error(`resource ${action} 需要提供 lease_id。`);
			}
			return manageResourceLease(cwd, leaseId, action, kind);
		}
		throw new Error(`主分支 resource 不支持 action="${action}"（可用：status / grant / release / cancel / force_release）。`);
	}

	if (op === "merge") {
		const reqId = parsePositiveInt(args.request_id ?? args.id, "合入单号");
		return executeLocalMerge(cwd, reqId, pid, Boolean(args.force));
	}

	if (access.paused) {
		throw new Error("队列已暂停。");
	}

	if (op === "add") {
		if (Array.isArray(args.items) && args.items.length > 0) {
			const results: Array<{ task: any; dev_omp_pid: number | null; devOmpPid: number | null; assigned: boolean }> = [];
			const errors: Array<{ index: number; title: string; error: string }> = [];
			for (let i = 0; i < args.items.length; i++) {
				const rawItem = args.items[i];
				const item = rawItem && typeof rawItem === "object" ? (rawItem as Record<string, unknown>) : {};
				const title = typeof item.title === "string" ? item.title.trim() : "";
				const body = typeof item.body === "string" ? item.body : "";
				const branch = typeof item.branch === "string" ? item.branch.trim() : "";
				const assign = item.assign !== undefined ? Boolean(item.assign) : branch.length > 0;
				if (!title) {
					errors.push({ index: i, title: "", error: "任务标题不能为空。" });
					continue;
				}
				try {
					const added = todoAdd(cwd, title, body, branch, assign);
					results.push({
						task: added.task,
						dev_omp_pid: added.dev_omp_pid,
						devOmpPid: added.dev_omp_pid,
						assigned: assign,
					});
				} catch (err) {
					errors.push({ index: i, title, error: err instanceof Error ? err.message : String(err) });
				}
			}
			return { ok: errors.length === 0, results, errors };
		}
		const title = typeof args.title === "string" ? args.title.trim() : "";
		if (!title) {
			throw new Error("add 需要提供非空任务标题 title（或非空 items 数组）。");
		}
		const body = typeof args.body === "string" ? args.body : "";
		const branch = typeof args.branch === "string" ? args.branch.trim() : "";
		const assign = args.assign !== undefined ? Boolean(args.assign) : branch.length > 0;
		return todoAdd(cwd, title, body, branch, assign);
	}

	if (op === "assign") {
		const branch = typeof args.branch === "string" ? args.branch.trim() : "";
		if (!branch) throw new Error("assign 需要指定目标开发分支 branch。");
		const taskId =
			args.task_id !== undefined && args.task_id !== null && args.task_id !== 0
				? parsePositiveInt(args.task_id, "任务编号")
				: args.id !== undefined && args.id !== null && args.id !== 0
					? parsePositiveInt(args.id, "任务编号")
					: undefined;
		const cardLine =
			args.card_line !== undefined && args.card_line !== null && args.card_line !== 0
				? parsePositiveInt(args.card_line, "手填卡行号")
				: undefined;
		const cardFingerprint = typeof args.card_fingerprint === "string" ? args.card_fingerprint.trim() : undefined;
		const note = typeof args.note === "string" ? args.note : undefined;
		if (taskId === undefined && (cardLine === undefined || !cardFingerprint)) {
			throw new Error("assign 需要提供 task_id，或同时提供手填卡的 card_line 与 card_fingerprint。");
		}
		return todoAssign(cwd, {
			branch,
			id: taskId,
			cardLine,
			cardFingerprint,
			note,
		});
	}

	if (op === "card") {
		const branch = typeof args.branch === "string" ? args.branch.trim() : "";
		const cardLine = parsePositiveInt(args.card_line ?? args.line, "手填卡行号");
		const cardFingerprint = typeof args.card_fingerprint === "string" ? args.card_fingerprint.trim() : "";
		const note = typeof args.note === "string" ? args.note : undefined;
		if (!branch || !cardFingerprint) {
			throw new Error("card 需要提供 branch、card_line 与 card_fingerprint。");
		}
		return todoAssign(cwd, { branch, cardLine, cardFingerprint, note });
	}

	if (op === "budget") {
		const count = args.count !== undefined && args.count !== null ? parseBudgetCount(args.count) : undefined;
		const budget = memberBudget(cwd, sid, pid, count);
		if (count !== undefined) clearMainWakeBackoff(cwd);
		return { ok: true, budget };
	}

	if (op === "member") {
		for (const key of Object.keys(args)) {
			if (!["branch", "agent", "create", "task", "count"].includes(key)) {
				throw new Error(`member 包含未知参数: ${key}。`);
			}
		}
		const branch = typeof args.branch === "string" ? args.branch.trim() : "";
		if (branch === "auto") {
			const count = args.count !== undefined && args.count !== null ? parseBudgetCount(args.count) : undefined;
			const budget = memberBudget(cwd, sid, pid, count);
			if (count !== undefined) clearMainWakeBackoff(cwd);
			return { ok: true, budget };
		}
		const agentRaw = args.agent;
		if (agentRaw !== undefined && agentRaw !== "" && agentRaw !== "omp" && agentRaw !== "agy") {
			throw new Error("member 的 agent 仅支持 omp 或 agy。");
		}
		const agent = agentRaw === "omp" || agentRaw === "agy" ? agentRaw : undefined;
		const create = Boolean(args.create);
		const task = typeof args.task === "string" && args.task.length > 0 ? args.task : undefined;
		if (!branch) {
			throw new Error("member 需要指定目标开发分支 branch。");
		}
		return launchMember(cwd, sid, { branch, agent, create, task }, pid);
	}

	if (op === "rework") {
		const branch = typeof (args.source_branch ?? args.branch) === "string" ? String(args.source_branch ?? args.branch).trim() : "";
		const feedback = typeof args.feedback === "string" ? args.feedback.trim() : "";
		if (!branch || !feedback) {
			throw new Error("rework 需要提供 source_branch 与非空 feedback。");
		}
		return issueReworkOrder(cwd, branch, feedback);
	}

	throw new Error(
		`不支持的 agy 操作 "${op}"。可用操作：只读（status / board / config-get / work / pre-review:status / collab:list / resource:status），开发分支（submit / pre-review:run / collab:submit / resource:request|release），主分支（init / pause / add / assign / card / sync / unbind / member / budget / claim / verdict / merge / finish / rework / collab / resource / config-update）。`,
	);
}
