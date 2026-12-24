import { Database } from "bun:sqlite";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

export const SCHEMA_VERSION = "1";
export const DEFAULT_BLOCKED_GLOBS = [
	"*security*",
	"*secrets*",
	"*auth*",
	"*safety*",
	"*interlock*",
];

export type MergeStatus =
	| "QUEUED"
	| "REVIEWING"
	| "CHANGES_REQUESTED"
	| "BLOCKED_HUMAN"
	| "APPROVED"
	| "MERGING"
	| "VERIFYING"
	| "MERGED"
	| "SUPERSEDED"
	| "REJECTED";

export interface RepoPaths {
	toplevel: string;
	commonDir: string;
	queueDir: string;
	dbPath: string;
	policyPath: string;
}

export interface QueueMeta {
	schema_version: string;
	paused: boolean;
	pause_reason: string;
	target_branch: string;
	verify_cmd: string;
	max_rounds: number;
	blocked_globs: string[];
	merge_strategy: "ff-first" | "no-ff" | "ff-only";
	updated_at: number;
}

export interface MergeRequestRecord {
	id: number;
	source_branch: string;
	source_worktree: string;
	target_branch: string;
	head_sha: string;
	short_sha: string;
	base_sha: string;
	status: MergeStatus;
	round: number;
	max_rounds: number;
	summary: string;
	test_notes: string;
	changed_files: string[];
	sensitive_hits: string[];
	conflict_status: string;
	review_feedback: string;
	verify_log: string;
	pre_merge_main_sha: string;
	merged_sha: string;
	human_override: boolean;
	claimed_by_pid: number | null;
	diff_cmd: string;
	diff_review?: ReviewPlan;
	created_at: number;
	updated_at: number;
}

export function normPath(p: string): string {
	let raw = p.trim().replace(/\\/g, "/");
	while (raw.length > 1 && raw.endsWith("/")) raw = raw.slice(0, -1);
	if (raw.length >= 2 && raw[1] === ":") {
		raw = raw[0]!.toUpperCase() + raw.slice(1);
	}
	return raw;
}

export function worktreeKey(p: string): string {
	return normPath(p).toLowerCase();
}

export function isPidAlive(pid: number | null | undefined): boolean {
	if (!pid || pid <= 0) return false;
	try {
		process.kill(pid, 0);
		return true;
	} catch (err: any) {
		return err?.code === "EPERM";
	}
}

export function runGit(cwd: string, args: string[], timeoutMs = 15_000): { status: number; stdout: string; stderr: string } {
	const res = spawnSync("git", ["-c", "core.quotepath=false", "-C", cwd, ...args], {
		encoding: "utf-8",
		timeout: timeoutMs,
		env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" },
	});
	return {
		status: res.status ?? 1,
		stdout: (res.stdout ?? "").toString(),
		stderr: (res.stderr ?? "").toString(),
	};
}

export function resolveRepoPaths(cwd: string): RepoPaths | null {
	const res = runGit(cwd, ["rev-parse", "--path-format=absolute", "--show-toplevel", "--git-common-dir"]);
	if (res.status !== 0) return null;
	const lines = res.stdout
		.split(/\r?\n/)
		.map(s => s.trim())
		.filter(Boolean);
	if (lines.length < 2) return null;
	const toplevel = normPath(lines[0]!);
	const commonDir = normPath(lines[1]!);
	const queueDir = `${commonDir}/omp-merge-queue`;
	return {
		toplevel,
		commonDir,
		queueDir,
		dbPath: `${queueDir}/queue.sqlite`,
		policyPath: `${queueDir}/policy.json`,
	};
}

export function currentBranchAndHead(cwd: string): { branch: string; headSha: string; dirty: boolean } {
	const br = runGit(cwd, ["symbolic-ref", "--quiet", "--short", "HEAD"]);
	const branch = br.status === 0 ? br.stdout.trim() : "(detached)";
	const hd = runGit(cwd, ["rev-parse", "--verify", "HEAD"]);
	const headSha = hd.status === 0 ? hd.stdout.trim() : "";
	const st = runGit(cwd, ["status", "--porcelain", "--untracked-files=no"]);
	const dirty = st.status === 0 && st.stdout.trim().length > 0;
	return { branch, headSha, dirty };
}

export function listGitWorktrees(cwd: string): Array<{ path: string; key: string; branch: string; head_sha: string }> {
	const res = runGit(cwd, ["worktree", "list", "--porcelain"]);
	if (res.status !== 0) return [];
	const items: Array<{ path: string; key: string; branch: string; head_sha: string; bare?: boolean }> = [];
	let cur: any = {};
	for (const line of res.stdout.split(/\r?\n/)) {
		if (!line.trim()) {
			if (cur.path && !cur.bare) items.push(cur);
			cur = {};
			continue;
		}
		if (line.startsWith("worktree ")) {
			const p = normPath(line.slice("worktree ".length));
			cur.path = p;
			cur.key = worktreeKey(p);
		} else if (line.startsWith("HEAD ")) {
			cur.head_sha = line.slice("HEAD ".length).trim();
		} else if (line.startsWith("branch ")) {
			const ref = line.slice("branch ".length).trim();
			cur.branch = ref.startsWith("refs/heads/") ? ref.slice("refs/heads/".length) : ref;
		} else if (line === "detached") {
			cur.branch = "(detached)";
		} else if (line === "bare") {
			cur.bare = true;
		}
	}
	if (cur.path && !cur.bare) items.push(cur);
	return items;
}

export interface ExtensionConfig {
	ok: boolean;
	reviewProvider: string[] | null;
	ternDiffBlock: string;
	source: string | null;
	reason: string;
	message: string;
}

export interface ReviewPlan {
	mode: "plain" | "custom" | "blocked";
	cmd: string;
	argv: string[][];
	commits: string[];
	provider: Record<string, unknown> | null;
	reason: string;
	controlled?: string[];
	message: string;
}

type EnvLike = Record<string, string | undefined>;
type JsonObject = Record<string, unknown>;

function asObject(value: unknown): JsonObject | null {
	return value && typeof value === "object" && !Array.isArray(value) ? (value as JsonObject) : null;
}

function readJsonFile(file: string, limit = 1 << 20): unknown {
	const buf = fs.readFileSync(file);
	if (buf.length > limit) throw new Error("文件过大");
	return JSON.parse(buf.toString("utf-8").replace(/^\uFEFF/, ""));
}

function errMessage(err: unknown): string {
	return err instanceof Error ? err.message : String(err);
}

function expandTilde(value: string, userHome: string): string {
	if (value === "~") return userHome;
	if (value.startsWith("~/") || value.startsWith("~\\")) {
		return path.join(userHome, value.slice(2));
	}
	return value;
}

/**
 * 读取用户级可选扩展配置（OMP_MERGE_CONFIG 或 ~/.omp/omp-merge.json）。
 * 未配置时返回 ok=true 且 reviewProvider=null（零外部进程开销）。
 * 配置存在但格式非法或指定路径缺失时返回 ok=false，供上层 Fail-Closed 阻断。
 */
