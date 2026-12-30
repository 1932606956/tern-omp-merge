import { Database } from "bun:sqlite";
import { createHash, randomUUID } from "node:crypto";

export const REWORK_CATEGORIES = [
	"UNRESOLVED",
	"REGRESSION",
	"REVIEW_MISSED",
	"BASE_CHANGED",
	"EVIDENCE_MISSING",
	"SAFETY_BLOCK",
	"DECISION_REQUIRED",
	"INFRASTRUCTURE_ERROR",
] as const;

export type ReworkCategory = (typeof REWORK_CATEGORIES)[number];

export const BLOCKED_REASONS = [
	"ROUND_LIMIT",
	"PRE_REVIEW_LIMIT",
	"EVIDENCE_LIMIT",
	"NO_PROGRESS",
	"SAFETY_RISK",
	"USER_DECISION",
	"MERGE_CONFLICT",
	"VERIFY_FAILED",
	"INFRASTRUCTURE_FAILURE",
	"PERMISSION_REQUIRED",
] as const;

export type BlockedReason = (typeof BLOCKED_REASONS)[number];

export const COLLAB_REQ_TYPES = [
	"plan_confirm",
	"interface_coord",
	"resource_build",
	"resource_regression",
	"resource_release",
	"build_test_failed",
	"blocked",
	"decision_needed",
	"execution_error",
	"human_intervention",
	"recovery_proposal",
] as const;

export type CollabReqType = (typeof COLLAB_REQ_TYPES)[number];
export type ResourceKind = "build" | "regression" | "main_verify";
export type RoundPolicy = "legacy" | "categorized";

export interface ReviewFinding {
	id: string;
	category: ReworkCategory;
	severity: "blocking" | "advisory";
	related_finding_ids: string[];
	description: string;
	evidence: string;
	acceptance: string;
	consecutive_unfixed?: number;
	resolved?: boolean;
}

export interface BudgetSnapshot {
	chain_id: string;
	round_policy: RoundPolicy;
	legacy_round: number;
	legacy_max_rounds: number;
	dev_reviews_used: number;
	dev_reworks_used: number;
	max_dev_reviews: number;
	remaining_dev_reviews: number;
	review_missed_used: number;
	max_review_missed: number;
	remaining_review_missed: number;
	base_changed_used: number;
	max_base_changed: number;
	remaining_base_changed: number;
	evidence_supplements_used: number;
	max_evidence_supplements: number;
	remaining_evidence_supplements: number;
	infra_retries_used: number;
	max_infra_retries: number;
	pre_reviews_used: number;
	max_pre_reviews: number;
	remaining_pre_reviews: number;
	total_formal_rounds: number;
	max_total_rounds: number;
	remaining_total_rounds: number;
	extra_dev_rounds_granted: number;
	extra_pre_rounds_granted: number;
	extra_evidence_granted: number;
}

export interface RecoveryActionDesc {
	action: "extend_rework" | "safety_return" | "supplement_evidence" | "requeue" | "approve" | "cancel_chain";
	label: string;
	allowed: boolean;
	requires_human: boolean;
	reason: string;
}

export interface V3ConfigFields {
	round_policy: RoundPolicy;
	max_dev_reviews: number;
	max_review_missed: number;
	max_base_changed: number;
	max_evidence_supplements: number;
	max_infra_retries: number;
	max_total_rounds: number;
	pre_review_enabled: boolean;
	pre_review_required: boolean;
	pre_review_max_rounds: number;
	pre_review_timeout_sec: number;
	pre_review_max_concurrency: number;
	watchdog_enabled: boolean;
	watchdog_interval_sec: number;
	watchdog_stall_sec: number;
	wake_coalesce_sec: number;
	resource_build_slots: number;
	resource_regression_exclusive: boolean;
	resource_lease_warn_sec: number;
}

export const V3_CONFIG_DEFAULTS: Readonly<V3ConfigFields> = Object.freeze({
	round_policy: "legacy",
	max_dev_reviews: 5,
	max_review_missed: 2,
	max_base_changed: 2,
	max_evidence_supplements: 2,
	max_infra_retries: 2,
	max_total_rounds: 8,
	pre_review_enabled: false,
	pre_review_required: false,
	pre_review_max_rounds: 3,
	pre_review_timeout_sec: 90,
	pre_review_max_concurrency: 2,
	watchdog_enabled: true,
	watchdog_interval_sec: 20,
	watchdog_stall_sec: 60,
	wake_coalesce_sec: 3,
	resource_build_slots: 2,
	resource_regression_exclusive: true,
	resource_lease_warn_sec: 900,
});

export const V3_PORTABLE_KEYS = Object.keys(V3_CONFIG_DEFAULTS) as Array<keyof V3ConfigFields>;

const INT_RANGES: Array<[keyof V3ConfigFields, number, number, number]> = [
	["max_dev_reviews", V3_CONFIG_DEFAULTS.max_dev_reviews, 1, 20],
	["max_review_missed", V3_CONFIG_DEFAULTS.max_review_missed, 0, 10],
	["max_base_changed", V3_CONFIG_DEFAULTS.max_base_changed, 0, 10],
	["max_evidence_supplements", V3_CONFIG_DEFAULTS.max_evidence_supplements, 0, 10],
	["max_infra_retries", V3_CONFIG_DEFAULTS.max_infra_retries, 0, 5],
	["max_total_rounds", V3_CONFIG_DEFAULTS.max_total_rounds, 1, 30],
	["pre_review_max_rounds", V3_CONFIG_DEFAULTS.pre_review_max_rounds, 1, 10],
	["pre_review_timeout_sec", V3_CONFIG_DEFAULTS.pre_review_timeout_sec, 10, 600],
	["pre_review_max_concurrency", V3_CONFIG_DEFAULTS.pre_review_max_concurrency, 1, 8],
	["watchdog_interval_sec", V3_CONFIG_DEFAULTS.watchdog_interval_sec, 5, 300],
	["watchdog_stall_sec", V3_CONFIG_DEFAULTS.watchdog_stall_sec, 15, 3600],
	["wake_coalesce_sec", V3_CONFIG_DEFAULTS.wake_coalesce_sec, 0, 30],
	["resource_build_slots", V3_CONFIG_DEFAULTS.resource_build_slots, 0, 16],
	["resource_lease_warn_sec", V3_CONFIG_DEFAULTS.resource_lease_warn_sec, 60, 14400],
];

const BOOL_KEYS: Array<keyof V3ConfigFields> = [
	"pre_review_enabled",
	"pre_review_required",
	"watchdog_enabled",
	"resource_regression_exclusive",
];