export function resolveExtensionConfig(env: EnvLike = process.env): ExtensionConfig {
	const userHome = env.USERPROFILE?.trim() || env.HOME?.trim() || os.homedir();
	const rawCfg = (env.OMP_MERGE_CONFIG ?? "").trim();
	const disabled = ["off", "none", "0"];
	if (disabled.includes(rawCfg.toLowerCase())) {
		return { ok: true, reviewProvider: null, ternDiffBlock: "", source: null, reason: "", message: "" };
	}

	let cfgPath: string;
	if (rawCfg) {
		cfgPath = expandTilde(rawCfg, userHome);
		if (!fs.existsSync(cfgPath)) {
			return {
				ok: false,
				reviewProvider: null,
				ternDiffBlock: "",
				source: cfgPath,
				reason: "config_invalid",
				message: `OMP_MERGE_CONFIG 指定的配置文件不存在: ${cfgPath}`,
			};
		}
	} else {
		cfgPath = path.join(userHome, ".omp", "omp-merge.json");
		if (!fs.existsSync(cfgPath)) {
			return { ok: true, reviewProvider: null, ternDiffBlock: "", source: null, reason: "", message: "" };
		}
	}

	const fail = (message: string): ExtensionConfig => ({
		ok: false,
		reviewProvider: null,
		ternDiffBlock: "",
		source: cfgPath,
		reason: "config_invalid",
		message,
	});

	let doc: JsonObject | null;
	try {
		doc = asObject(readJsonFile(cfgPath));
	} catch (err) {
		return fail(`无法读取配置文件 ${cfgPath}: ${errMessage(err)}`);
	}
	if (!doc) return fail(`配置文件 ${cfgPath} 顶层必须是 JSON 对象`);
	if (doc.schema !== undefined && doc.schema !== 1) {
		return fail(`配置文件 ${cfgPath} 的 schema 不受支持（仅支持 1）`);
	}

	let reviewProvider: string[] | null = null;
	if (doc.review_provider !== undefined && doc.review_provider !== null) {
		if (typeof doc.review_provider === "string") {
			const cmd = doc.review_provider.trim();
			if (!cmd) return fail("review_provider 不能为空字符串");
			reviewProvider = [expandTilde(cmd, userHome)];
		} else if (Array.isArray(doc.review_provider)) {
			if (doc.review_provider.length === 0) return fail("review_provider 数组不能为空");
			const normalized: string[] = [];
			for (const item of doc.review_provider) {
				if (typeof item !== "string" || !item.trim()) {
					return fail("review_provider 数组元素必须为非空字符串");
				}
				normalized.push(expandTilde(item.trim(), userHome));
			}
			reviewProvider = normalized;
		} else {
			return fail("review_provider 必须是字符串或字符串数组");
		}
	}

	let ternDiffBlock = "";
	if (doc.tern_diff_block !== undefined && doc.tern_diff_block !== null) {
		if (typeof doc.tern_diff_block !== "string") {
			return fail("tern_diff_block 必须是字符串");
		}
		ternDiffBlock = doc.tern_diff_block.trim();
	}

	return { ok: true, reviewProvider, ternDiffBlock, source: cfgPath, reason: "", message: "" };
}

/** 生成审查命令。未配置外部审查扩展时直接使用标准 git diff；启用后失败一律 Fail-Closed 阻断。 */
export function buildReviewPlan(cwd: string, baseSha: string, headSha: string, _files: string[] = []): ReviewPlan {
	const range = baseSha ? `${baseSha}...${headSha}` : headSha;
	const plain: ReviewPlan = {
		mode: "plain",
		cmd: `git diff ${range}`,
		argv: [],
		commits: [],
		provider: null,
		reason: "",
		message: "",
	};
	const block = (reason: string, message: string): ReviewPlan => ({
		mode: "blocked",
		cmd: "",
		argv: [],
		commits: [],
		provider: null,
		reason,
		message,
	});

	const cfg = resolveExtensionConfig(process.env);
	if (!cfg.ok) {
		return block(cfg.reason, `外部审查扩展配置无效（${cfg.message}），禁止自动提交 approved；请改用 blocked_human 交人工处理。`);
	}
	if (!cfg.reviewProvider) return plain;

	const top = resolveRepoPaths(cwd)?.toplevel ?? cwd;
	const [exe, ...prefixArgs] = cfg.reviewProvider;
	const res = spawnSync(exe!, [...prefixArgs, "plan", "--cwd", top, "--base", baseSha, "--head", headSha], {
		cwd: top,
		encoding: "utf-8",
		timeout: 60_000,
		maxBuffer: 16 << 20,
	});
	if (res.error) {
		return block("provider_error", `外部审查扩展启动失败（${errMessage(res.error)}），禁止自动提交 approved；请改用 blocked_human 交人工处理。`);
	}
	if (res.status !== 0) {
		const detail = (res.stderr || res.stdout || `exit ${res.status}`).toString().trim();
		return block("provider_error", `外部审查扩展返回非零状态（${detail}），禁止自动提交 approved；请改用 blocked_human 交人工处理。`);
	}

	let data: JsonObject | null;
	try {
		data = asObject(JSON.parse((res.stdout ?? "").toString().replace(/^\uFEFF/, "")));
	} catch (err) {
		return block("provider_error", `外部审查扩展输出无法解析为 JSON（${errMessage(err)}），禁止自动提交 approved；请改用 blocked_human 交人工处理。`);
	}
	if (!data || data.ok !== true) {
		const msg = typeof data?.error === "string" && data.error.trim()
			? data.error.trim()
			: typeof data?.message === "string" && data.message.trim()
				? data.message.trim()
				: "未返回 ok=true";
		return block("provider_error", `外部审查扩展执行失败（${msg}），禁止自动提交 approved；请改用 blocked_human 交人工处理。`);
	}

	const mode = data.mode;
	if (mode !== "plain" && mode !== "custom" && mode !== "blocked") {
		return block("provider_error", `外部审查扩展返回了未知模式（${String(mode)}），禁止自动提交 approved；请改用 blocked_human 交人工处理。`);
	}

	const reason = typeof data.reason === "string" ? data.reason : "";
	const message = typeof data.message === "string" ? data.message : "";
	const commits = Array.isArray(data.commits) ? data.commits.filter((c): c is string => typeof c === "string") : [];
	const argv = Array.isArray(data.argv)
		? data.argv.filter((a): a is string[] => Array.isArray(a) && a.every(x => typeof x === "string"))
		: [];
	const controlled = Array.isArray(data.controlled) ? data.controlled.filter((c): c is string => typeof c === "string") : undefined;
	const provider = asObject(data.provider);

	if (mode === "blocked") {
		return {
			mode: "blocked",
			cmd: "",
			argv: [],
			commits,
			provider,
			reason: reason || "provider_blocked",
			...(controlled ? { controlled } : {}),
			message: message || "外部审查扩展阻断了自动审查，请改用 blocked_human 交人工处理。",
		};
	}

	const cmd = typeof data.cmd === "string" ? data.cmd.trim() : "";
	if (mode === "custom" && !cmd) {
		return block("provider_error", "外部审查扩展返回 mode=custom 但缺少审查命令，禁止自动提交 approved；请改用 blocked_human 交人工处理。");
	}
	return {
		mode,
		cmd: mode === "plain" && !cmd ? plain.cmd : cmd,
		argv,
		commits,
		provider,
		reason,
		...(controlled ? { controlled } : {}),
		message,
	};
}

function globToRegExp(glob: string): RegExp {
	const escaped = glob
		.toLowerCase()
		.replace(/[.+^${}()|[\]\\]/g, "\\$&")
		.replace(/\*/g, ".*")
		.replace(/\?/g, ".");
	return new RegExp(`^${escaped}$`, "i");
}

export function matchSensitiveFiles(files: string[], globs: string[]): string[] {
	const regexes = globs.filter(Boolean).map(g => globToRegExp(g.trim()));
	const hits: string[] = [];
	for (const f of files) {
		const norm = f.replace(/\\/g, "/");
		const base = norm.split("/").pop() ?? norm;
		if (regexes.some(rx => rx.test(norm) || rx.test(base))) {
			hits.push(norm);
		}
	}
	return hits;
}

export function checkMergeConflict(cwd: string, targetRef: string, headSha: string): { status: "clean" | "conflict"; files: string[] } {
	const res = runGit(cwd, ["merge-tree", "--write-tree", "--name-only", targetRef, headSha]);
	if (res.status === 0) return { status: "clean", files: [] };
	const lines = res.stdout
		.split(/\r?\n/)
		.map(s => s.trim())
		.filter(Boolean);
	const files = lines.slice(1).filter(ln => !ln.startsWith("CONFLICT ") && !ln.startsWith("Auto-merging "));
	return { status: "conflict", files };
}

export function computeChangedFiles(cwd: string, targetRef: string, headSha: string): { baseSha: string; files: string[] } {
	const mb = runGit(cwd, ["merge-base", targetRef, headSha]);
	const baseSha = mb.status === 0 ? mb.stdout.trim() : "";
	const range = baseSha ? `${baseSha}..${headSha}` : headSha;
	const df = runGit(cwd, ["diff", "--name-only", range]);
	const files =
		df.status === 0
			? df.stdout
					.split(/\r?\n/)
					.map(s => s.trim().replace(/\\/g, "/"))
					.filter(Boolean)
			: [];
	return { baseSha, files };
}

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS queue_meta (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS peers (
    worktree_key TEXT PRIMARY KEY,
    worktree_path TEXT NOT NULL,
    branch TEXT NOT NULL,
    role TEXT NOT NULL,
    omp_pid INTEGER,
    session_id TEXT,
    tern_pane INTEGER,
    agent_state TEXT NOT NULL DEFAULT 'idle',
    head_sha TEXT,
    dirty INTEGER NOT NULL DEFAULT 0,
    updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS merge_requests (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    source_branch TEXT NOT NULL,
    source_worktree TEXT NOT NULL,
    target_branch TEXT NOT NULL,
    head_sha TEXT NOT NULL,
    base_sha TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL,
    round INTEGER NOT NULL DEFAULT 1,
    max_rounds INTEGER NOT NULL DEFAULT 3,
    summary TEXT NOT NULL DEFAULT '',
    test_notes TEXT NOT NULL DEFAULT '',
    changed_files_json TEXT NOT NULL DEFAULT '[]',
    sensitive_hits_json TEXT NOT NULL DEFAULT '[]',
    conflict_status TEXT NOT NULL DEFAULT 'unknown',
    review_feedback TEXT NOT NULL DEFAULT '',
    verify_log TEXT NOT NULL DEFAULT '',
    pre_merge_main_sha TEXT NOT NULL DEFAULT '',
    merged_sha TEXT NOT NULL DEFAULT '',
    human_override INTEGER NOT NULL DEFAULT 0,
    claimed_by_pid INTEGER,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_mr_status_created ON merge_requests(status, created_at);
CREATE INDEX IF NOT EXISTS idx_mr_branch ON merge_requests(source_branch, updated_at);

CREATE TABLE IF NOT EXISTS queue_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    request_id INTEGER,
    actor TEXT NOT NULL,
    action TEXT NOT NULL,
    from_status TEXT,
    to_status TEXT,
    detail TEXT NOT NULL DEFAULT '',
    created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_qe_req ON queue_events(request_id, id);

CREATE TABLE IF NOT EXISTS wake_signals (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    target_role TEXT NOT NULL,
    target_branch TEXT NOT NULL DEFAULT '',
    request_id INTEGER,
    kind TEXT NOT NULL,
    message TEXT NOT NULL,
    consumed_at INTEGER,
    created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_ws_unconsumed ON wake_signals(consumed_at, target_role, target_branch);
`;

export function openDb(dbPath: string, create = false): Database {
	if (!create && !fs.existsSync(dbPath)) {
		throw new Error(`合入队列尚未初始化 (${dbPath})，请先执行 /merge-init。`);
	}
	fs.mkdirSync(path.dirname(dbPath), { recursive: true });
	const db = new Database(dbPath, { create });
	db.exec("PRAGMA journal_mode = WAL;");
	db.exec("PRAGMA synchronous = NORMAL;");
	db.exec("PRAGMA busy_timeout = 3000;");
	db.exec("PRAGMA foreign_keys = ON;");
	if (create) {
		db.exec(SCHEMA_SQL);
	}
	return db;
}

export function withImmediateTx<T>(db: Database, fn: () => T): T {
	db.exec("BEGIN IMMEDIATE");
	try {
		const out = fn();
		db.exec("COMMIT");
		return out;
	} catch (err) {
		try {
			db.exec("ROLLBACK");
		} catch {}
		throw err;
	}
}

export function getMeta(db: Database): QueueMeta {
	const rows = db.query("SELECT key, value FROM queue_meta").all() as Array<{ key: string; value: string }>;
	const raw: Record<string, string> = {};
	for (const r of rows) raw[r.key] = r.value;
	let blocked = DEFAULT_BLOCKED_GLOBS;
	try {
		const parsed = JSON.parse(raw.blocked_globs ?? "[]");
		if (Array.isArray(parsed)) blocked = parsed;
	} catch {}
	const strat = raw.merge_strategy;
	return {
		schema_version: raw.schema_version ?? SCHEMA_VERSION,
		paused: raw.paused === "1",
		pause_reason: raw.pause_reason ?? "",
		target_branch: raw.target_branch ?? "main",
		verify_cmd: raw.verify_cmd ?? "",
		max_rounds: Number.parseInt(raw.max_rounds ?? "3", 10) || 3,
		blocked_globs: blocked,
		merge_strategy: strat === "no-ff" || strat === "ff-only" ? strat : "ff-first",
		updated_at: Number.parseInt(raw.updated_at ?? "0", 10) || 0,
	};
}

export function setMeta(db: Database, updates: Record<string, string>): void {
	const all = { ...updates, updated_at: String(Date.now()) };
	const stmt = db.query("INSERT INTO queue_meta(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value");
	for (const [k, v] of Object.entries(all)) {
		stmt.run(k, String(v));
	}
}

export function logEvent(
	db: Database,
	requestId: number | null,
	actor: string,
	action: string,
	fromStatus: string | null,
	toStatus: string | null,
	detail = "",
): void {
	db.query(
		"INSERT INTO queue_events(request_id, actor, action, from_status, to_status, detail, created_at) VALUES(?, ?, ?, ?, ?, ?, ?)",
	).run(requestId, actor, action, fromStatus, toStatus, detail, Date.now());
}

export function enqueueWake(
	db: Database,
	targetRole: "main" | "dev",
	targetBranch: string,
	requestId: number | null,
	kind: string,
	message: string,
): void {
	db.query(
		"INSERT INTO wake_signals(target_role, target_branch, request_id, kind, message, consumed_at, created_at) VALUES(?, ?, ?, ?, ?, NULL, ?)",
	).run(targetRole, targetBranch, requestId, kind, message, Date.now());
}

export function mapRequestRow(row: any): MergeRequestRecord {
	let changedFiles: string[] = [];
	let sensitiveHits: string[] = [];
	try {
		changedFiles = JSON.parse(row.changed_files_json ?? "[]");
	} catch {}
	try {
		sensitiveHits = JSON.parse(row.sensitive_hits_json ?? "[]");
	} catch {}
	return {
		id: Number(row.id),
		source_branch: String(row.source_branch),
		source_worktree: String(row.source_worktree),
		target_branch: String(row.target_branch),
		head_sha: String(row.head_sha),
		short_sha: String(row.head_sha ?? "").slice(0, 7),
		base_sha: String(row.base_sha ?? ""),
		status: row.status as MergeStatus,
		round: Number(row.round ?? 1),
		max_rounds: Number(row.max_rounds ?? 3),
		summary: String(row.summary ?? ""),
		test_notes: String(row.test_notes ?? ""),
		changed_files: changedFiles,
		sensitive_hits: sensitiveHits,
		conflict_status: String(row.conflict_status ?? "unknown"),
		review_feedback: String(row.review_feedback ?? ""),
		verify_log: String(row.verify_log ?? ""),
		pre_merge_main_sha: String(row.pre_merge_main_sha ?? ""),
		merged_sha: String(row.merged_sha ?? ""),
		human_override: Boolean(row.human_override),
		claimed_by_pid: row.claimed_by_pid ? Number(row.claimed_by_pid) : null,
		// 审查命令仅在认领时按实际范围生成（claimNextRequest），列表与状态快照不做 Git/摘要探测。
		diff_cmd: "",
		created_at: Number(row.created_at ?? 0),
		updated_at: Number(row.updated_at ?? 0),
	};
}

export function reconcileStaleLocks(db: Database): number {
	const rows = db
		.query("SELECT id, status, claimed_by_pid, source_branch FROM merge_requests WHERE status IN ('REVIEWING','MERGING','VERIFYING') AND claimed_by_pid IS NOT NULL")
		.all() as Array<{ id: number; status: string; claimed_by_pid: number; source_branch: string }>;
	let recovered = 0;
	const ts = Date.now();
	for (const r of rows) {
		if (r.claimed_by_pid && !isPidAlive(r.claimed_by_pid)) {
			if (r.status === "REVIEWING") {
				db.query("UPDATE merge_requests SET status = 'QUEUED', claimed_by_pid = NULL, updated_at = ? WHERE id = ?").run(ts, r.id);
				logEvent(db, r.id, "system", "recover_stale_pid", r.status, "QUEUED", `原审校进程 PID ${r.claimed_by_pid} 已退出`);
				enqueueWake(db, "main", "", r.id, "review_ready", `[合入队列] 单据 #${r.id} (${r.source_branch}) 因前序审校进程退出已重新入队。`);
			} else {
				const note = `原合入/验证进程 PID ${r.claimed_by_pid} 在 ${r.status} 阶段退出，转人工核对主树状态`;
				db.query("UPDATE merge_requests SET status = 'BLOCKED_HUMAN', review_feedback = ?, claimed_by_pid = NULL, updated_at = ? WHERE id = ?").run(
					note,
					ts,
					r.id,
				);
				logEvent(db, r.id, "system", "recover_stale_pid", r.status, "BLOCKED_HUMAN", note);
			}
			recovered += 1;
		}
	}
	return recovered;
}