export const V3_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS task_chains (
    chain_id TEXT PRIMARY KEY,
    todo_task_id INTEGER,
    source_branch TEXT NOT NULL DEFAULT '',
    target_branch TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'ACTIVE',
    blocked_reason TEXT NOT NULL DEFAULT '',
    dev_reviews_used INTEGER NOT NULL DEFAULT 0,
    dev_reworks_used INTEGER NOT NULL DEFAULT 0,
    review_missed_used INTEGER NOT NULL DEFAULT 0,
    base_changed_used INTEGER NOT NULL DEFAULT 0,
    evidence_supplements_used INTEGER NOT NULL DEFAULT 0,
    infra_retries_used INTEGER NOT NULL DEFAULT 0,
    pre_reviews_used INTEGER NOT NULL DEFAULT 0,
    total_formal_rounds INTEGER NOT NULL DEFAULT 0,
    extra_dev_rounds_granted INTEGER NOT NULL DEFAULT 0,
    extra_pre_rounds_granted INTEGER NOT NULL DEFAULT 0,
    extra_evidence_granted INTEGER NOT NULL DEFAULT 0,
    open_findings_json TEXT NOT NULL DEFAULT '[]',
    resolved_findings_json TEXT NOT NULL DEFAULT '[]',
    last_reviewed_sha TEXT NOT NULL DEFAULT '',
    last_reviewed_base_sha TEXT NOT NULL DEFAULT '',
    last_reviewed_diff_hash TEXT NOT NULL DEFAULT '',
    evidence_hashes_json TEXT NOT NULL DEFAULT '[]',
    safety_blocked_shas_json TEXT NOT NULL DEFAULT '[]',
    latest_request_id INTEGER,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS pre_reviews (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    chain_id TEXT NOT NULL,
    todo_task_id INTEGER,
    source_branch TEXT NOT NULL,
    source_worktree TEXT NOT NULL,
    target_branch TEXT NOT NULL,
    base_sha TEXT NOT NULL,
    target_head_sha TEXT NOT NULL,
    candidate_sha TEXT NOT NULL,
    diff_hash TEXT NOT NULL,
    round INTEGER NOT NULL DEFAULT 1,
    status TEXT NOT NULL,
    reviewer_source TEXT NOT NULL DEFAULT '',
    summary TEXT NOT NULL DEFAULT '',
    self_test_notes TEXT NOT NULL DEFAULT '',
    write_scope_json TEXT NOT NULL DEFAULT '[]',
    contract_text TEXT NOT NULL DEFAULT '',
    findings_json TEXT NOT NULL DEFAULT '[]',
    feedback TEXT NOT NULL DEFAULT '',
    created_at INTEGER NOT NULL,
    finished_at INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_pr_branch_sha ON pre_reviews(source_branch, candidate_sha, status);
CREATE INDEX IF NOT EXISTS idx_pr_chain ON pre_reviews(chain_id, id);

CREATE TABLE IF NOT EXISTS collab_requests (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    chain_id TEXT NOT NULL DEFAULT '',
    todo_task_id INTEGER,
    request_id INTEGER,
    worktree_key TEXT NOT NULL,
    worktree_path TEXT NOT NULL,
    branch TEXT NOT NULL,
    session_id TEXT NOT NULL DEFAULT '',
    agent_pid INTEGER,
    req_type TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'OPEN',
    priority TEXT NOT NULL DEFAULT 'normal',
    requires_human INTEGER NOT NULL DEFAULT 0,
    title TEXT NOT NULL DEFAULT '',
    payload_json TEXT NOT NULL DEFAULT '{}',
    reply_text TEXT NOT NULL DEFAULT '',
    replied_by TEXT NOT NULL DEFAULT '',
    state_version INTEGER NOT NULL DEFAULT 1,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    resolved_at INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_cr_status ON collab_requests(status, updated_at);
CREATE INDEX IF NOT EXISTS idx_cr_branch ON collab_requests(branch, status);

CREATE TABLE IF NOT EXISTS resource_leases (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    resource_kind TEXT NOT NULL,
    holder_role TEXT NOT NULL,
    worktree_key TEXT NOT NULL,
    branch TEXT NOT NULL,
    todo_task_id INTEGER,
    request_id INTEGER,
    session_id TEXT NOT NULL DEFAULT '',
    holder_pid INTEGER,
    status TEXT NOT NULL,
    note TEXT NOT NULL DEFAULT '',
    requested_at INTEGER NOT NULL,
    granted_at INTEGER NOT NULL DEFAULT 0,
    released_at INTEGER NOT NULL DEFAULT 0,
    warned_at INTEGER NOT NULL DEFAULT 0,
    updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_rl_status ON resource_leases(status, requested_at);

CREATE TABLE IF NOT EXISTS wake_dedup (
    dedup_key TEXT PRIMARY KEY,
    category TEXT NOT NULL,
    target_role TEXT NOT NULL,
    target_branch TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL,
    delivery_token TEXT,
    claimed_by_session TEXT,
    claimed_by_pid INTEGER,
    attempts INTEGER NOT NULL DEFAULT 0,
    next_eligible_at INTEGER NOT NULL DEFAULT 0,
    suppress_reason TEXT NOT NULL DEFAULT '',
    summary TEXT NOT NULL DEFAULT '',
    payload_json TEXT NOT NULL DEFAULT '{}',
    created_at INTEGER NOT NULL,
    delivered_at INTEGER NOT NULL DEFAULT 0,
    handled_at INTEGER NOT NULL DEFAULT 0,
    updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_wd_status_role ON wake_dedup(target_role, status, next_eligible_at);

CREATE TABLE IF NOT EXISTS watchdog_state (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
);
`;

const REQUIRED_TABLES = [
	"task_chains",
	"pre_reviews",
	"collab_requests",
	"resource_leases",
	"wake_dedup",
	"watchdog_state",
];

const MR_NEW_COLS: Array<[string, string]> = [
	["chain_id", "TEXT NOT NULL DEFAULT ''"],
	["blocked_reason", "TEXT NOT NULL DEFAULT ''"],
	["rework_category", "TEXT NOT NULL DEFAULT ''"],
	["findings_json", "TEXT NOT NULL DEFAULT '[]'"],
	["budget_snapshot_json", "TEXT NOT NULL DEFAULT ''"],
	["pre_review_id", "INTEGER"],
	["claimed_at", "INTEGER NOT NULL DEFAULT 0"],
	["safety_locked_sha", "TEXT NOT NULL DEFAULT ''"],
];

const PEER_NEW_COLS: Array<[string, string]> = [
	["state_changed_at", "INTEGER NOT NULL DEFAULT 0"],
	["last_turn_at", "INTEGER NOT NULL DEFAULT 0"],
	["turn_seq", "INTEGER NOT NULL DEFAULT 0"],
	["last_summary", "TEXT NOT NULL DEFAULT ''"],
	["standby_state", "TEXT NOT NULL DEFAULT ''"],
	["standby_reason", "TEXT NOT NULL DEFAULT ''"],
	["standby_head_sha", "TEXT NOT NULL DEFAULT ''"],
	["standby_updated_at", "INTEGER NOT NULL DEFAULT 0"],
];

export function sha256Text(text: string): string {
	return createHash("sha256").update(text || "", "utf8").digest("hex");
}

export function safeJsonParse<T>(raw: unknown, fallback: T): T {
	if (typeof raw !== "string" || !raw.trim()) return fallback;
	try {
		return JSON.parse(raw) as T;
	} catch {
		return fallback;
	}
}

export function sanitizeUntrustedText(text: string, limit = 400): string {
	const cleaned = String(text ?? "")
		.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]+/g, " ")
		.replace(/\s+/g, " ")
		.trim();
	return cleaned.length > limit ? `${cleaned.slice(0, limit)}…` : cleaned;
}

function parseIntClamped(raw: string | undefined, def: number, minV: number, maxV: number): number {
	if (raw === undefined) return def;
	const n = Number.parseInt(raw, 10);
	if (!Number.isFinite(n)) return def;
	return Math.max(minV, Math.min(maxV, n));
}

export function parseV3Meta(raw: Record<string, string>): V3ConfigFields {
	const out: Record<string, unknown> = {
		round_policy: raw.round_policy === "categorized" ? "categorized" : "legacy",
		pre_review_enabled: raw.pre_review_enabled === "1",
		pre_review_required: raw.pre_review_required === "1",
		watchdog_enabled: raw.watchdog_enabled !== "0",
		resource_regression_exclusive: raw.resource_regression_exclusive !== "0",
	};
	for (const [key, def, minV, maxV] of INT_RANGES) {
		out[key] = parseIntClamped(raw[key], def, minV, maxV);
	}
	return out as unknown as V3ConfigFields;
}

export function applyV3Patch(
	patch: Record<string, unknown>,
	next: Record<string, unknown>,
	resetDefaults: boolean,
): void {
	if (resetDefaults) {
		Object.assign(next, V3_CONFIG_DEFAULTS);
	}
	if (patch.round_policy !== undefined) {
		if (patch.round_policy !== "legacy" && patch.round_policy !== "categorized") {
			throw new Error(`round_policy 仅支持 legacy 或 categorized，收到: ${String(patch.round_policy)}`);
		}
		next.round_policy = patch.round_policy;
	}
	for (const key of BOOL_KEYS) {
		if (patch[key] !== undefined) {
			if (typeof patch[key] !== "boolean") throw new Error(`${key} 必须为布尔值。`);
			next[key] = patch[key];
		}
	}
	for (const [key, _def, minV, maxV] of INT_RANGES) {
		if (patch[key] !== undefined) {
			const val = patch[key];
			if (typeof val !== "number" || !Number.isInteger(val) || val < minV || val > maxV) {
				throw new Error(`${key} 必须为 ${minV}..${maxV} 范围内的整数。`);
			}
			next[key] = val;
		}
	}
}

export function classifyV3Weakening(before: Partial<V3ConfigFields>, after: Partial<V3ConfigFields>): string[] {
	const reasons: string[] = [];
	if (before.pre_review_required && !after.pre_review_required) {
		reasons.push("关闭强制独立预审要求 pre_review_required");
	}
	if (before.pre_review_required && before.pre_review_enabled && !after.pre_review_enabled) {
		reasons.push("在强制预审模式下关闭 pre_review_enabled");
	}
	return reasons;
}

export function hasV3Schema(db: Database, tables: Set<string>, mrCols: Set<string>): boolean {
	for (const t of REQUIRED_TABLES) if (!tables.has(t)) return false;
	for (const [col] of MR_NEW_COLS) if (!mrCols.has(col)) return false;
	if (tables.has("peers")) {
		const peerCols = new Set(
			(db.query("PRAGMA table_info(peers)").all() as Array<{ name: string }>).map(r => r.name),
		);
		for (const [col] of PEER_NEW_COLS) if (!peerCols.has(col)) return false;
	}
	return true;
}

function inferBlockedReason(row: any): string {
	if (row.blocked_reason) return String(row.blocked_reason);
	const rd = safeJsonParse<Record<string, unknown>>(row.review_detail_json, {});
	if (rd.risk_route === "manual") return "SAFETY_RISK";
	const fb = String(row.review_feedback ?? "");
	if (fb.includes("安全") || fb.includes("急停") || fb.includes("联锁") || fb.includes("不可读")) return "SAFETY_RISK";
	if (fb.includes("验证失败") || fb.includes("构建失败") || (String(row.verify_log ?? "").trim() && fb.includes("回滚"))) return "VERIFY_FAILED";
	if (row.conflict_status === "conflict" || fb.includes("冲突")) return "MERGE_CONFLICT";
	const sens = safeJsonParse<string[]>(row.sensitive_hits_json, []);
	if (sens.length > 0 && !row.human_override && fb.includes("敏感路径")) return "PERMISSION_REQUIRED";
	if (fb.includes("预审") && fb.includes("上限")) return "PRE_REVIEW_LIMIT";
	if (fb.includes("补验") && fb.includes("上限")) return "EVIDENCE_LIMIT";
	if (fb.includes("停滞") || fb.includes("无实质")) return "NO_PROGRESS";
	if (Number(row.round ?? 1) >= Number(row.max_rounds ?? 3)) return "ROUND_LIMIT";
	return "USER_DECISION";
}

export function ensureV3SchemaInTx(db: Database): void {
	db.exec(V3_SCHEMA_SQL);
	const mrCols = new Set(
		(db.query("PRAGMA table_info(merge_requests)").all() as Array<{ name: string }>).map(r => r.name),
	);
	for (const [col, ddl] of MR_NEW_COLS) {
		if (!mrCols.has(col)) db.exec(`ALTER TABLE merge_requests ADD COLUMN ${col} ${ddl};`);
	}
	db.exec("CREATE INDEX IF NOT EXISTS idx_mr_chain ON merge_requests(chain_id, id);");

	const tables = new Set(
		(db.query("SELECT name FROM sqlite_master WHERE type='table'").all() as Array<{ name: string }>).map(r => r.name),
	);
	if (tables.has("peers")) {
		const peerCols = new Set(
			(db.query("PRAGMA table_info(peers)").all() as Array<{ name: string }>).map(r => r.name),
		);
		for (const [col, ddl] of PEER_NEW_COLS) {
			if (!peerCols.has(col)) db.exec(`ALTER TABLE peers ADD COLUMN ${col} ${ddl};`);
		}
	}

	const rows = db.query("SELECT * FROM merge_requests ORDER BY id ASC").all() as any[];
	const lastByBranch = new Map<string, [string, string]>();
	const ts = Date.now();
	for (const r of rows) {
		const rid = Number(r.id);
		const branch = String(r.source_branch ?? "");
		const status = String(r.status ?? "");
		let chainId = String(r.chain_id ?? "");
		if (!chainId) {
			if (r.todo_task_id !== null && r.todo_task_id !== undefined) {
				chainId = `todo:${Number(r.todo_task_id)}`;
			} else {
				const prev = lastByBranch.get(branch);
				chainId = prev && prev[1] === "SUPERSEDED" ? prev[0] : `mr:${rid}`;
			}
			db.query("UPDATE merge_requests SET chain_id = ? WHERE id = ?").run(chainId, rid);
		}
		lastByBranch.set(branch, [chainId, status]);

		let blockedReason = String(r.blocked_reason ?? "");
		if (status === "BLOCKED_HUMAN" && !blockedReason) {
			blockedReason = inferBlockedReason(r);
			db.query("UPDATE merge_requests SET blocked_reason = ? WHERE id = ?").run(blockedReason, rid);
		}
		const chainStatus =
			status === "MERGED"
				? "MERGED"
				: status === "REJECTED"
					? "CANCELLED"
					: status === "BLOCKED_HUMAN"
						? "BLOCKED_HUMAN"
						: "ACTIVE";
		const rdNum = Number(r.round ?? 1);
		const existing = db.query("SELECT total_formal_rounds FROM task_chains WHERE chain_id = ?").get(chainId) as { total_formal_rounds: number } | null;
		if (!existing) {
			db.query(
				"INSERT INTO task_chains(chain_id, todo_task_id, source_branch, target_branch, status, blocked_reason, dev_reviews_used, total_formal_rounds, latest_request_id, created_at, updated_at) " +
					"VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
			).run(
				chainId,
				r.todo_task_id ?? null,
				branch,
				String(r.target_branch ?? ""),
				chainStatus,
				status === "BLOCKED_HUMAN" ? blockedReason : "",
				rdNum,
				rdNum,
				rid,
				Number(r.created_at ?? ts),
				Number(r.updated_at ?? ts),
			);
		} else {
			db.query(
				"UPDATE task_chains SET status=?, blocked_reason=?, total_formal_rounds=?, latest_request_id=?, updated_at=? WHERE chain_id=?",
			).run(
				chainStatus,
				status === "BLOCKED_HUMAN" ? blockedReason : "",
				Math.max(Number(existing.total_formal_rounds ?? 0), rdNum),
				rid,
				Number(r.updated_at ?? ts),
				chainId,
			);
		}
	}
}

export function getWatchdogState(db: Database, key: string, fallback = ""): string {
	try {
		const row = db.query("SELECT value FROM watchdog_state WHERE key = ?").get(key) as { value: string } | null;
		return row?.value ?? fallback;
	} catch {
		return fallback;
	}
}

export function setWatchdogState(db: Database, key: string, value: string): void {
	db.query(
		"INSERT INTO watchdog_state(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
	).run(key, String(value));
}

export function resolveOrCreateChain(
	db: Database,
	branch: string,
	targetBranch: string,
	todoTaskId: number | null,
	inheritedChainId = "",
): any {
	let chainId = "";
	if (todoTaskId !== null) {
		chainId = `todo:${todoTaskId}`;
	} else if (inheritedChainId) {
		chainId = inheritedChainId;
	} else {
		const active = db
			.query("SELECT chain_id FROM task_chains WHERE source_branch = ? AND todo_task_id IS NULL AND status IN ('ACTIVE','BLOCKED_HUMAN') ORDER BY updated_at DESC LIMIT 1")
			.get(branch) as { chain_id: string } | null;
		chainId = active?.chain_id || `standalone:${branch}:${Date.now()}:${randomUUID().slice(0, 6)}`;
	}
	let row = db.query("SELECT * FROM task_chains WHERE chain_id = ?").get(chainId) as any;
	if (!row) {
		const ts = Date.now();
		db.query(
			"INSERT INTO task_chains(chain_id, todo_task_id, source_branch, target_branch, status, created_at, updated_at) VALUES(?, ?, ?, ?, 'ACTIVE', ?, ?)",
		).run(chainId, todoTaskId, branch, targetBranch, ts, ts);
		row = db.query("SELECT * FROM task_chains WHERE chain_id = ?").get(chainId) as any;
	}
	return row;
}

export function buildBudgetSnapshot(
	chain: any,
	meta: V3ConfigFields & { max_rounds: number },
	mrRound = 1,
	mrMaxRounds?: number,
): BudgetSnapshot {
	const policy = meta.round_policy === "categorized" ? "categorized" : "legacy";
	const extraDev = Number(chain?.extra_dev_rounds_granted ?? 0);
	const extraPre = Number(chain?.extra_pre_rounds_granted ?? 0);
	const extraEv = Number(chain?.extra_evidence_granted ?? 0);
	const maxDev = meta.max_dev_reviews + extraDev;
	const maxMissed = meta.max_review_missed;
	const maxBase = meta.max_base_changed;
	const maxEv = meta.max_evidence_supplements + extraEv;
	const maxPre = meta.pre_review_max_rounds + extraPre;
	const totalCap = meta.max_total_rounds + extraDev + extraEv;
	const effMrMax = mrMaxRounds ?? meta.max_rounds;
	const devReviews = Number(chain?.dev_reviews_used ?? 0);
	const devReworks = Number(chain?.dev_reworks_used ?? 0);
	const missedUsed = Number(chain?.review_missed_used ?? 0);
	const baseUsed = Number(chain?.base_changed_used ?? 0);
	const evUsed = Number(chain?.evidence_supplements_used ?? 0);
	const infraUsed = Number(chain?.infra_retries_used ?? 0);
	const preUsed = Number(chain?.pre_reviews_used ?? 0);
	const totalUsed = Number(chain?.total_formal_rounds ?? 0);
	return {
		chain_id: String(chain?.chain_id ?? ""),
		round_policy: policy,
		legacy_round: mrRound,
		legacy_max_rounds: effMrMax,
		dev_reviews_used: devReviews,
		dev_reworks_used: devReworks,
		max_dev_reviews: maxDev,
		remaining_dev_reviews: policy === "categorized" ? Math.max(0, maxDev - (1 + devReworks)) : Math.max(0, effMrMax - mrRound),
		review_missed_used: missedUsed,
		max_review_missed: maxMissed,
		remaining_review_missed: Math.max(0, maxMissed - missedUsed),
		base_changed_used: baseUsed,
		max_base_changed: maxBase,
		remaining_base_changed: Math.max(0, maxBase - baseUsed),
		evidence_supplements_used: evUsed,
		max_evidence_supplements: maxEv,
		remaining_evidence_supplements: Math.max(0, maxEv - evUsed),
		infra_retries_used: infraUsed,
		max_infra_retries: meta.max_infra_retries,
		pre_reviews_used: preUsed,
		max_pre_reviews: maxPre,
		remaining_pre_reviews: Math.max(0, maxPre - preUsed),
		total_formal_rounds: totalUsed,
		max_total_rounds: totalCap,
		remaining_total_rounds: Math.max(0, totalCap - totalUsed),
		extra_dev_rounds_granted: extraDev,
		extra_pre_rounds_granted: extraPre,
		extra_evidence_granted: extraEv,
	};
}

export function normalizeFindings(raw: unknown, defaultCategory: ReworkCategory = "UNRESOLVED"): ReviewFinding[] {
	const arr = typeof raw === "string" ? safeJsonParse<unknown>(raw, []) : raw;
	if (!Array.isArray(arr)) return [];
	const out: ReviewFinding[] = [];
	for (let i = 0; i < arr.length; i++) {
		const item = arr[i];
		if (!item || typeof item !== "object" || Array.isArray(item)) continue;
		const obj = item as Record<string, unknown>;
		const rawCat = String(obj.category ?? defaultCategory).trim().toUpperCase() as ReworkCategory;
		const category: ReworkCategory = (REWORK_CATEGORIES as readonly string[]).includes(rawCat) ? rawCat : defaultCategory;
		const severity = String(obj.severity ?? "blocking").trim().toLowerCase() === "advisory" ? "advisory" : "blocking";
		const related = Array.isArray(obj.related_finding_ids)
			? obj.related_finding_ids.map(x => String(x).trim()).filter(Boolean)
			: [];
		out.push({
			id: String(obj.id ?? `B${i + 1}`).trim() || `B${i + 1}`,
			category,
			severity,
			related_finding_ids: related,
			description: sanitizeUntrustedText(String(obj.description ?? ""), 800),
			evidence: sanitizeUntrustedText(String(obj.evidence ?? ""), 800),
			acceptance: sanitizeUntrustedText(String(obj.acceptance ?? ""), 600),
		});
	}
	return out;
}

export function classifyVerdictCategory(
	verdict: string,
	findings: ReviewFinding[],
	explicitCategory: string | undefined,
	opts: { isFirstReview: boolean; openFindings: ReviewFinding[]; baseAdvanced: boolean },
): { category: ReworkCategory; note: string } {
	const blocking = findings.filter(f => f.severity !== "advisory");
	const cats = new Set<ReworkCategory>(blocking.map(f => f.category));
	if (explicitCategory) {
		const up = explicitCategory.trim().toUpperCase() as ReworkCategory;
		if ((REWORK_CATEGORIES as readonly string[]).includes(up)) cats.add(up);
	}
	if (verdict === "blocked_human") {
		if (cats.has("SAFETY_BLOCK")) return { category: "SAFETY_BLOCK", note: "" };
		if (cats.has("INFRASTRUCTURE_ERROR")) return { category: "INFRASTRUCTURE_ERROR", note: "" };
		return { category: "DECISION_REQUIRED", note: "" };
	}
	if (cats.has("SAFETY_BLOCK")) return { category: "SAFETY_BLOCK", note: "包含安全阻断项" };
	if (cats.has("DECISION_REQUIRED")) return { category: "DECISION_REQUIRED", note: "包含需人工决策项" };
	if (verdict === "supplement") return { category: "EVIDENCE_MISSING", note: "" };
	if (cats.has("UNRESOLVED")) return { category: "UNRESOLVED", note: "" };
	if (cats.has("REGRESSION")) return { category: "REGRESSION", note: "" };
	if (cats.size === 1 && cats.has("EVIDENCE_MISSING")) return { category: "EVIDENCE_MISSING", note: "" };
	if (cats.size === 1 && cats.has("INFRASTRUCTURE_ERROR")) return { category: "INFRASTRUCTURE_ERROR", note: "" };
	if (cats.has("REVIEW_MISSED")) {
		const missedWithEvidence = blocking
			.filter(f => f.category === "REVIEW_MISSED")
			.every(f => Boolean(f.evidence.trim()));
		if (opts.isFirstReview || !missedWithEvidence) {
			return { category: "UNRESOLVED", note: "主审漏检缺乏上轮基线或证据，保守计入开发返工" };
		}
		return { category: "REVIEW_MISSED", note: "" };
	}
	if (cats.has("BASE_CHANGED")) {
		if (!opts.baseAdvanced) {
			return { category: "UNRESOLVED", note: "目标基线未实际变化，保守计入开发返工" };
		}
		return { category: "BASE_CHANGED", note: "" };
	}
	return { category: "UNRESOLVED", note: "" };
}

export function updateChainFindings(
	prevOpen: ReviewFinding[],
	prevResolved: ReviewFinding[],
	currentFindings: ReviewFinding[],
	approved: boolean,
): { open: ReviewFinding[]; resolved: ReviewFinding[]; stalled: boolean } {
	if (approved) {
		return {
			open: [],
			resolved: [...prevResolved, ...prevOpen.map(f => ({ ...f, resolved: true }))].slice(-50),
			stalled: false,
		};
	}
	const blocking = currentFindings.filter(f => f.severity !== "advisory");
	if (blocking.length === 0) {
		return { open: [...prevOpen], resolved: [...prevResolved], stalled: false };
	}
	const prevById = new Map(prevOpen.map(f => [f.id, f]));
	const curKeys = new Set<string>();
	const nextOpen: ReviewFinding[] = [];
	let stalled = false;
	for (const f of blocking) {
		curKeys.add(f.id);
		for (const rel of f.related_finding_ids) curKeys.add(rel);
		let matched = prevById.get(f.id);
		if (!matched) {
			for (const rel of f.related_finding_ids) {
				if (prevById.has(rel)) {
					matched = prevById.get(rel);
					break;
				}
			}
		}
		let streak = 1;
		if (matched && (f.category === "UNRESOLVED" || f.category === "REGRESSION")) {
			streak = Number(matched.consecutive_unfixed ?? 1) + 1;
		} else if (matched) {
			streak = Number(matched.consecutive_unfixed ?? 1);
		}
		if (streak >= 3) stalled = true;
		nextOpen.push({ ...f, consecutive_unfixed: streak });
	}
	const nextResolved = [...prevResolved];
	for (const pf of prevOpen) {
		if (!curKeys.has(pf.id)) nextResolved.push({ ...pf, resolved: true });
	}
	return { open: nextOpen, resolved: nextResolved.slice(-50), stalled };
}

export function allowedRecoveryActions(req: { status: string; blocked_reason?: string; head_sha?: string }, chain?: any): RecoveryActionDesc[] {
	const status = req.status;
	const reason = req.blocked_reason ?? "";
	const safetyShas = new Set(safeJsonParse<string[]>(chain?.safety_blocked_shas_json, []));
	const isHardSafety = reason === "SAFETY_RISK" || (!!req.head_sha && safetyShas.has(req.head_sha));
	const isSafety = isHardSafety || reason === "USER_DECISION";
	const actions: RecoveryActionDesc[] = [];
	if (status === "BLOCKED_HUMAN") {
		if (isSafety) {
			actions.push({ action: "safety_return", label: "人工授权退回修复", allowed: true, requires_human: true, reason: "须由真人确认并输入整改要求，旧 SHA 禁止自动放行" });
			actions.push({ action: "extend_rework", label: "追加额度并退回开发", allowed: false, requires_human: true, reason: "安全风险/人工决策阻断禁止使用普通追加额度" });
		} else {
			actions.push({ action: "extend_rework", label: "追加额度并退回开发", allowed: true, requires_human: true, reason: "不批准旧 SHA，追加返工额度并退回原分支修改" });
			if (reason === "EVIDENCE_LIMIT" || reason === "INFRASTRUCTURE_FAILURE") {
				actions.push({ action: "supplement_evidence", label: "补充验证证据重审", allowed: true, requires_human: true, reason: "保留当前 SHA 扩容补验并重新入队" });
			}
		}
		if (!isHardSafety && reason !== "ROUND_LIMIT") {
			actions.push({ action: "requeue", label: "重新入队复审", allowed: true, requires_human: true, reason: "保留当前 SHA 重新入队执行主审与 Judge" });
		}
		actions.push({ action: "approve", label: "人工批准", allowed: true, requires_human: true, reason: "人工明确承担放行责任" });
		actions.push({ action: "cancel_chain", label: "取消任务", allowed: true, requires_human: true, reason: "终止任务链并释放资源" });
	} else if (["REJECTED", "CHANGES_REQUESTED", "APPROVED", "REVIEWING", "QUEUED"].includes(status)) {
		actions.push({ action: "requeue", label: "重新入队复审", allowed: true, requires_human: true, reason: "保留当前 SHA 重新入队审查" });
		if (status !== "REJECTED") {
			actions.push({ action: "cancel_chain", label: "取消任务", allowed: true, requires_human: true, reason: "终止任务链并释放资源" });
		}
	}
	return actions;
}

export function checkPreReviewForSubmit(
	db: Database,
	opts: {
		branch: string;
		headSha: string;
		targetBranch: string;
		targetHeadSha: string;
		diffHash: string;
		preReviewRequired: boolean;
	},
): { preReviewId: number | null; error: string } {
	const row = db
		.query("SELECT * FROM pre_reviews WHERE source_branch = ? AND candidate_sha = ? AND target_branch = ? ORDER BY id DESC LIMIT 1")
		.get(opts.branch, opts.headSha, opts.targetBranch) as any;
	if (!row) {
		return opts.preReviewRequired
			? { preReviewId: null, error: "当前仓库已开启强制独立预审 (pre_review_required)，请先执行 merge_pre_review 取得当前提交的有效通过凭证后再提单。" }
			: { preReviewId: null, error: "" };
	}
	if (String(row.status) !== "PASSED") {
		return opts.preReviewRequired
			? { preReviewId: null, error: `当前提交 ${opts.headSha.slice(0, 7)} 最近一次预审状态为 ${row.status}，未通过前禁止正式提单。` }
			: { preReviewId: null, error: "" };
	}
	if (row.diff_hash && opts.diffHash && String(row.diff_hash) !== opts.diffHash) {
		return opts.preReviewRequired
			? { preReviewId: null, error: "候选提交差异指纹已变化，旧预审凭证已失效，请重新执行 merge_pre_review。" }
			: { preReviewId: null, error: "" };
	}
	if (opts.targetHeadSha && row.target_head_sha && String(row.target_head_sha) !== opts.targetHeadSha) {
		return opts.preReviewRequired
			? {
					preReviewId: null,
					error: `目标分支 ${opts.targetBranch} 基线已前进（预审时 ${String(row.target_head_sha).slice(0, 7)} -> 当前 ${opts.targetHeadSha.slice(0, 7)}），旧预审凭证已失效，请同步并重新执行 merge_pre_review。`,
				}
			: { preReviewId: null, error: "" };
	}
	return { preReviewId: Number(row.id), error: "" };
}

export function clearMemberWakeDedup(
	db: Database,
	scope: {
		worktreeKey?: string;
		branch?: string;
		todoTaskId?: number | null;
		kinds?: Array<"member_idle" | "member_wait" | "member_offline">;
	},
	reason = "cleared",
): number {
	const kinds = scope.kinds && scope.kinds.length > 0 ? scope.kinds : (["member_idle", "member_wait", "member_offline"] as const);
	const wks = new Set<string>();
	if (scope.worktreeKey) wks.add(scope.worktreeKey);
	if (scope.branch) {
		for (const r of db.query("SELECT worktree_key FROM peers WHERE branch = ?").all(scope.branch) as Array<{ worktree_key: string }>) {
			if (r.worktree_key) wks.add(r.worktree_key);
		}
	}
	const ts = Date.now();
	let changes = 0;
	const stmt = db.query(
		"UPDATE wake_dedup SET status='HANDLED', delivery_token=NULL, suppress_reason=?, handled_at=?, updated_at=? WHERE dedup_key LIKE ? AND status != 'HANDLED'",
	);
	for (const wk of wks) {
		for (const k of kinds) {
			changes += stmt.run(reason, ts, ts, `${k}:${wk}:%`).changes;
		}
	}
	if (scope.todoTaskId !== undefined && scope.todoTaskId !== null) {
		for (const k of kinds) {
			changes += stmt.run(reason, ts, ts, `${k}:%:T${scope.todoTaskId}:%`).changes;
		}
	}
	return changes;
}

export function setPeerStandby(db: Database, branch: string, standby: boolean, reason = ""): number {
	if (!branch) return 0;
	const ts = Date.now();
	if (standby) {
		const clean = sanitizeUntrustedText(reason || "主控要求原席待命", 240);
		const changed = db
			.query("UPDATE peers SET standby_state='WAITING_MAIN', standby_reason=?, standby_head_sha=head_sha, standby_updated_at=? WHERE branch=?")
			.run(clean, ts, branch).changes;
		clearMemberWakeDedup(db, { branch, kinds: ["member_idle", "member_wait"] }, "waiting_main");
		return changed;
	}
	return db
		.query("UPDATE peers SET standby_state='', standby_reason='', standby_head_sha='', standby_updated_at=? WHERE branch=? AND (standby_state!='' OR standby_reason!='')")
		.run(ts, branch).changes;
}

export function clearLeaseWakeDedup(db: Database, leaseId: number, reason = "handled"): number {
	const ts = Date.now();
	let changes = 0;
	const eqStmt = db.query(
		"UPDATE wake_dedup SET status='HANDLED', delivery_token=NULL, suppress_reason=?, handled_at=?, updated_at=? WHERE dedup_key=? AND status != 'HANDLED'",
	);
	const likeStmt = db.query(
		"UPDATE wake_dedup SET status='HANDLED', delivery_token=NULL, suppress_reason=?, handled_at=?, updated_at=? WHERE dedup_key LIKE ? AND status != 'HANDLED'",
	);
	changes += eqStmt.run(reason, ts, ts, `res_lease:${leaseId}`).changes;
	changes += eqStmt.run(reason, ts, ts, `res_req:${leaseId}`).changes;
	changes += eqStmt.run(reason, ts, ts, `res_verify:${leaseId}`).changes;
	changes += likeStmt.run(reason, ts, ts, `res_ready:${leaseId}:%`).changes;
	changes += likeStmt.run(reason, ts, ts, `res_freed:%:waiter:${leaseId}`).changes;
	return changes;
}

export function expireCollabForScope(
	db: Database,
	scope: { branch?: string; todoTaskId?: number | null; sessionId?: string },
	reason = "任务已结束或会话已换绑",
): number {
	const clauses: string[] = [];
	const params: any[] = [];
	if (scope.todoTaskId !== undefined && scope.todoTaskId !== null) {
		clauses.push("todo_task_id = ?");
		params.push(scope.todoTaskId);
	} else if (scope.branch) {
		clauses.push("branch = ?");
		params.push(scope.branch);
	} else if (scope.sessionId) {
		clauses.push("session_id = ?");
		params.push(scope.sessionId);
	}
	let count = 0;
	if (clauses.length) {
		const rows = db
			.query(`SELECT id FROM collab_requests WHERE status IN ('OPEN','REPLIED') AND (${clauses.join(" OR ")})`)
			.all(...params) as Array<{ id: number }>;
		const ts = Date.now();
		for (const r of rows) {
			db.query(
				"UPDATE collab_requests SET status='EXPIRED', reply_text=CASE WHEN reply_text='' THEN ? ELSE reply_text END, updated_at=?, resolved_at=? WHERE id=?",
			).run(reason, ts, ts, r.id);
			db.query(
				"UPDATE wake_dedup SET status='HANDLED', delivery_token=NULL, suppress_reason=?, handled_at=?, updated_at=? WHERE dedup_key LIKE ? AND status != 'HANDLED'",
			).run(reason, ts, ts, `collab:${r.id}:%`);
		}
		count = rows.length;
	}
	clearMemberWakeDedup(db, { branch: scope.branch, todoTaskId: scope.todoTaskId }, reason);
	if (scope.branch) setPeerStandby(db, scope.branch, false);
	return count;
}

export function getResourceOccupancy(db: Database) {
	const rows = db
		.query("SELECT * FROM resource_leases WHERE status IN ('GRANTED','VERIFY_NEEDED','QUEUED') ORDER BY requested_at ASC, id ASC")
		.all() as any[];
	let buildOnly = 0;
	let mainVerify = 0;
	let regression = 0;
	let verifyNeeded = 0;
	const activeLeases: any[] = [];
	const queuedLeases: any[] = [];
	for (const r of rows) {
		if (r.status === "QUEUED") {
			queuedLeases.push(r);
			continue;
		}
		activeLeases.push(r);
		if (r.status === "VERIFY_NEEDED") verifyNeeded += 1;
		if (r.resource_kind === "regression") regression += 1;
		else if (r.resource_kind === "main_verify") mainVerify += 1;
		else buildOnly += 1;
	}
	return {
		build_occupied: buildOnly + mainVerify,
		build_only_occupied: buildOnly,
		main_verify_occupied: mainVerify,
		regression_active: regression > 0,
		regression_occupied: regression,
		verify_needed_count: verifyNeeded,
		active_leases: activeLeases,
		queued_leases: queuedLeases,
	};
}

export function canGrantResource(
	db: Database,
	meta: Pick<V3ConfigFields, "resource_build_slots" | "resource_regression_exclusive">,
	kind: ResourceKind,
): { ok: boolean; reason: string } {
	const occ = getResourceOccupancy(db);
	const exclusive = meta.resource_regression_exclusive;
	const buildSlots = meta.resource_build_slots;
	if (kind === "regression") {
		if (exclusive && (occ.regression_occupied > 0 || occ.build_occupied > 0)) {
			return { ok: false, reason: `独占回归互斥：当前仍有活跃编译/回归占用（编译 ${occ.build_occupied}，回归 ${occ.regression_occupied}）。` };
		}
		if (!exclusive && occ.regression_occupied > 0) {
			return { ok: false, reason: "已有回归正在运行。" };
		}
		return { ok: true, reason: "" };
	}
	if (exclusive && occ.regression_active) {
		return { ok: false, reason: "独占回归正在运行（或待核实），禁止并发启动普通编译或主分支验证。" };
	}
	if (buildSlots > 0 && occ.build_occupied >= buildSlots) {
		return { ok: false, reason: `普通编译槽位已满 (${occ.build_occupied}/${buildSlots})，已进入等待队列。` };
	}
	return { ok: true, reason: "" };
}

export function enqueueWakeDedup(
	db: Database,
	opts: {
		dedupKey: string;
		category: string;
		targetRole: "main" | "dev";
		targetBranch?: string;
		summary: string;
		payload?: Record<string, unknown>;
		nextEligibleAt?: number;
		forcePending?: boolean;
	},
): void {
	const ts = Date.now();
	const existing = db.query("SELECT status FROM wake_dedup WHERE dedup_key = ?").get(opts.dedupKey) as { status: string } | null;
	if (existing && !opts.forcePending) {
		if (["DELIVERING", "DELIVERED", "HANDLED", "SUPPRESSED", "HUMAN_GATED"].includes(existing.status)) return;
	}
	if (existing) {
		db.query(
			"UPDATE wake_dedup SET status='PENDING', summary=?, payload_json=?, next_eligible_at=?, suppress_reason='', updated_at=? WHERE dedup_key=?",
		).run(opts.summary, JSON.stringify(opts.payload ?? {}), opts.nextEligibleAt ?? ts, ts, opts.dedupKey);
	} else {
		db.query(
			"INSERT INTO wake_dedup(dedup_key, category, target_role, target_branch, status, next_eligible_at, summary, payload_json, created_at, updated_at) " +
				"VALUES(?, ?, ?, ?, 'PENDING', ?, ?, ?, ?, ?)",
		).run(
			opts.dedupKey,
			opts.category,
			opts.targetRole,
			opts.targetBranch ?? "",
			opts.nextEligibleAt ?? ts,
			opts.summary,
			JSON.stringify(opts.payload ?? {}),
			ts,
			ts,
		);
	}
}

export function markDedupHandled(db: Database, pattern: string, reason = "handled"): void {
	const ts = Date.now();
	if (pattern.includes("%")) {
		db.query("UPDATE wake_dedup SET status='HANDLED', suppress_reason=?, handled_at=?, updated_at=? WHERE dedup_key LIKE ? AND status NOT IN ('HANDLED')").run(reason, ts, ts, pattern);
	} else {
		db.query("UPDATE wake_dedup SET status='HANDLED', suppress_reason=?, handled_at=?, updated_at=? WHERE dedup_key=? AND status NOT IN ('HANDLED')").run(reason, ts, ts, pattern);
	}
}

export function notifyWaitersAfterRelease(
	db: Database,
	meta: Pick<V3ConfigFields, "resource_build_slots" | "resource_regression_exclusive">,
	releasedId: number,
): void {
	const waiter = db
		.query("SELECT id, branch, resource_kind FROM resource_leases WHERE status='QUEUED' ORDER BY requested_at ASC, id ASC LIMIT 1")
		.get() as { id: number; branch: string; resource_kind: ResourceKind } | null;
	if (!waiter) return;
	if (!canGrantResource(db, meta, waiter.resource_kind).ok) return;
	const key = `res_lease:${waiter.id}`;
	const ts = Date.now();
	// Clean any legacy split keys so only the canonical res_lease:<id> event remains active.
	db.query(
		"UPDATE wake_dedup SET status='HANDLED', delivery_token=NULL, suppress_reason='superseded_by_res_lease', handled_at=?, updated_at=? " +
			"WHERE (dedup_key=? OR dedup_key LIKE ? OR dedup_key LIKE ?) AND status != 'HANDLED'",
	).run(ts, ts, `res_req:${waiter.id}`, `res_ready:${waiter.id}:%`, `res_freed:%:waiter:${waiter.id}`);
	const existing = db
		.query("SELECT status, suppress_reason, attempts FROM wake_dedup WHERE dedup_key=?")
		.get(key) as { status: string; suppress_reason: string; attempts: number } | null;
	const canReopen =
		!existing ||
		(existing.status === "SUPPRESSED" &&
			(existing.suppress_reason === "slots_busy" || existing.suppress_reason === "awaiting_slot_change") &&
			Number(existing.attempts ?? 0) < 3);
	if (!canReopen) return;
	enqueueWakeDedup(db, {
		dedupKey: key,
		category: "resource",
		targetRole: "main",
		summary: `资源租约 #${releasedId} 已归还，等待中的 ${waiter.branch} (${waiter.resource_kind} #${waiter.id}) 可发放授权。`,
		payload: { released_lease_id: releasedId, lease_id: waiter.id },
		forcePending: true,
	});
}

export function registerMainVerifyLease(
	db: Database,
	meta: Pick<V3ConfigFields, "resource_build_slots" | "resource_regression_exclusive">,
	opts: { worktreeKey: string; branch: string; requestId: number; holderPid: number | null },
): void {
	const check = canGrantResource(db, meta, "main_verify");
	if (!check.ok) throw new Error(`无法启动主分支验证构建：${check.reason}`);
	const ts = Date.now();
	db.query(
		"INSERT INTO resource_leases(resource_kind, holder_role, worktree_key, branch, request_id, holder_pid, status, note, requested_at, granted_at, updated_at) " +
			"VALUES('main_verify', 'main_verify', ?, ?, ?, ?, 'GRANTED', '主分支合入构建门禁', ?, ?, ?)",
	).run(opts.worktreeKey, opts.branch, opts.requestId, opts.holderPid, ts, ts, ts);
}

export function releaseMainVerifyLeasesForMr(
	db: Database,
	requestId: number,
	meta: Pick<V3ConfigFields, "resource_build_slots" | "resource_regression_exclusive">,
): number {
	const rows = db
		.query("SELECT id FROM resource_leases WHERE request_id = ? AND holder_role='main_verify' AND status IN ('GRANTED','VERIFY_NEEDED','QUEUED')")
		.all(requestId) as Array<{ id: number }>;
	if (!rows.length) return 0;
	const ts = Date.now();
	for (const r of rows) {
		db.query("UPDATE resource_leases SET status='RELEASED', released_at=?, updated_at=? WHERE id=?").run(ts, ts, r.id);
	}
	notifyWaitersAfterRelease(db, meta, rows[0]!.id);
	return rows.length;
}

export function buildObservabilitySnapshot(
	db: Database,
	meta: V3ConfigFields & { paused: boolean; pause_reason: string; todo_auto_dispatch: boolean },
	peers: any[],
) {
	const ts = Date.now();
	const occ = getResourceOccupancy(db);
	const collabRows = db
		.query("SELECT * FROM collab_requests WHERE status IN ('OPEN','REPLIED') ORDER BY requires_human DESC, updated_at DESC LIMIT 30")
		.all() as any[];
	const collabList = collabRows.map(({ payload_json, requires_human, ...r }) => ({
		...r,
		payload: safeJsonParse(payload_json, {}),
		requires_human: Boolean(requires_human),
	}));
	const pendingCollabRow = db
		.query("SELECT COUNT(*) AS cnt FROM collab_requests WHERE status = 'OPEN'")
		.get() as { cnt: number } | null;
	const pendingCollabCount = Number(pendingCollabRow?.cnt ?? 0);
	const openCollabs = collabList.filter(c => c.status === "OPEN");
	const suppressed = db
		.query("SELECT dedup_key, category, target_role, target_branch, status, attempts, next_eligible_at, suppress_reason, summary, updated_at FROM wake_dedup WHERE status IN ('SUPPRESSED','DELIVERED','HUMAN_GATED','PENDING') ORDER BY updated_at DESC LIMIT 20")
		.all() as any[];
	const activeTaskByBranch = new Map<string, number>();
	for (const r of db.query("SELECT id, assigned_branch FROM todo_tasks WHERE status IN ('ASSIGNED','IN_PROGRESS','IN_REVIEW','BLOCKED') AND assigned_branch != ''").all() as Array<{ id: number; assigned_branch: string }>) {
		activeTaskByBranch.set(r.assigned_branch, r.id);
	}
	const activeMrByBranch = new Map<string, number>();
	for (const r of db.query("SELECT id, source_branch FROM merge_requests WHERE status IN ('QUEUED','REVIEWING','CHANGES_REQUESTED','BLOCKED_HUMAN','APPROVED','MERGING','VERIFYING')").all() as Array<{ id: number; source_branch: string }>) {
		activeMrByBranch.set(r.source_branch, r.id);
	}
	const leasesByBranch = new Map<string, string[]>();
	for (const l of occ.active_leases) {
		const list = leasesByBranch.get(l.branch) ?? [];
		list.push(`${l.resource_kind}:${l.status}`);
		leasesByBranch.set(l.branch, list);
	}
	const collabByBranch = new Map<string, number>();
	for (const c of collabList) {
		if (c.status === "OPEN") collabByBranch.set(c.branch, (collabByBranch.get(c.branch) ?? 0) + 1);
	}
	const members = peers.map(p => {
		const changedAt = Number(p.state_changed_at || p.updated_at || ts);
		return {
			worktree_key: p.worktree_key,
			branch: p.branch,
			role: p.role,
			agent: String(p.session_id ?? "").startsWith("agy:") ? "agy" : p.session_id ? "omp" : "",
			online: Boolean(p.online),
			agent_state: p.agent_state ?? "offline",
			state_changed_at: changedAt,
			state_duration_sec: changedAt ? Math.max(0, Math.floor((ts - changedAt) / 1000)) : 0,
			active_task_id: activeTaskByBranch.get(p.branch) ?? null,
			active_mr_id: activeMrByBranch.get(p.branch) ?? null,
			held_resources: leasesByBranch.get(p.branch) ?? [],
			open_collab_count: collabByBranch.get(p.branch) ?? 0,
			standby_state: String(p.standby_state ?? ""),
			standby_reason: String(p.standby_reason ?? ""),
			last_summary: String(p.last_summary ?? ""),
		};
	});
	const lastWatchdogAt = Number.parseInt(getWatchdogState(db, "last_watchdog_at", "0"), 10) || 0;
	const lastWakeAt = Number.parseInt(getWatchdogState(db, "last_wake_at", "0"), 10) || 0;
	const lastWakeReason = getWatchdogState(db, "last_wake_reason", "");
	const lastIdleReason = getWatchdogState(db, "last_idle_reason", "");
	let whyNotWaking = lastIdleReason;
	if (!whyNotWaking) {
		if (meta.paused) whyNotWaking = `队列已暂停${meta.pause_reason ? `（${meta.pause_reason}）` : ""}`;
		else if (!meta.todo_auto_dispatch && !collabList.some(c => c.status === "OPEN" && !c.requires_human)) whyNotWaking = "自动值守未开启";
		else if (collabList.some(c => c.status === "OPEN" && c.requires_human)) whyNotWaking = "存在等待人工介入的协作请求";
		else if (members.some(m => m.role === "dev" && m.online && m.agent_state === "working")) whyNotWaking = "进行中成员正在执行中 (working)";
		else whyNotWaking = "无待处理的合入单、协作请求或可派发任务";
	}
	return {
		auto_duty_enabled: !meta.paused && meta.todo_auto_dispatch,
		queue_paused: meta.paused,
		pause_reason: meta.pause_reason,
		watchdog_enabled: meta.watchdog_enabled,
		watchdog_interval_sec: meta.watchdog_interval_sec,
		watchdog_stall_sec: meta.watchdog_stall_sec,
		last_watchdog_at: lastWatchdogAt,
		last_wake_at: lastWakeAt,
		last_wake_reason: lastWakeReason,
		why_not_waking: whyNotWaking,
		members,
		pending_collab_count: pendingCollabCount,
		open_collabs: openCollabs,
		collab_requests: collabList,
		resources: {
			build_slots: meta.resource_build_slots,
			build_occupied: occ.build_occupied,
			regression_exclusive: meta.resource_regression_exclusive,
			regression_active: occ.regression_active,
			verify_needed_count: occ.verify_needed_count,
			active_leases: occ.active_leases,
			queued_leases: occ.queued_leases,
		},
		suppressed_events: suppressed,
	};
}

export function computeQualityStats(db: Database) {
	const chains = db.query("SELECT * FROM task_chains ORDER BY created_at ASC").all() as any[];
	const mrs = db.query("SELECT * FROM merge_requests ORDER BY id ASC").all() as any[];
	const preReviews = db.query("SELECT * FROM pre_reviews ORDER BY id ASC").all() as any[];
	const events = db.query("SELECT * FROM queue_events ORDER BY id ASC").all() as any[];

	const mrsByChain = new Map<string, any[]>();
	for (const m of mrs) {
		const cid = String(m.chain_id || `mr:${m.id}`);
		const arr = mrsByChain.get(cid) ?? [];
		arr.push(m);
		mrsByChain.set(cid, arr);
	}
	const completed = chains.filter(c => c.status === "MERGED");
	let firstPass = 0;
	let autoMerged = 0;
	let humanIntervened = 0;
	let durSum = 0;
	let durCount = 0;
	for (const c of completed) {
		const cmrs = mrsByChain.get(c.chain_id) ?? [];
		if (Number(c.dev_reworks_used ?? 0) === 0 && cmrs.filter(x => x.status !== "SUPERSEDED").length <= 1 && cmrs.every(x => Number(x.round ?? 1) === 1)) {
			firstPass += 1;
		}
		if (cmrs.every(x => !x.human_override)) autoMerged += 1;
		if (cmrs.length > 0) {
			const dur = Math.max(...cmrs.map(x => Number(x.updated_at ?? 0))) - Math.min(...cmrs.map(x => Number(x.created_at ?? 0)));
			if (dur >= 0) {
				durSum += dur;
				durCount += 1;
			}
		}
	}
	for (const c of chains) {
		const cmrs = mrsByChain.get(c.chain_id) ?? [];
		if (c.status === "BLOCKED_HUMAN" || cmrs.some(x => x.status === "BLOCKED_HUMAN" || Boolean(x.human_override))) {
			humanIntervened += 1;
		}
	}
	const reworkReasons: Record<string, number> = { UNKNOWN: 0 };
	for (const cat of REWORK_CATEGORIES) reworkReasons[cat] = 0;
	const blockedReasons: Record<string, number> = { UNKNOWN: 0 };
	for (const br of BLOCKED_REASONS) blockedReasons[br] = 0;
	for (const m of mrs) {
		const cat = String(m.rework_category ?? "").trim().toUpperCase();
		if (cat in reworkReasons) reworkReasons[cat] = (reworkReasons[cat] ?? 0) + 1;
		else if (m.status === "CHANGES_REQUESTED") reworkReasons.UNKNOWN = (reworkReasons.UNKNOWN ?? 0) + 1;
		if (m.status === "BLOCKED_HUMAN") {
			const br = String(m.blocked_reason ?? "").trim().toUpperCase();
			if (br in blockedReasons) blockedReasons[br] = (blockedReasons[br] ?? 0) + 1;
			else blockedReasons.UNKNOWN = (blockedReasons.UNKNOWN ?? 0) + 1;
		}
	}
	const verifyPassed = events.filter(e => e.action === "verify_passed").length;
	const verifyFailed = events.filter(e => e.action === "verify_failed").length;
	const verifyTotal = verifyPassed + verifyFailed;
	const byBranch = new Map<string, { branch: string; completed: number; firstPass: number; repeatDefects: number; reworkSum: number; chainCount: number }>();
	for (const c of chains) {
		const br = String(c.source_branch || "unknown");
		const st = byBranch.get(br) ?? { branch: br, completed: 0, firstPass: 0, repeatDefects: 0, reworkSum: 0, chainCount: 0 };
		st.chainCount += 1;
		const rw = Number(c.dev_reworks_used ?? 0);
		st.reworkSum += rw;
		if (c.status === "MERGED") {
			st.completed += 1;
			const cmrs = mrsByChain.get(c.chain_id) ?? [];
			if (rw === 0 && cmrs.every(x => Number(x.round ?? 1) === 1)) st.firstPass += 1;
		}
		const openF = safeJsonParse<ReviewFinding[]>(c.open_findings_json, []);
		if (openF.some(f => Number(f.consecutive_unfixed ?? 1) >= 2)) st.repeatDefects += 1;
		byBranch.set(br, st);
	}
	let preBlocking = 0;
	for (const pr of preReviews) {
		for (const f of safeJsonParse<ReviewFinding[]>(pr.findings_json, [])) {
			if (f && f.severity !== "advisory") preBlocking += 1;
		}
	}
	const formalEscapes = mrs.filter(m => m.pre_review_id !== null && m.pre_review_id !== undefined && ["CHANGES_REQUESTED", "BLOCKED_HUMAN"].includes(m.status)).length;
	const judgeOutcomes = { clear: 0, evidence: 0, fix: 0, manual: 0, invalid: 0, infra_error: 0, strict_shortfall: 0 };
	for (const m of mrs) {
		const rd = safeJsonParse<Record<string, any> | null>(m.review_detail_json, null);
		if (!rd || rd.decision_source !== "judge") continue;
		const rr = String(rd.risk_route ?? "");
		if (rr in judgeOutcomes) (judgeOutcomes as any)[rr] += 1;
		else if (rd.outcome === "APPROVED") judgeOutcomes.clear += 1;
		else if (m.blocked_reason === "INFRASTRUCTURE_FAILURE") judgeOutcomes.infra_error += 1;
		else if (rd.judge_policy === "strict" && rd.outcome !== "APPROVED") judgeOutcomes.strict_shortfall += 1;
	}
	const round2 = (v: number) => Math.round(v * 100) / 100;
	const round4 = (v: number) => Math.round(v * 10000) / 10000;
	const denom = Math.max(1, chains.length);
	return {
		overall: {
			completed_tasks: completed.length,
			total_chains: chains.length,
			formal_submissions: mrs.filter(m => Number(m.round ?? 0) > 0 && String(m.summary ?? "") !== "预审阻断占位").length,
			first_pass_approval_rate: completed.length ? round4(firstPass / completed.length) : 0,
			avg_formal_review_rounds: chains.length ? round2(chains.reduce((s, c) => s + Number(c.total_formal_rounds ?? 0), 0) / denom) : 0,
			avg_dev_rework_rounds: chains.length ? round2(chains.reduce((s, c) => s + Number(c.dev_reworks_used ?? 0), 0) / denom) : 0,
			avg_pre_review_rounds: chains.length ? round2(chains.reduce((s, c) => s + Number(c.pre_reviews_used ?? 0), 0) / denom) : 0,
			avg_task_duration_ms: durCount ? Math.floor(durSum / durCount) : 0,
			human_intervention_rate: chains.length ? round4(humanIntervened / denom) : 0,
			auto_merge_success_rate: completed.length ? round4(autoMerged / completed.length) : 0,
			main_gate_failure_rate: verifyTotal ? round4(verifyFailed / verifyTotal) : 0,
		},
		rework_reasons: reworkReasons,
		blocked_reasons: blockedReasons,
		members: [...byBranch.values()]
			.sort((a, b) => a.branch.localeCompare(b.branch))
			.map(st => ({
				branch: st.branch,
				completed_tasks: st.completed,
				first_pass_rate: st.completed ? round4(st.firstPass / st.completed) : 0,
				repeat_defect_rate: round4(st.repeatDefects / Math.max(1, st.chainCount)),
				avg_rework_rounds: round2(st.reworkSum / Math.max(1, st.chainCount)),
			})),
		review_quality: {
			pre_review_runs: preReviews.length,
			pre_review_blocking_findings: preBlocking,
			formal_escapes_after_pre_review: formalEscapes,
			main_reviewer_missed_count: chains.reduce((s, c) => s + Number(c.review_missed_used ?? 0), 0),
			judge_outcomes: judgeOutcomes,
		},
	};
}