export function initQueue(cwd: string, verifyCmd?: string, targetBranch?: string): { paths: RepoPaths; meta: QueueMeta } {
	const paths = resolveRepoPaths(cwd);
	if (!paths) throw new Error(`目录不是有效的 Git 工作树: ${cwd}`);
	const worktrees = listGitWorktrees(cwd);
	let defaultTarget = targetBranch;
	if (!defaultTarget) {
		const branches = worktrees.map(w => w.branch);
		if (branches.includes("main")) defaultTarget = "main";
		else if (branches.includes("master")) defaultTarget = "master";
		else defaultTarget = worktrees[0]?.branch && worktrees[0].branch !== "(detached)" ? worktrees[0].branch : "main";
	}

	const db = openDb(paths.dbPath, true);
	try {
		const meta = withImmediateTx(db, () => {
			const curRows = db.query("SELECT key, value FROM queue_meta").all() as Array<{ key: string; value: string }>;
			const cur: Record<string, string> = {};
			for (const r of curRows) cur[r.key] = r.value;
			setMeta(db, {
				schema_version: SCHEMA_VERSION,
				paused: cur.paused ?? "0",
				pause_reason: cur.pause_reason ?? "",
				target_branch: targetBranch ?? cur.target_branch ?? defaultTarget!,
				verify_cmd: verifyCmd !== undefined ? verifyCmd : (cur.verify_cmd ?? ""),
				max_rounds: cur.max_rounds ?? "3",
				blocked_globs: cur.blocked_globs ?? JSON.stringify(DEFAULT_BLOCKED_GLOBS),
				merge_strategy: cur.merge_strategy ?? "ff-first",
			});
			const m = getMeta(db);
			const ts = Date.now();
			const stmt = db.query(
				"INSERT INTO peers(worktree_key, worktree_path, branch, role, head_sha, updated_at) VALUES(?, ?, ?, ?, ?, ?) " +
					"ON CONFLICT(worktree_key) DO UPDATE SET worktree_path = excluded.worktree_path, branch = excluded.branch, role = excluded.role, head_sha = excluded.head_sha",
			);
			for (const wt of worktrees) {
				stmt.run(wt.key, wt.path, wt.branch, wt.branch === m.target_branch ? "main" : "dev", wt.head_sha ?? "", ts);
			}
			logEvent(db, null, "human", "init", null, null, `初始化合入队列 (-> ${m.target_branch})`);
			return m;
		});
		fs.writeFileSync(
			paths.policyPath,
			JSON.stringify(
				{
					schema_version: 1,
					target_branch: meta.target_branch,
					verify_cmd: meta.verify_cmd,
					max_rounds: meta.max_rounds,
					merge_strategy: meta.merge_strategy,
					blocked_globs: meta.blocked_globs,
				},
				null,
				2,
			) + "\n",
			"utf-8",
		);
		return { paths, meta };
	} finally {
		db.close();
	}
}

export function updateHeartbeat(
	cwd: string,
	state: "idle" | "working" | "offline",
	sessionId?: string,
): { initialized: boolean; role?: "main" | "dev"; branch?: string; paused?: boolean } {
	const paths = resolveRepoPaths(cwd);
	if (!paths || !fs.existsSync(paths.dbPath)) return { initialized: false };
	const { branch, headSha, dirty } = currentBranchAndHead(paths.toplevel);
	const ternPane = process.env.TERN_PANE ? Number.parseInt(process.env.TERN_PANE, 10) || null : null;
	const db = openDb(paths.dbPath, false);
	try {
		return withImmediateTx(db, () => {
			const meta = getMeta(db);
			const role: "main" | "dev" = branch === meta.target_branch ? "main" : "dev";
			db.query(
				"INSERT INTO peers(worktree_key, worktree_path, branch, role, omp_pid, session_id, tern_pane, agent_state, head_sha, dirty, updated_at) " +
					"VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) " +
					"ON CONFLICT(worktree_key) DO UPDATE SET " +
					"worktree_path = excluded.worktree_path, branch = excluded.branch, role = excluded.role, " +
					"omp_pid = excluded.omp_pid, session_id = COALESCE(excluded.session_id, peers.session_id), " +
					"tern_pane = COALESCE(excluded.tern_pane, peers.tern_pane), agent_state = excluded.agent_state, " +
					"head_sha = excluded.head_sha, dirty = excluded.dirty, updated_at = excluded.updated_at",
			).run(
				worktreeKey(paths.toplevel),
				paths.toplevel,
				branch,
				role,
				state === "offline" ? null : process.pid,
				sessionId ?? null,
				ternPane,
				state,
				headSha,
				dirty ? 1 : 0,
				Date.now(),
			);
			return { initialized: true, role, branch, paused: meta.paused };
		});
	} finally {
		db.close();
	}
}

export function pollWakeAndPendingWork(cwd: string): {
	shouldWake: boolean;
	role?: "main" | "dev";
	prompt?: string;
} {
	const paths = resolveRepoPaths(cwd);
	if (!paths || !fs.existsSync(paths.dbPath)) return { shouldWake: false };
	const brRes = runGit(paths.toplevel, ["symbolic-ref", "--quiet", "--short", "HEAD"]);
	const branch = brRes.status === 0 ? brRes.stdout.trim() : "(detached)";
	const db = openDb(paths.dbPath, false);
	try {
		return withImmediateTx(db, () => {
			reconcileStaleLocks(db);
			const meta = getMeta(db);
			const role: "main" | "dev" = branch === meta.target_branch ? "main" : "dev";

			if (role === "main") {
				if (meta.paused) return { shouldWake: false, role };
				const busy = db
					.query("SELECT id FROM merge_requests WHERE status IN ('REVIEWING','MERGING','VERIFYING') LIMIT 1")
					.get() as { id: number } | null;
				if (busy) return { shouldWake: false, role };

				const signals = db
					.query("SELECT id, message FROM wake_signals WHERE consumed_at IS NULL AND target_role = 'main' ORDER BY id ASC LIMIT 5")
					.all() as Array<{ id: number; message: string }>;
				const ts = Date.now();
				for (const s of signals) {
					db.query("UPDATE wake_signals SET consumed_at = ? WHERE id = ?").run(ts, s.id);
				}

				const nextReq = db
					.query("SELECT id, source_branch, head_sha, status, round FROM merge_requests WHERE status IN ('APPROVED','QUEUED') ORDER BY CASE WHEN status='APPROVED' THEN 0 ELSE 1 END, created_at ASC, id ASC LIMIT 1")
					.get() as { id: number; source_branch: string; head_sha: string; status: string; round: number } | null;
				if (!nextReq) return { shouldWake: false, role };

				return {
					shouldWake: true,
					role,
					prompt:
						`[OMP 合入队列自动唤醒] 待处理单据 #${nextReq.id}（来源分支 \`${nextReq.source_branch}\`，提交 \`${nextReq.head_sha.slice(0, 7)}\`，当前状态 \`${nextReq.status}\`，第 ${nextReq.round} 轮）。\n` +
						`请按串行门禁流程执行：\n` +
						`1. 调用 \`merge_claim_next\` 原子认领该单据并获取代码审查差异命令；\n` +
						`2. 若状态为 \`REVIEWING\`，运行返回的 \`diff_cmd\` 审查代码变更，随后调用 \`merge_review_verdict\` 提交审校结论（通过为 \`approved\`，普通问题为 \`changes_requested\`，触碰高风险路径或需人工裁决为 \`blocked_human\`）；\n` +
						`3. 若状态为 \`APPROVED\`，确认主工作树无未提交修改后调用 \`merge_execute_local\` 合入本地分支，按配置的 \`verify_cmd\` 执行构建验证，最后调用 \`merge_finalize_verify\` 归档结果。严禁自动执行 \`git push\`。`,
				};
			}

			const devSignals = db
				.query("SELECT id, message FROM wake_signals WHERE consumed_at IS NULL AND target_role = 'dev' AND target_branch = ? ORDER BY id ASC LIMIT 5")
				.all(branch) as Array<{ id: number; message: string }>;
			if (devSignals.length === 0) return { shouldWake: false, role };
			const ts = Date.now();
			for (const s of devSignals) {
				db.query("UPDATE wake_signals SET consumed_at = ? WHERE id = ?").run(ts, s.id);
			}
			const combined = devSignals.map(s => s.message).join("\n\n");
			return {
				shouldWake: true,
				role,
				prompt: `${combined}\n\n请完成修复与自测、提交新的 Git Commit 后，调用 \`merge_submit\` 重新提单。`,
			};
		});
	} finally {
		db.close();
	}
}

export function submitMergeRequest(
	cwd: string,
	summary: string,
	testNotes: string,
): { duplicate: boolean; request: MergeRequestRecord; mainOmpPid: number | null } {
	let paths = resolveRepoPaths(cwd);
	if (!paths) throw new Error(`目录不是有效的 Git 工作树: ${cwd}`);
	if (!fs.existsSync(paths.dbPath)) {
		initQueue(cwd);
		paths = resolveRepoPaths(cwd)!;
	}
	const { branch, headSha, dirty } = currentBranchAndHead(paths.toplevel);
	if (branch === "(detached)" || !headSha) {
		throw new Error("当前处于游离 HEAD 状态，无法提单合入。");
	}
	if (dirty) {
		throw new Error("当前工作树存在未提交的跟踪文件修改，请先 git commit 后再调用 merge_submit / /merge-ready。");
	}

	const db = openDb(paths.dbPath, false);
	try {
		const meta = getMeta(db);
		if (branch === meta.target_branch) {
			throw new Error(`当前已在目标集成分支 ${meta.target_branch}，请在并行开发分支工作树提单。`);
		}
		const ahead = runGit(paths.toplevel, ["rev-list", "--count", `${meta.target_branch}..${headSha}`]);
		const aheadCnt = ahead.status === 0 ? Number.parseInt(ahead.stdout.trim() || "0", 10) : 0;
		if (aheadCnt <= 0) {
			throw new Error(`分支 ${branch} (${headSha.slice(0, 7)}) 相比 ${meta.target_branch} 没有新提交。`);
		}

		const { baseSha, files: changedFiles } = computeChangedFiles(paths.toplevel, meta.target_branch, headSha);
		const conflict = checkMergeConflict(paths.toplevel, meta.target_branch, headSha);
		const sensitiveHits = matchSensitiveFiles(changedFiles, meta.blocked_globs);

		return withImmediateTx(db, () => {
			const sameSha = db
				.query(
					"SELECT * FROM merge_requests WHERE source_branch = ? AND head_sha = ? AND status IN ('QUEUED','REVIEWING','BLOCKED_HUMAN','APPROVED','MERGING','VERIFYING') ORDER BY id DESC LIMIT 1",
				)
				.get(branch, headSha) as any;
			if (sameSha) {
				return { duplicate: true, request: mapRequestRow(sameSha), mainOmpPid: null };
			}

			const prevRows = db
				.query("SELECT id, status, round FROM merge_requests WHERE source_branch = ? AND status IN ('QUEUED','CHANGES_REQUESTED','BLOCKED_HUMAN','APPROVED') ORDER BY id DESC")
				.all(branch) as Array<{ id: number; status: string; round: number }>;
			let nextRound = 1;
			const ts = Date.now();
			// Clear any unconsumed dev rework wake signals so IRC + SQLite dual-channel never double-fires after rework is submitted
			db.query("UPDATE wake_signals SET consumed_at = ? WHERE consumed_at IS NULL AND target_role = 'dev' AND target_branch = ?").run(ts, branch);
			for (const pr of prevRows) {
				nextRound = Math.max(nextRound, pr.status === "CHANGES_REQUESTED" ? pr.round + 1 : pr.round);
				db.query("UPDATE merge_requests SET status = 'SUPERSEDED', updated_at = ? WHERE id = ?").run(ts, pr.id);
				logEvent(db, pr.id, `dev:${branch}`, "supersede", pr.status, "SUPERSEDED", `被新提交 ${headSha.slice(0, 7)} 取代`);
			}

			let initialStatus: MergeStatus = "QUEUED";
			let feedback = "";
			if (sensitiveHits.length > 0) {
				initialStatus = "BLOCKED_HUMAN";
				feedback = `命中敏感路径保护 (${sensitiveHits.slice(0, 5).join(", ")})，需人工确认放行。`;
			} else if (nextRound > meta.max_rounds) {
				initialStatus = "BLOCKED_HUMAN";
				feedback = `当前为第 ${nextRound} 轮提单，超过自动审校轮次上限 (${meta.max_rounds})，需人工介入裁决。`;
			} else if (conflict.status === "conflict") {
				feedback = `三方预检存在冲突文件: ${conflict.files.slice(0, 6).join(", ")}`;
			}

			const ins = db
				.query(
					"INSERT INTO merge_requests(source_branch, source_worktree, target_branch, head_sha, base_sha, status, round, max_rounds, summary, test_notes, changed_files_json, sensitive_hits_json, conflict_status, review_feedback, created_at, updated_at) " +
						"VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
				)
				.run(
					branch,
					paths!.toplevel,
					meta.target_branch,
					headSha,
					baseSha,
					initialStatus,
					nextRound,
					meta.max_rounds,
					summary.trim(),
					testNotes.trim(),
					JSON.stringify(changedFiles),
					JSON.stringify(sensitiveHits),
					conflict.status,
					feedback,
					ts,
					ts,
				);
			const reqId = Number(ins.lastInsertRowid);
			logEvent(db, reqId, `dev:${branch}`, "submit", null, initialStatus, `提单 ${headSha.slice(0, 7)} (第 ${nextRound} 轮, ${changedFiles.length} 个文件)`);
			if (initialStatus === "QUEUED") {
				enqueueWake(
					db,
					"main",
					meta.target_branch,
					reqId,
					"review_ready",
					`[合入队列] 单据 #${reqId} 来自 ${branch} (${headSha.slice(0, 7)}，第 ${nextRound} 轮) 已入队待审。`,
				);
			}
			const mainPeer = db.query("SELECT omp_pid FROM peers WHERE role = 'main' ORDER BY updated_at DESC LIMIT 1").get() as { omp_pid: number | null } | null;
			const mainPid = mainPeer?.omp_pid && isPidAlive(mainPeer.omp_pid) ? Number(mainPeer.omp_pid) : null;
			const created = db.query("SELECT * FROM merge_requests WHERE id = ?").get(reqId);
			return { duplicate: false, request: mapRequestRow(created), mainOmpPid: mainPid };
		});
	} finally {
		db.close();
	}
}

export function claimNextRequest(cwd: string, force = false): {
	claimed: boolean;
	reason?: string;
	request?: MergeRequestRecord;
	meta?: QueueMeta;
} {
	const paths = resolveRepoPaths(cwd);
	if (!paths) throw new Error(`目录不是有效的 Git 工作树: ${cwd}`);
	const db = openDb(paths.dbPath, false);
	try {
		return withImmediateTx(db, () => {
			reconcileStaleLocks(db);
			const meta = getMeta(db);
			if (meta.paused && !force) return { claimed: false, reason: `队列已暂停 ${meta.pause_reason}`.trim() };

			const busy = db.query("SELECT id, status FROM merge_requests WHERE status IN ('REVIEWING','MERGING','VERIFYING') LIMIT 1").get() as any;
			if (busy) return { claimed: false, reason: `单据 #${busy.id} 正处于 ${busy.status} 阶段` };

			const ts = Date.now();
			db.query("UPDATE wake_signals SET consumed_at = ? WHERE consumed_at IS NULL AND target_role = 'main'").run(ts);

			const row = db
				.query("SELECT * FROM merge_requests WHERE status IN ('APPROVED','QUEUED') ORDER BY CASE WHEN status='APPROVED' THEN 0 ELSE 1 END, created_at ASC, id ASC LIMIT 1")
				.get() as any;
			if (!row) return { claimed: false, reason: "队列为空" };

			const reqId = Number(row.id);
			const conflict = checkMergeConflict(paths.toplevel, row.target_branch, row.head_sha);
			const { baseSha, files: changedFiles } = computeChangedFiles(paths.toplevel, row.target_branch, row.head_sha);
			const sensitiveHits = matchSensitiveFiles(changedFiles, meta.blocked_globs);

			if (conflict.status === "conflict") {
				const fb = `与当前 ${row.target_branch} 存在三方合并冲突 (${conflict.files.slice(0, 6).join(", ")})，请在 ${row.source_branch} rebase 后重提。`;
				const nextSt: MergeStatus = Number(row.round) >= Number(row.max_rounds) ? "BLOCKED_HUMAN" : "CHANGES_REQUESTED";
				db.query("UPDATE merge_requests SET status = ?, base_sha = ?, conflict_status = 'conflict', changed_files_json = ?, review_feedback = ?, claimed_by_pid = NULL, updated_at = ? WHERE id = ?").run(
					nextSt,
					baseSha,
					JSON.stringify(changedFiles),
					fb,
					ts,
					reqId,
				);
				logEvent(db, reqId, "main", "conflict_precheck_failed", row.status, nextSt, fb);
				if (nextSt === "CHANGES_REQUESTED") {
					enqueueWake(db, "dev", row.source_branch, reqId, "changes_requested", `[合入队列] 单据 #${reqId} 冲突打回：${fb}`);
				}
				return { claimed: false, reason: fb, request: mapRequestRow(db.query("SELECT * FROM merge_requests WHERE id = ?").get(reqId)) };
			}

			if (sensitiveHits.length > 0 && !row.human_override) {
				const fb = `命中敏感路径保护 (${sensitiveHits.slice(0, 5).join(", ")})，已挂起等待人工放行。`;
				db.query("UPDATE merge_requests SET status = 'BLOCKED_HUMAN', base_sha = ?, conflict_status = 'clean', sensitive_hits_json = ?, review_feedback = ?, claimed_by_pid = NULL, updated_at = ? WHERE id = ?").run(
					baseSha,
					JSON.stringify(sensitiveHits),
					fb,
					ts,
					reqId,
				);
				logEvent(db, reqId, "main", "sensitive_path_blocked", row.status, "BLOCKED_HUMAN", fb);
				return { claimed: false, reason: fb, request: mapRequestRow(db.query("SELECT * FROM merge_requests WHERE id = ?").get(reqId)) };
			}

			const newSt: MergeStatus = row.status === "APPROVED" ? "APPROVED" : "REVIEWING";
			db.query("UPDATE merge_requests SET status = ?, base_sha = ?, conflict_status = 'clean', changed_files_json = ?, claimed_by_pid = ?, updated_at = ? WHERE id = ?").run(
				newSt,
				baseSha,
				JSON.stringify(changedFiles),
				process.pid,
				ts,
				reqId,
			);
			logEvent(db, reqId, "main", "claim", row.status, newSt, `PID ${process.pid} 认领处理`);
			const claimedRequest = mapRequestRow(db.query("SELECT * FROM merge_requests WHERE id = ?").get(reqId));
			if (newSt === "REVIEWING") {
				const plan = buildReviewPlan(paths.toplevel, baseSha, claimedRequest.head_sha, changedFiles);
				claimedRequest.diff_cmd = plan.cmd;
				claimedRequest.diff_review = plan;
			}
			return { claimed: true, request: claimedRequest, meta };
		});
	} finally {
		db.close();
	}
}

function requireReadableReview(cwd: string, row: MergeRequestRecord): void {
	const cfg = resolveExtensionConfig(process.env);
	if (!cfg.ok) {
		throw new Error(`外部审查扩展配置无效（${cfg.message}），禁止 approved；请转 blocked_human。`);
	}
	if (!cfg.reviewProvider) return;
	const [exe, ...prefixArgs] = cfg.reviewProvider;
	const output = spawnSync(exe!, [...prefixArgs, "verify", "--cwd", cwd, "--base", row.base_sha, "--head", row.head_sha], {
		cwd,
		encoding: "utf-8",
		timeout: 120_000,
		maxBuffer: 16 << 20,
	});
	if (output.error) {
		throw new Error(`外部审查扩展校验启动失败（${errMessage(output.error)}），禁止 approved；请转 blocked_human。`);
	}
	let data: JsonObject | null = null;
	try {
		data = asObject(JSON.parse((output.stdout ?? "").toString().replace(/^\uFEFF/, "")));
	} catch {}
	if (output.status !== 0 || !data || data.ok !== true) {
		const err =
			(typeof data?.error === "string" && data.error.trim()) ||
			(typeof data?.message === "string" && data.message.trim()) ||
			(output.stderr ?? "").toString().trim() ||
			"外部审查扩展未通过可读性核验，禁止 approved；请转 blocked_human。";
		throw new Error(err);
	}
}

export function recordVerdict(
	cwd: string,
	requestId: number,
	verdict: "approved" | "changes_requested" | "blocked_human",
	feedback: string,
): { request: MergeRequestRecord; devOmpPid: number | null } {
	const paths = resolveRepoPaths(cwd);
	if (!paths) throw new Error(`目录不是有效的 Git 工作树: ${cwd}`);
	const db = openDb(paths.dbPath, false);
	try {
		let candidate: MergeRequestRecord | undefined;
		if (verdict === "approved") {
			const row = db.query("SELECT * FROM merge_requests WHERE id = ?").get(requestId);
			if (!row) throw new Error("未找到合入单据 #" + requestId);
			candidate = mapRequestRow(row);
			requireReadableReview(paths.toplevel, candidate);
		}
		return withImmediateTx(db, () => {
			const row = db.query("SELECT * FROM merge_requests WHERE id = ?").get(requestId) as any;
			if (!row) throw new Error(`未找到单据 #${requestId}`);
			if (!["REVIEWING", "QUEUED", "BLOCKED_HUMAN"].includes(row.status)) {
				throw new Error(`单据 #${requestId} 当前状态为 ${row.status}，无法提交审校结论。`);
			}
			let fb = feedback.trim();
			let nextSt: MergeStatus;
			if (verdict === "approved") {
				if (candidate?.base_sha !== row.base_sha || candidate?.head_sha !== row.head_sha) throw new Error("审查范围已变化，请重新认领。");
				nextSt = "APPROVED";
			} else if (verdict === "blocked_human") nextSt = "BLOCKED_HUMAN";
			else {
				if (Number(row.round) >= Number(row.max_rounds)) {
					nextSt = "BLOCKED_HUMAN";
					fb = `[已达最大打回轮次 ${row.round}/${row.max_rounds}，转人工介入] ${fb}`.trim();
				} else {
					nextSt = "CHANGES_REQUESTED";
				}
			}

			db.query("UPDATE merge_requests SET status = ?, review_feedback = ?, updated_at = ? WHERE id = ?").run(nextSt, fb, Date.now(), requestId);
			logEvent(db, requestId, "main", `verdict:${verdict}`, row.status, nextSt, fb.slice(0, 240));

			let devPid: number | null = null;
			if (nextSt === "CHANGES_REQUESTED") {
				enqueueWake(
					db,
					"dev",
					row.source_branch,
					requestId,
					"changes_requested",
					`[合入队列] 单据 #${requestId} (${String(row.head_sha).slice(0, 7)}，第 ${row.round} 轮) 审校未通过，请按反馈修复并提交新 Commit：\n${fb}`,
				);
				const peer = db.query("SELECT omp_pid FROM peers WHERE branch = ? ORDER BY updated_at DESC LIMIT 1").get(row.source_branch) as { omp_pid: number | null } | null;
				if (peer?.omp_pid && isPidAlive(peer.omp_pid)) devPid = Number(peer.omp_pid);
			}
			return {
				request: mapRequestRow(db.query("SELECT * FROM merge_requests WHERE id = ?").get(requestId)),
				devOmpPid: devPid,
			};
		});
	} finally {
		db.close();
	}
}

export function executeLocalMerge(cwd: string, requestId: number): {
	ok: boolean;
	verifyCmd: string;
	request: MergeRequestRecord;
	error?: string;
} {
	const paths = resolveRepoPaths(cwd);
	if (!paths) throw new Error(`目录不是有效的 Git 工作树: ${cwd}`);
	const { branch, headSha: mainHeadSha, dirty } = currentBranchAndHead(paths.toplevel);

	let row: any;
	let meta: QueueMeta;
	{
		const db = openDb(paths.dbPath, false);
		try {
			meta = getMeta(db);
			if (branch !== meta.target_branch) {
				throw new Error(`必须在集成分支 ${meta.target_branch} 工作树执行合入（当前为 ${branch}）。`);
			}
			if (dirty) {
				throw new Error(`主工作树 ${paths.toplevel} 存在未提交修改，拒绝自动合入以保护现场。`);
			}
			row = withImmediateTx(db, () => {
				const r = db.query("SELECT * FROM merge_requests WHERE id = ?").get(requestId) as any;
				if (!r) throw new Error(`未找到单据 #${requestId}`);
				if (!["APPROVED", "REVIEWING"].includes(r.status)) {
					throw new Error(`单据 #${requestId} 状态为 ${r.status}，须先通过审校 (APPROVED) 才能合入。`);
				}
				db.query("UPDATE merge_requests SET status = 'MERGING', pre_merge_main_sha = ?, claimed_by_pid = ?, updated_at = ? WHERE id = ?").run(
					mainHeadSha,
					process.pid,
					Date.now(),
					requestId,
				);
				logEvent(db, requestId, "main", "begin_merge", r.status, "MERGING", `基线 ${mainHeadSha.slice(0, 7)} <- ${String(r.head_sha).slice(0, 7)}`);
				return r;
			});
		} finally {
			db.close();
		}
	}

	let mergeOk = false;
	let mergeErr = "";
	const headSha = String(row.head_sha);
	if (meta.merge_strategy === "ff-first" || meta.merge_strategy === "ff-only") {
		const ff = runGit(paths.toplevel, ["merge", "--ff-only", headSha], 30_000);
		if (ff.status === 0) mergeOk = true;
		else if (meta.merge_strategy === "ff-only") mergeErr = ff.stderr.trim() || ff.stdout.trim();
	}
	if (!mergeOk && (meta.merge_strategy === "ff-first" || meta.merge_strategy === "no-ff")) {
		const msg = `Merge branch '${row.source_branch}' (${headSha.slice(0, 7)}) via omp-merge #${requestId}`;
		const noff = runGit(paths.toplevel, ["merge", "--no-ff", "-m", msg, headSha], 30_000);
		if (noff.status === 0) mergeOk = true;
		else {
			mergeErr = noff.stderr.trim() || noff.stdout.trim();
			runGit(paths.toplevel, ["merge", "--abort"], 15_000);
		}
	}

	const db = openDb(paths.dbPath, false);
	try {
		return withImmediateTx(db, () => {
			const ts = Date.now();
			if (!mergeOk) {
				const nextSt: MergeStatus = Number(row.round) >= Number(row.max_rounds) ? "BLOCKED_HUMAN" : "CHANGES_REQUESTED";
				const fb = `本地 git merge 冲突或失败，已自动 abort 恢复主树：${mergeErr}`;
				db.query("UPDATE merge_requests SET status = ?, review_feedback = ?, claimed_by_pid = NULL, updated_at = ? WHERE id = ?").run(nextSt, fb, ts, requestId);
				logEvent(db, requestId, "main", "merge_failed", "MERGING", nextSt, fb.slice(0, 240));
				if (nextSt === "CHANGES_REQUESTED") {
					enqueueWake(db, "dev", row.source_branch, requestId, "changes_requested", `[合入队列] 单据 #${requestId} 合入失败：${fb}`);
				}
				return {
					ok: false,
					verifyCmd: meta.verify_cmd,
					error: fb,
					request: mapRequestRow(db.query("SELECT * FROM merge_requests WHERE id = ?").get(requestId)),
				};
			}

			const { headSha: mergedHead } = currentBranchAndHead(paths.toplevel);
			const verifyCmd = meta.verify_cmd.trim();
			if (!verifyCmd) {
				db.query("UPDATE merge_requests SET status = 'MERGED', merged_sha = ?, verify_log = '未配置门禁命令，已完成本地合入', claimed_by_pid = NULL, updated_at = ? WHERE id = ?").run(
					mergedHead,
					ts,
					requestId,
				);
				logEvent(db, requestId, "main", "merged_no_verify", "MERGING", "MERGED", `合入提交 ${mergedHead.slice(0, 7)}`);
			} else {
				db.query("UPDATE merge_requests SET status = 'VERIFYING', merged_sha = ?, updated_at = ? WHERE id = ?").run(mergedHead, ts, requestId);
				logEvent(db, requestId, "main", "enter_verifying", "MERGING", "VERIFYING", verifyCmd);
			}
			return {
				ok: true,
				verifyCmd,
				request: mapRequestRow(db.query("SELECT * FROM merge_requests WHERE id = ?").get(requestId)),
			};
		});
	} finally {
		db.close();
	}
}

export function finalizeVerification(
	cwd: string,
	requestId: number,
	passed: boolean,
	logText: string,
): { request: MergeRequestRecord; rollbackNote: string; devOmpPid: number | null } {
	const paths = resolveRepoPaths(cwd);
	if (!paths) throw new Error(`目录不是有效的 Git 工作树: ${cwd}`);
	let row: any;
	{
		const db = openDb(paths.dbPath, false);
		try {
			row = db.query("SELECT * FROM merge_requests WHERE id = ?").get(requestId);
			if (!row) throw new Error(`未找到单据 #${requestId}`);
			if (!["VERIFYING", "MERGING"].includes(row.status)) {
				throw new Error(`单据 #${requestId} 当前状态为 ${row.status}，不在 VERIFYING 阶段。`);
			}
		} finally {
			db.close();
		}
	}

	let rollbackNote = "";
	if (!passed) {
		const preSha = String(row.pre_merge_main_sha ?? "").trim();
		const expectedMerged = String(row.merged_sha ?? "").trim();
		const { headSha: curHead, dirty } = currentBranchAndHead(paths.toplevel);
		if (preSha && !dirty && (!expectedMerged || curHead === expectedMerged)) {
			const rb = runGit(paths.toplevel, ["reset", "--keep", preSha], 20_000);
			rollbackNote =
				rb.status === 0
					? `主树已安全回滚至合入前基线 ${preSha.slice(0, 7)}。`
					: `尝试回滚至 ${preSha.slice(0, 7)} 失败 (${rb.stderr.trim()})，请人工核查主树。`;
		} else {
			rollbackNote = "主树在验证期间出现额外提交或未提交改动，未执行自动 reset，请人工核查。";
		}
	}

	const db = openDb(paths.dbPath, false);
	try {
		return withImmediateTx(db, () => {
			const ts = Date.now();
			let devPid: number | null = null;
			if (passed) {
				const { headSha: curHead } = currentBranchAndHead(paths.toplevel);
				db.query("UPDATE merge_requests SET status = 'MERGED', merged_sha = ?, verify_log = ?, claimed_by_pid = NULL, updated_at = ? WHERE id = ?").run(
					curHead,
					logText.trim() || "门禁验证通过 (0 errors)",
					ts,
					requestId,
				);
				logEvent(db, requestId, "main", "verify_passed", row.status, "MERGED", `本地合入完成 (${curHead.slice(0, 7)})，待人工 git push`);
			} else {
				const fullFb = `门禁构建验证失败。${rollbackNote}\n${logText.trim()}`.trim();
				const unsafeRollback = rollbackNote.includes("未执行自动 reset") || rollbackNote.includes("失败 (");
				const nextSt: MergeStatus = unsafeRollback || Number(row.round) >= Number(row.max_rounds) ? "BLOCKED_HUMAN" : "CHANGES_REQUESTED";
				if (unsafeRollback) {
					setMeta(db, { paused: "1", pause_reason: `单据 #${requestId} 主树自动回滚未执行，已暂停队列保护现场` });
				}
				db.query("UPDATE merge_requests SET status = ?, review_feedback = ?, verify_log = ?, claimed_by_pid = NULL, updated_at = ? WHERE id = ?").run(
					nextSt,
					fullFb,
					logText.trim(),
					ts,
					requestId,
				);
				logEvent(db, requestId, "main", "verify_failed", row.status, nextSt, rollbackNote);
				if (nextSt === "CHANGES_REQUESTED") {
					enqueueWake(
						db,
						"dev",
						row.source_branch,
						requestId,
						"verify_failed",
						`[合入队列] 单据 #${requestId} (${String(row.head_sha).slice(0, 7)}) 在主分支门禁构建失败，主树已回滚，请修复后重提：\n${fullFb}`,
					);
					const peer = db.query("SELECT omp_pid FROM peers WHERE branch = ? ORDER BY updated_at DESC LIMIT 1").get(row.source_branch) as { omp_pid: number | null } | null;
					if (peer?.omp_pid && isPidAlive(peer.omp_pid)) devPid = Number(peer.omp_pid);
				}
			}
			return {
				request: mapRequestRow(db.query("SELECT * FROM merge_requests WHERE id = ?").get(requestId)),
				rollbackNote,
				devOmpPid: devPid,
			};
		});
	} finally {
		db.close();
	}
}

export function getQueueSummary(cwd: string): {
	initialized: boolean;
	meta?: QueueMeta;
	requests: MergeRequestRecord[];
	peers: any[];
} {
	const paths = resolveRepoPaths(cwd);
	if (!paths || !fs.existsSync(paths.dbPath)) {
		return { initialized: false, requests: [], peers: [] };
	}
	const db = openDb(paths.dbPath, false);
	try {
		withImmediateTx(db, () => reconcileStaleLocks(db));
		const meta = getMeta(db);
		const reqRows = db
			.query(
				"SELECT * FROM merge_requests ORDER BY CASE WHEN status IN ('BLOCKED_HUMAN','VERIFYING','MERGING','REVIEWING','APPROVED','QUEUED','CHANGES_REQUESTED') THEN 0 ELSE 1 END, id DESC LIMIT 30",
			)
			.all() as any[];
		const peers = db.query("SELECT * FROM peers ORDER BY role DESC, branch ASC").all() as any[];
		return {
			initialized: true,
			meta,
			requests: reqRows.map(mapRequestRow),
			peers: peers.map(p => ({
				...p,
				online: p.omp_pid ? isPidAlive(Number(p.omp_pid)) : false,
			})),
		};
	} finally {
		db.close();
	}
}

export function setPausedState(cwd: string, paused: boolean, reason = ""): QueueMeta {
	const paths = resolveRepoPaths(cwd);
	if (!paths) throw new Error(`目录不是有效的 Git 工作树: ${cwd}`);
	const db = openDb(paths.dbPath, false);
	try {
		return withImmediateTx(db, () => {
			setMeta(db, { paused: paused ? "1" : "0", pause_reason: paused ? reason : "" });
			logEvent(db, null, "human", paused ? "pause" : "resume", null, null, reason);
			return getMeta(db);
		});
	} finally {
		db.close();
	}
}

export function humanGateOverride(cwd: string, requestId: number, action: "approve" | "reject", note = ""): MergeRequestRecord {
	const paths = resolveRepoPaths(cwd);
	if (!paths) throw new Error(`目录不是有效的 Git 工作树: ${cwd}`);
	const db = openDb(paths.dbPath, false);
	try {
		return withImmediateTx(db, () => {
			const row = db.query("SELECT * FROM merge_requests WHERE id = ?").get(requestId) as any;
			if (!row) throw new Error(`未找到单据 #${requestId}`);
			const ts = Date.now();
			if (action === "approve") {
				db.query("UPDATE merge_requests SET status = 'QUEUED', human_override = 1, claimed_by_pid = NULL, updated_at = ? WHERE id = ?").run(ts, requestId);
				logEvent(db, requestId, "human", "approve", row.status, "QUEUED", note || "人工放行");
				enqueueWake(db, "main", row.target_branch, requestId, "human_approved", `[合入队列] 单据 #${requestId} 已被人工放行，请继续处理。`);
			} else {
				db.query("UPDATE merge_requests SET status = 'REJECTED', claimed_by_pid = NULL, review_feedback = ?, updated_at = ? WHERE id = ?").run(
					note || "人工驳回单据",
					ts,
					requestId,
				);
				logEvent(db, requestId, "human", "reject", row.status, "REJECTED", note || "人工驳回");
				enqueueWake(db, "dev", row.source_branch, requestId, "human_rejected", `[合入队列] 单据 #${requestId} 已被人工驳回：${note || "请核查"}`);
			}
			return mapRequestRow(db.query("SELECT * FROM merge_requests WHERE id = ?").get(requestId));
		});
	} finally {
		db.close();
	}
}

export function issueReworkOrder(
	cwd: string,
	sourceBranch: string,
	feedback: string,
): { request: MergeRequestRecord; devOmpPid: number | null } {
	let paths = resolveRepoPaths(cwd);
	if (!paths) throw new Error(`目录不是有效的 Git 工作树: ${cwd}`);
	if (!fs.existsSync(paths.dbPath)) {
		initQueue(cwd);
		paths = resolveRepoPaths(cwd)!;
	}
	const targetBr = sourceBranch.trim();
	const fb = feedback.trim();
	if (!targetBr || !fb) throw new Error("下发返工单须提供目标开发分支名与具体返工说明。");

	const worktrees = listGitWorktrees(cwd);
	const wt = worktrees.find(w => w.branch === targetBr);
	if (!wt) {
		throw new Error(`未找到分支 ${targetBr} 对应的工作树（当前工作树分支: ${worktrees.map(w => w.branch).join(", ")}）。`);
	}

	const db = openDb(paths.dbPath, false);
	try {
		const meta = getMeta(db);
		if (targetBr === meta.target_branch) {
			throw new Error(`不能向集成分支 ${meta.target_branch} 自身下发返工单。`);
		}
		const headSha = wt.head_sha || currentBranchAndHead(wt.path).headSha;
		const { baseSha, files: changedFiles } = computeChangedFiles(paths.toplevel, meta.target_branch, headSha);

		return withImmediateTx(db, () => {
			const ts = Date.now();
			const existing = db
				.query(
					"SELECT * FROM merge_requests WHERE source_branch = ? AND status IN ('REVIEWING','QUEUED','APPROVED','CHANGES_REQUESTED','BLOCKED_HUMAN') ORDER BY id DESC LIMIT 1",
				)
				.get(targetBr) as any;

			let reqId: number;
			let roundNum = 1;
			let nextSt: MergeStatus = "CHANGES_REQUESTED";
			let finalFb = fb;

			if (existing) {
				reqId = Number(existing.id);
				const prevRound = Number(existing.round ?? 1);
				roundNum = existing.status === "CHANGES_REQUESTED" && existing.head_sha !== headSha ? prevRound + 1 : prevRound;
				if (roundNum >= Number(existing.max_rounds ?? meta.max_rounds)) {
					nextSt = "BLOCKED_HUMAN";
					finalFb = `[已达最大打回轮次 ${roundNum}/${existing.max_rounds}，转人工介入] ${fb}`;
				}
				db.query(
					"UPDATE merge_requests SET status = ?, head_sha = ?, base_sha = ?, round = ?, changed_files_json = ?, review_feedback = ?, claimed_by_pid = NULL, updated_at = ? WHERE id = ?",
				).run(nextSt, headSha, baseSha, roundNum, JSON.stringify(changedFiles), finalFb, ts, reqId);
				logEvent(db, reqId, "main", "issue_rework", existing.status, nextSt, finalFb.slice(0, 240));
			} else {
				const ins = db
					.query(
						"INSERT INTO merge_requests(source_branch, source_worktree, target_branch, head_sha, base_sha, status, round, max_rounds, summary, test_notes, changed_files_json, sensitive_hits_json, conflict_status, review_feedback, created_at, updated_at) " +
							"VALUES(?, ?, ?, ?, ?, 'CHANGES_REQUESTED', 1, ?, '主分支主动下发返工单', '', ?, '[]', 'unknown', ?, ?, ?)",
					)
					.run(targetBr, wt.path, meta.target_branch, headSha, baseSha, meta.max_rounds, JSON.stringify(changedFiles), finalFb, ts, ts);
				reqId = Number(ins.lastInsertRowid);
				logEvent(db, reqId, "main", "issue_rework", null, "CHANGES_REQUESTED", finalFb.slice(0, 240));
			}

			if (nextSt === "CHANGES_REQUESTED") {
				enqueueWake(
					db,
					"dev",
					targetBr,
					reqId,
					"changes_requested",
					`[主分支返工单 #${reqId}] 针对分支 ${targetBr} (${headSha.slice(0, 7)}，第 ${roundNum} 轮) 的返工要求：\n${finalFb}`,
				);
			}
			const peer = db.query("SELECT omp_pid FROM peers WHERE branch = ? ORDER BY updated_at DESC LIMIT 1").get(targetBr) as { omp_pid: number | null } | null;
			const devPid = peer?.omp_pid && isPidAlive(peer.omp_pid) ? Number(peer.omp_pid) : null;
			return {
				request: mapRequestRow(db.query("SELECT * FROM merge_requests WHERE id = ?").get(reqId)),
				devOmpPid: devPid,
			};
		});
	} finally {
		db.close();
	}
}
