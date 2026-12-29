import { Database } from "bun:sqlite";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

export const SCHEMA_VERSION = "2";
export const EMPTY_TREE_OID = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";
export const DEFAULT_TODO_FILE = "TODO.md";
export const DEFAULT_TODO_COOLDOWN_SEC = 20;
export const DEFAULT_STALE_LOCK_TTL_SEC = 1800;
export const DEFAULT_BLOCKED_GLOBS = [
	"*security*",
	"*secrets*",
	"*auth*",
	"*safety*",
	"*interlock*",
];
export const DEFAULT_TODO_COLUMN_ALIASES: Record<string, string[]> = {
	todo: ["待做", "待办", "todo", "to do", "ready"],
	in_progress: ["进行中", "处理中", "in progress", "doing"],
	in_review: ["审校中", "待审校", "审核中", "in review", "review"],
	done: ["已完成", "完成", "done", "completed"],
};
const BUSY_SQL = "SELECT id, status FROM merge_requests WHERE status IN ('REVIEWING','MERGING','VERIFYING') LIMIT 1";
const NEXT_SQL = "SELECT * FROM merge_requests WHERE status IN ('APPROVED','QUEUED') ORDER BY CASE WHEN status='APPROVED' THEN 0 ELSE 1 END, created_at ASC, id ASC LIMIT 1";
const TERMINAL_STATUSES: ReadonlyArray<MergeStatus> = ["MERGED", "SUPERSEDED", "REJECTED"];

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

export type JudgePolicy = "strict" | "tiered";
export type JudgeDecision = { approved: boolean; reason: string; followup?: "changes_requested" | "supplement" };

export interface QueueMeta {
	schema_version: string;
	paused: boolean;
	pause_reason: string;
	target_branch: string;
	verify_cmd: string;
	max_rounds: number;
	blocked_globs: string[];
	judge_model: string;
	judge_policy: JudgePolicy;
	member_agent: "omp" | "agy";
	member_fast: "on" | "off" | "";
	merge_strategy: "ff-first" | "no-ff" | "ff-only";
	todo_auto_dispatch: boolean;
	todo_cooldown_sec: number;
	todo_file: string;
	todo_columns: Record<string, string[]>;
	stale_lock_ttl_sec: number;
	updated_at: number;
}

export interface QueueConfigPatch {
	target_branch?: string;
	verify_cmd?: string;
	max_rounds?: number;
	blocked_globs?: string[];
	judge_model?: string;
	judge_policy?: JudgePolicy;
	member_agent?: "omp" | "agy";
	member_fast?: "on" | "off";
	merge_strategy?: "ff-first" | "no-ff" | "ff-only";
	todo_auto_dispatch?: boolean;
	todo_cooldown_sec?: number;
	todo_file?: string;
	todo_columns?: Record<string, string[]>;
	stale_lock_ttl_sec?: number;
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
	todo_task_id: number | null;
	diff_cmd: string;
	diff_review?: ReviewPlan;
	review_guidance?: string;
	created_at: number;
	updated_at: number;
}

export interface TodoTaskRecord {
	id: number;
	title: string;
	body: string;
	status: string;
	source_column: string;
	assigned_branch: string;
	assigned_worktree: string;
	merge_request_id: number | null;
	merge_request?: Pick<MergeRequestRecord, "id" | "status" | "source_branch" | "source_worktree" | "base_sha" | "head_sha">;
	card_fingerprint?: string;
	origin: string;
	note: string;
	board_dirty: boolean;
	created_at: number;
	updated_at: number;
	completed_at: number;
}

export interface TodoUntrackedCard {
	line_no: number;
	title: string;
	body: string;
	column: string;
	fingerprint: string;
}

export interface TodoEligibleWorktree {
	branch: string;
	worktree_path: string;
	omp_pid: number | null;
}

export interface TodoStatusResult {
	ok: boolean;
	initialized: boolean;
	exists: boolean;
	todo_file: string;
	tracked_warning: string;
	auto_dispatch: boolean;
	cooldown_sec: number;
	counts: {
		pending: number;
		in_progress: number;
		in_review: number;
		blocked: number;
		done: number;
		untracked: number;
	};
	progress: Omit<TodoStatusResult["counts"], "untracked">;
	tasks: TodoTaskRecord[];
	untracked_cards: TodoUntrackedCard[];
	manual_cards: Array<TodoUntrackedCard & { column: "in_progress" | "in_review" | "done" }>;
	eligible_worktrees: TodoEligibleWorktree[];
	peers: Array<Record<string, any>>;
	board_columns: Array<{ heading: string; role: string | null; line_no: number; card_count: number }>;
}

export interface TodoSyncResult extends TodoStatusResult {
	sync: {
		created: boolean;
		updated_cards: number;
		human_done: number[];
		human_deleted: number[];
	};
}

export interface TodoAddResult {
	ok: boolean;
	task: TodoTaskRecord;
	dev_omp_pid: number | null;
	wake_prompt?: string;
}

export interface TodoAssignResult {
	ok: boolean;
	task: TodoTaskRecord;
	dev_omp_pid: number | null;
	wake_prompt?: string;
}

export interface TodoUnbindResult {
	ok: boolean;
	task: TodoTaskRecord;
}

export interface TodoAutoResult {
	ok: boolean;
	auto_dispatch: boolean;
	cooldown_sec: number;
	meta: QueueMeta;
}

export interface PollWakeResult {
	shouldWake: boolean;
	role?: "main" | "dev";
	branch?: string;
	prompt?: string;
	kind?: "merge" | "rework" | "task_assigned" | "human_rejected" | "todo_dispatch" | "member_needed";
	signalId?: number;
	signalIds?: number[];
	memberBranch?: string;
	memberSessionId?: string;
	todoSyncWarning?: string;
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
		windowsHide: true,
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

function branchHead(cwd: string): { branch: string; headSha: string } {
	const br = runGit(cwd, ["symbolic-ref", "--quiet", "--short", "HEAD"]);
	const branch = br.status === 0 ? br.stdout.trim() : "(detached)";
	const hd = runGit(cwd, ["rev-parse", "--verify", "HEAD"]);
	return { branch, headSha: hd.status === 0 ? hd.stdout.trim() : "" };
}

function assertUnchangedMain(cwd: string, branch: string, headSha: string): void {
	const now = branchHead(cwd);
	if (!headSha || now.branch !== branch || now.headSha !== headSha) throw new Error("预检期间主分支或 HEAD 已变化，请重新核对。");
}

export function currentBranchAndHead(cwd: string): { branch: string; headSha: string; dirty: boolean } {
	const { branch, headSha } = branchHead(cwd);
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
		windowsHide: true,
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

function normRelPath(p: string): string {
	let raw = String(p ?? "").trim().replace(/\\/g, "/");
	while (raw.startsWith("./")) raw = raw.slice(2);
	while (raw.startsWith("/")) raw = raw.slice(1);
	return raw;
}

function parseIntMeta(rawVal: string | undefined, defaultVal: number, minVal = 0): number {
	if (rawVal === undefined || rawVal.trim() === "") return defaultVal;
	const parsed = Number.parseInt(rawVal.trim(), 10);
	if (Number.isNaN(parsed)) return defaultVal;
	return Math.max(minVal, parsed);
}

function resolveTodoFilePath(mainToplevel: string, todoFile: string): string {
	const raw = (todoFile || DEFAULT_TODO_FILE).trim();
	const rel = normRelPath(raw);
	if (!rel) throw new Error("todo_file 路径不能为空。");
	if (path.isAbsolute(raw) || /^[A-Za-z]:/.test(raw)) {
		throw new Error(`todo_file 必须为相对主工作树的路径，不允许绝对路径: ${todoFile}`);
	}
	const root = path.resolve(mainToplevel);
	const target = path.resolve(root, rel);
	const relBack = path.relative(root, target);
	if (!relBack || relBack === "." || relBack.startsWith("..") || path.isAbsolute(relBack)) {
		throw new Error(`todo_file 越界主工作树根目录: ${todoFile}`);
	}
	return target;
}

export function ensureTodoExcluded(commonDir: string, todoFile: string): void {
	const rel = normRelPath(todoFile || DEFAULT_TODO_FILE);
	if (!rel) return;
	const excludePath = path.join(commonDir, "info", "exclude");
	fs.mkdirSync(path.dirname(excludePath), { recursive: true });
	const existing = fs.existsSync(excludePath) ? fs.readFileSync(excludePath, "utf-8") : "";
	const candidates = new Set([rel, `/${rel}`]);
	for (const line of existing.split(/\r?\n/)) {
		const trimmed = line.trim();
		if (trimmed && !trimmed.startsWith("#") && candidates.has(trimmed)) {
			return;
		}
	}
	const prefix = existing && !existing.endsWith("\n") ? "\n" : "";
	fs.appendFileSync(excludePath, `${prefix}${rel}\n`, "utf-8");
}

function assertMainBranch(toplevel: string, meta: QueueMeta, actionDesc: string): { branch: string; headSha: string; dirty: boolean } {
	const info = currentBranchAndHead(toplevel);
	if (info.branch !== meta.target_branch) {
		throw new Error(`必须在目标集成分支 ${meta.target_branch} 工作树执行${actionDesc}（当前为 ${info.branch}）。`);
	}
	return info;
}

function syncPolicyFile(policyPath: string, meta: QueueMeta): void {
	fs.mkdirSync(path.dirname(policyPath), { recursive: true });
	fs.writeFileSync(
		policyPath,
		JSON.stringify(
			{
				schema_version: 2,
				target_branch: meta.target_branch,
				verify_cmd: meta.verify_cmd,
				max_rounds: meta.max_rounds,
				merge_strategy: meta.merge_strategy,
				blocked_globs: meta.blocked_globs,
				judge_model: meta.judge_model,
				judge_policy: meta.judge_policy,
				member_agent: meta.member_agent,
				member_fast: meta.member_fast,
				todo_auto_dispatch: meta.todo_auto_dispatch,
				todo_cooldown_sec: meta.todo_cooldown_sec,
				todo_file: meta.todo_file,
				todo_columns: meta.todo_columns,
				stale_lock_ttl_sec: meta.stale_lock_ttl_sec,
			},
			null,
			2,
		) + "\n",
		"utf-8",
	);
}

export function computeChangedFiles(cwd: string, targetRef: string, headSha: string): { baseSha: string; files: string[] } {
	const mb = runGit(cwd, ["merge-base", targetRef, headSha]);
	if (mb.status !== 0 && mb.status !== 1) throw new Error(mb.stderr.trim() || "无法确定合入基线。");
	const baseSha = mb.status === 0 ? mb.stdout.trim() : "";
	// Include both ends of a rename; Git's quoted paths are not policy keys.
	const df = runGit(cwd, ["diff", "--name-only", "--no-renames", "-z", baseSha || EMPTY_TREE_OID, headSha, "--"]);
	if (df.status !== 0) throw new Error(df.stderr.trim() || "无法校验合入文件列表。");
	const files = df.stdout.split("\0").filter(Boolean).map(s => s.replace(/\\/g, "/"));
	return { baseSha, files };
}

function assertBoardUntouched(files: string[], todoFile: string): void {
	const board = normRelPath(path.normalize(todoFile)).toLowerCase();
	for (const file of files) {
		const name = normRelPath(file).toLowerCase();
		if (name === board || name.startsWith(`${board}/`) || board.startsWith(`${name}/`)) {
			throw new Error(`开发分支严禁修改或提交看板文件 ${todoFile}，请移除该文件改动后重试。`);
		}
	}
}

const TODO_SCHEMA_MIGRATION_SQL = `
CREATE TABLE IF NOT EXISTS todo_tasks (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    title TEXT NOT NULL,
    body TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL,
    source_column TEXT NOT NULL DEFAULT 'todo',
    assigned_branch TEXT NOT NULL DEFAULT '',
    assigned_worktree TEXT NOT NULL DEFAULT '',
    merge_request_id INTEGER,
    card_fingerprint TEXT NOT NULL DEFAULT '',
    origin TEXT NOT NULL DEFAULT 'board',
    note TEXT NOT NULL DEFAULT '',
    board_dirty INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    completed_at INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX IF NOT EXISTS idx_todo_status ON todo_tasks(status, created_at);
CREATE INDEX IF NOT EXISTS idx_todo_branch ON todo_tasks(assigned_branch, status);
CREATE INDEX IF NOT EXISTS idx_todo_dirty ON todo_tasks(board_dirty) WHERE board_dirty = 1;
`;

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
    todo_task_id INTEGER,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_mr_status_created ON merge_requests(status, created_at);
CREATE INDEX IF NOT EXISTS idx_mr_branch ON merge_requests(source_branch, updated_at);

${TODO_SCHEMA_MIGRATION_SQL}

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

export function ensureSchemaMigrations(db: Database): void {
	const tables = new Set(
		(db.query("SELECT name FROM sqlite_master WHERE type='table'").all() as Array<{ name: string }>).map(r => r.name),
	);
	if (!tables.has("merge_requests")) return;

	const mrCols = new Set(
		(db.query("PRAGMA table_info(merge_requests)").all() as Array<{ name: string }>).map(r => r.name),
	);
	const hasTodoTable = tables.has("todo_tasks");
	const hasTodoCol = mrCols.has("todo_task_id");
	const verRow = tables.has("queue_meta")
		? (db.query("SELECT value FROM queue_meta WHERE key = 'schema_version'").get() as { value: string } | null)
		: null;
	const curVer = verRow?.value ?? "";

	if (hasTodoTable && hasTodoCol && tables.has("session_bindings") && tables.has("panel_membership") && tables.has("team_runtime") && tables.has("team_launch") && curVer === SCHEMA_VERSION) return;

	withImmediateTx(db, () => {
		db.exec(`CREATE TABLE IF NOT EXISTS team_launch (
    worktree_key TEXT PRIMARY KEY, branch TEXT NOT NULL, directory TEXT NOT NULL, agent TEXT NOT NULL,
    session_id TEXT, resume INTEGER NOT NULL, owner TEXT NOT NULL, owner_pid INTEGER NOT NULL,
    ticket TEXT NOT NULL UNIQUE, expires INTEGER NOT NULL, pane INTEGER, task TEXT
)`);
		db.exec(`CREATE TABLE IF NOT EXISTS team_runtime (
    worktree_key TEXT PRIMARY KEY, session_id TEXT NOT NULL, pid INTEGER NOT NULL, pane INTEGER NOT NULL,
    budget INTEGER NOT NULL DEFAULT 0, token TEXT, expires INTEGER NOT NULL DEFAULT 0
)`);
		db.exec("CREATE TABLE IF NOT EXISTS session_bindings(worktree_key TEXT PRIMARY KEY, session_id TEXT NOT NULL UNIQUE)");
		db.exec("CREATE TABLE IF NOT EXISTS panel_membership (" +
			"worktree_key TEXT PRIMARY KEY, request_id TEXT NOT NULL UNIQUE, branch TEXT NOT NULL, " +
			"session_id TEXT NOT NULL, pane INTEGER NOT NULL, action TEXT NOT NULL CHECK(action IN ('join','leave')), " +
			"expires_at INTEGER NOT NULL, result TEXT)");
		if (!hasTodoTable) {
			db.exec(TODO_SCHEMA_MIGRATION_SQL);
		} else {
			db.exec("CREATE INDEX IF NOT EXISTS idx_todo_status ON todo_tasks(status, created_at);");
			db.exec("CREATE INDEX IF NOT EXISTS idx_todo_branch ON todo_tasks(assigned_branch, status);");
			db.exec("CREATE INDEX IF NOT EXISTS idx_todo_dirty ON todo_tasks(board_dirty) WHERE board_dirty = 1;");
		}
		if (!hasTodoCol) {
			db.exec("ALTER TABLE merge_requests ADD COLUMN todo_task_id INTEGER;");
		}
		if (tables.has("queue_meta") && curVer !== SCHEMA_VERSION) {
			db.query(
				"INSERT INTO queue_meta(key, value) VALUES('schema_version', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
			).run(SCHEMA_VERSION);
		}
	});
}

export function openDb(dbPath: string, create = false): Database {
	if (!create && !fs.existsSync(dbPath)) {
		throw new Error(`合入队列尚未初始化 (${dbPath})，请先执行 /merge-init。`);
	}
	fs.mkdirSync(path.dirname(dbPath), { recursive: true });
	const db = new Database(dbPath, { create });
	try {
		db.exec("PRAGMA busy_timeout = 3000;");
		db.exec("PRAGMA journal_mode = WAL;");
		db.exec("PRAGMA synchronous = NORMAL;");
		db.exec("PRAGMA foreign_keys = ON;");
		if (create) db.exec(SCHEMA_SQL);
		ensureSchemaMigrations(db);
		return db;
	} catch (err) {
		db.close();
		throw err;
	}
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
	let blocked = [...DEFAULT_BLOCKED_GLOBS];
	try {
		const parsed = JSON.parse(raw.blocked_globs ?? "[]");
		if (Array.isArray(parsed) && raw.blocked_globs !== undefined) blocked = parsed;
	} catch {}
	const todoColumns: Record<string, string[]> = {};
	try {
		const parsedCols = JSON.parse(raw.todo_columns_json || "{}");
		if (parsedCols && typeof parsedCols === "object" && !Array.isArray(parsedCols)) {
			for (const [k, v] of Object.entries(parsedCols as Record<string, unknown>)) {
				if (Array.isArray(v)) {
					const cleaned = v
						.filter((x): x is string => typeof x === "string" && x.trim().length > 0)
						.map(x => x.trim());
					if (cleaned.length > 0) todoColumns[k.trim()] = cleaned;
				}
			}
		}
	} catch {}
	const strat = raw.merge_strategy;
	return {
		schema_version: raw.schema_version ?? SCHEMA_VERSION,
		paused: raw.paused === "1",
		pause_reason: raw.pause_reason ?? "",
		target_branch: raw.target_branch ?? "main",
		verify_cmd: raw.verify_cmd ?? "",
		max_rounds: parseIntMeta(raw.max_rounds, 3, 1),
		blocked_globs: blocked,
		judge_model: raw.judge_model ?? "",
		judge_policy: raw.judge_policy === "tiered" ? "tiered" : "strict",
		member_agent: raw.member_agent === "agy" ? "agy" : "omp",
		member_fast: raw.member_fast === "on" || raw.member_fast === "off" ? raw.member_fast : "",
		merge_strategy: strat === "no-ff" || strat === "ff-only" ? strat : "ff-first",
		todo_auto_dispatch: raw.todo_auto_dispatch === "1",
		todo_cooldown_sec: parseIntMeta(raw.todo_cooldown_sec, DEFAULT_TODO_COOLDOWN_SEC, 0),
		todo_file: (raw.todo_file || DEFAULT_TODO_FILE).trim() || DEFAULT_TODO_FILE,
		todo_columns: todoColumns,
		stale_lock_ttl_sec: parseIntMeta(raw.stale_lock_ttl_sec, DEFAULT_STALE_LOCK_TTL_SEC, 1),
		updated_at: parseIntMeta(raw.updated_at, 0, 0),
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
		claimed_by_pid: row.claimed_by_pid !== null && row.claimed_by_pid !== undefined ? Number(row.claimed_by_pid) : null,
		todo_task_id: row.todo_task_id !== null && row.todo_task_id !== undefined ? Number(row.todo_task_id) : null,
		// 审查命令仅在认领时按实际范围生成（claimNextRequest），列表与状态快照不做 Git/摘要探测。
		diff_cmd: "",
		created_at: Number(row.created_at ?? 0),
		updated_at: Number(row.updated_at ?? 0),
	};
}

export function syncTodoTaskOnMrChange(
	db: Database,
	reqId: number,
	newStatus: string,
	_roundNum = 1,
	note = "",
): number | null {
	const taskRow = db.query(
		"SELECT t.* FROM merge_requests mr JOIN todo_tasks t ON t.id = mr.todo_task_id " +
		"WHERE mr.id = ? AND t.assigned_branch = mr.source_branch " +
		"AND (t.merge_request_id = mr.id OR t.merge_request_id IS NULL)",
	).get(reqId) as TodoTaskRecord | null;
	if (!taskRow) return null;

	const curTaskStatus = String(taskRow.status);
	if (curTaskStatus === "DONE" || curTaskStatus === "CANCELLED" || curTaskStatus === "REJECTED") return null;

	const statusMap: Record<string, string> = {
		REVIEWING: "IN_REVIEW",
		APPROVED: "IN_REVIEW",
		MERGING: "IN_REVIEW",
		VERIFYING: "IN_REVIEW",
		CHANGES_REQUESTED: "IN_PROGRESS",
		QUEUED: "IN_PROGRESS",
		BLOCKED_HUMAN: "BLOCKED",
		REJECTED: "REJECTED",
		MERGED: "DONE",
	};
	const targetTaskStatus = statusMap[newStatus];
	if (!targetTaskStatus) return null;

	const ts = Date.now();
	const completedAt =
		targetTaskStatus === "DONE" || targetTaskStatus === "REJECTED" ? ts : Number(taskRow.completed_at ?? 0);
	const cleanNote = (note || "").trim();
	const finalNote = cleanNote ? cleanNote : String(taskRow.note ?? "");
	db.query(
		"UPDATE todo_tasks SET status = ?, merge_request_id = ?, note = ?, board_dirty = 1, updated_at = ?, completed_at = ? WHERE id = ?",
	).run(targetTaskStatus, reqId, finalNote, ts, completedAt, Number(taskRow.id));
	return Number(taskRow.id);
}

let cachedDefaultPythonBin: string | null = null;

export function resolvePythonBin(): string {
	const override = process.env.OMP_MERGE_PYTHON?.trim();
	if (override) return override;
	if (cachedDefaultPythonBin) return cachedDefaultPythonBin;
	for (const candidate of ["python", "python3"]) {
		const probe = spawnSync(candidate, ["--version"], {
			windowsHide: true,
			encoding: "utf-8",
			timeout: 5_000,
			env: { ...process.env, PYTHONUTF8: "1" },
		});
		if (!probe.error && probe.status === 0) {
			cachedDefaultPythonBin = candidate;
			return candidate;
		}
	}
	return "python";
}

export function runMergeCli<T = any>(cwd: string, args: string[], timeoutMs = 30_000): T {
	const pythonBin = resolvePythonBin();
	const scriptPath = path.resolve(import.meta.dir, "..", "scripts", "merge_queue_cli.py");
	const res = spawnSync(pythonBin, ["-B", scriptPath, `--cwd=${cwd}`, "--json", ...args], {
		windowsHide: true,
		cwd,
		encoding: "utf-8",
		timeout: timeoutMs,
		maxBuffer: 16 << 20,
		env: {
			...process.env,
			PYTHONUTF8: "1",
			PYTHONIOENCODING: "utf-8",
		},
	});
	if (res.error) {
		throw new Error(`调用 Python 队列引擎失败 (${pythonBin}): ${errMessage(res.error)}`);
	}
	const stdout = (res.stdout ?? "").toString().replace(/^\uFEFF/, "").trim();
	const stderr = (res.stderr ?? "").toString().trim();
	let data: any = null;
	let parseErr: unknown = null;
	if (stdout) {
		try {
			data = JSON.parse(stdout);
		} catch (err) {
			parseErr = err;
		}
	}
	if (res.status !== 0 || !data || data.ok === false) {
		const jsonErrText = parseErr
			? `Python 队列引擎输出非法 JSON (${errMessage(parseErr)}): ${stdout.slice(0, 240)}`
			: "";
		const errText =
			(typeof data?.error === "string" && data.error.trim()) ||
			(res.status !== 0 ? stderr || jsonErrText : jsonErrText || stderr) ||
			stdout ||
			`Python CLI 返回非零退出码 ${res.status}`;
		throw new Error(errText);
	}
	return data as T;
}

export function todoStatus(cwd: string): TodoStatusResult {
	return runMergeCli<TodoStatusResult>(cwd, ["todo", "status", "--readonly"]);
}

export function todoSync(cwd: string, initBoard = false): TodoSyncResult {
	const args = ["todo", "sync"];
	if (initBoard) args.push("--init-board");
	return runMergeCli<TodoSyncResult>(cwd, args);
}

export function todoAdd(cwd: string, title: string, body = "", branch = "", assign = false): TodoAddResult {
	const args = ["todo", "add", `--title=${title}`];
	if (body) args.push(`--body=${body}`);
	if (branch) args.push(`--branch=${branch}`);
	if (assign) args.push("--assign");
	return runMergeCli<TodoAddResult>(cwd, args);
}

export function todoAssign(
	cwd: string,
	opts: { id?: number; cardLine?: number; cardFingerprint?: string; branch: string; note?: string },
): TodoAssignResult {
	const args = ["todo", "assign"];
	if (opts.id !== undefined && Number.isFinite(opts.id) && opts.id > 0) {
		args.push(`--id=${Math.trunc(opts.id)}`);
	}
	if (opts.cardLine !== undefined && Number.isFinite(opts.cardLine) && opts.cardLine > 0) {
		args.push(`--card-line=${Math.trunc(opts.cardLine)}`);
		if (opts.cardFingerprint) args.push(`--card-fingerprint=${opts.cardFingerprint}`);
	}
	args.push(`--branch=${opts.branch}`);
	if (opts.note) args.push(`--note=${opts.note}`);
	return runMergeCli<TodoAssignResult>(cwd, args);
}

export function todoUnbind(cwd: string, id: number, requeueBoard = false, note = ""): TodoUnbindResult {
	const args = ["todo", "unbind", `--id=${id}`];
	if (requeueBoard) args.push("--requeue-board");
	if (note) args.push(`--note=${note}`);
	return runMergeCli<TodoUnbindResult>(cwd, args);
}

export function todoAuto(cwd: string, enabled?: boolean, cooldownSec?: number): TodoAutoResult {
	const args = ["todo", "auto"];
	if (enabled === true) args.push("--on");
	else if (enabled === false) args.push("--off");
	if (cooldownSec !== undefined) args.push(`--cooldown=${cooldownSec}`);
	return runMergeCli<TodoAutoResult>(cwd, args);
}

export function tryFlushTodoBoardNonFatal(cwd: string): string | undefined {
	try {
		const paths = resolveRepoPaths(cwd);
		if (!paths || !fs.existsSync(paths.dbPath)) return undefined;
		let shouldFlush = false;
		const db = openDb(paths.dbPath, false);
		try {
			const dirty = db.query("SELECT 1 FROM todo_tasks WHERE board_dirty = 1 LIMIT 1").get();
			if (!dirty) return undefined;
			const meta = getMeta(db);
			if (branchHead(paths.toplevel).branch !== meta.target_branch) return undefined;
			const todoPath = resolveTodoFilePath(paths.toplevel, meta.todo_file);
			if (!fs.existsSync(todoPath)) return undefined;
			shouldFlush = true;
		} finally {
			db.close();
		}
		if (!shouldFlush) return undefined;
		todoSync(paths.toplevel, false);
		return undefined;
	} catch (err) {
		return errMessage(err);
	}
}

export function reconcileStaleLocks(db: Database): number {
	const meta = getMeta(db);
	const ttlMs = meta.stale_lock_ttl_sec * 1000;
	const rows = db
		.query("SELECT id, status, claimed_by_pid, source_branch, updated_at, round FROM merge_requests WHERE status IN ('REVIEWING','MERGING','VERIFYING')")
		.all() as Array<{
		id: number;
		status: string;
		claimed_by_pid: number | null;
		source_branch: string;
		updated_at: number;
		round: number;
	}>;
	let recovered = 0;
	const ts = Date.now();
	for (const r of rows) {
		let staleReason = "";
		let eventAction = "recover_stale_pid";
		if (r.claimed_by_pid !== null && r.claimed_by_pid !== undefined) {
			if (!isPidAlive(Number(r.claimed_by_pid))) {
				staleReason = `原认领进程 PID ${r.claimed_by_pid} 已退出`;
			}
		} else {
			const updatedAt = Number(r.updated_at ?? 0);
			if (ts - updatedAt > ttlMs) {
				eventAction = "recover_stale_lease";
				staleReason = `无 PID 租约超过 ${meta.stale_lock_ttl_sec} 秒未更新`;
			}
		}
		if (!staleReason) continue;
		// Readers only acquire a writer for actual recovery. Re-read the lease under that lock.
		if (!db.inTransaction) return withImmediateTx(db, () => reconcileStaleLocks(db));

		if (r.status === "REVIEWING") {
			const note = `${staleReason}，自动回退为排队待审`;
			db.query("UPDATE merge_requests SET status = 'QUEUED', claimed_by_pid = NULL, updated_at = ? WHERE id = ?").run(ts, r.id);
			syncTodoTaskOnMrChange(db, r.id, "QUEUED", Number(r.round ?? 1), note);
			logEvent(db, r.id, "system", eventAction, r.status, "QUEUED", note);
			enqueueWake(db, "main", "", r.id, "review_ready", `[合入队列] 单据 #${r.id} (${r.source_branch}) 因${staleReason}已重新入队。`);
		} else {
			const note = `${staleReason}（原处于 ${r.status} 阶段），转人工核对主树状态`;
			db.query("UPDATE merge_requests SET status = 'BLOCKED_HUMAN', review_feedback = ?, claimed_by_pid = NULL, updated_at = ? WHERE id = ?").run(
				note,
				ts,
				r.id,
			);
			syncTodoTaskOnMrChange(db, r.id, "BLOCKED_HUMAN", Number(r.round ?? 1), note);
			logEvent(db, r.id, "system", eventAction, r.status, "BLOCKED_HUMAN", note);
		}
		recovered += 1;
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
				todo_auto_dispatch: cur.todo_auto_dispatch ?? "0",
				todo_cooldown_sec: cur.todo_cooldown_sec ?? String(DEFAULT_TODO_COOLDOWN_SEC),
				todo_file: cur.todo_file ?? DEFAULT_TODO_FILE,
				todo_columns_json: cur.todo_columns_json ?? "{}",
				stale_lock_ttl_sec: cur.stale_lock_ttl_sec ?? String(DEFAULT_STALE_LOCK_TTL_SEC),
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
		syncPolicyFile(paths.policyPath, meta);
		try {
			ensureTodoExcluded(paths.commonDir, meta.todo_file);
		} catch {}
		return { paths, meta };
	} finally {
		db.close();
	}
}

export function updateQueueConfig(cwd: string, patch: QueueConfigPatch, expected?: { commonDir: string; judgeModel: string }): QueueMeta {
	const paths = resolveRepoPaths(cwd);
	if (!paths) throw new Error(`目录不是有效的 Git 工作树: ${cwd}`);
	const db = openDb(paths.dbPath, false);
	try {
		const meta = withImmediateTx(db, () => {
			const updates: Record<string, string> = {};
			if (patch.member_fast !== undefined) {
				assertMainBranch(paths.toplevel, getMeta(db), "设置 OMP 分支 Fast");
				if (patch.member_fast !== "on" && patch.member_fast !== "off") throw new Error("member_fast 仅支持 on / off。");
				updates.member_fast = patch.member_fast;
			}
			if (patch.member_agent !== undefined) {
				assertMainBranch(paths.toplevel, getMeta(db), "设置补员程序");
				if (patch.member_agent !== "omp" && patch.member_agent !== "agy") throw new Error("member_agent 仅支持 omp / agy。");
				updates.member_agent = patch.member_agent;
			}
			if (patch.judge_policy !== undefined) {
				assertMainBranch(paths.toplevel, getMeta(db), "设置 judge 审批策略");
				if (patch.judge_policy !== "strict" && patch.judge_policy !== "tiered") throw new Error("judge_policy 仅支持 strict / tiered。");
				updates.judge_policy = patch.judge_policy;
			}
			if (patch.judge_model !== undefined) {
				const current = getMeta(db);
				if (expected && (worktreeKey(paths.commonDir) !== worktreeKey(expected.commonDir) || current.judge_model !== expected.judgeModel)) {
					throw new Error("仓库或 judge 配置已变化，请刷新后重试。");
				}
				assertMainBranch(paths.toplevel, current, "设置 judge 审批");
				updates.judge_model = patch.judge_model;
			}
			if (patch.target_branch !== undefined) {
				const br = patch.target_branch.trim();
				if (!br) throw new Error("target_branch 不能为空。");
				updates.target_branch = br;
			}
			if (patch.verify_cmd !== undefined) {
				updates.verify_cmd = patch.verify_cmd.trim();
			}
			if (patch.max_rounds !== undefined) {
				if (!Number.isInteger(patch.max_rounds) || patch.max_rounds < 1) {
					throw new Error("max_rounds 必须为 >= 1 的正整数。");
				}
				updates.max_rounds = String(patch.max_rounds);
			}
			if (patch.merge_strategy !== undefined) {
				if (!["ff-first", "no-ff", "ff-only"].includes(patch.merge_strategy)) {
					throw new Error(`不支持的 merge_strategy: ${patch.merge_strategy}（可选 ff-first / no-ff / ff-only）`);
				}
				updates.merge_strategy = patch.merge_strategy;
			}
			if (patch.blocked_globs !== undefined) {
				const globs = patch.blocked_globs.map(g => g.trim()).filter(Boolean);
				updates.blocked_globs = JSON.stringify(globs);
			}
			if (patch.todo_auto_dispatch !== undefined) {
				updates.todo_auto_dispatch = patch.todo_auto_dispatch ? "1" : "0";
			}
			if (patch.todo_cooldown_sec !== undefined) {
				if (!Number.isInteger(patch.todo_cooldown_sec) || patch.todo_cooldown_sec < 0) {
					throw new Error("todo_cooldown_sec 必须为 >= 0 的整数。");
				}
				updates.todo_cooldown_sec = String(patch.todo_cooldown_sec);
			}
			if (patch.todo_file !== undefined) {
				const tf = patch.todo_file.trim();
				if (!tf) {
					throw new Error("todo_file 路径不能为空。");
				}
				resolveTodoFilePath(paths.toplevel, tf);
				updates.todo_file = tf;
			}
			if (patch.todo_columns !== undefined) {
				updates.todo_columns_json = JSON.stringify(patch.todo_columns);
			}
			if (patch.stale_lock_ttl_sec !== undefined) {
				if (!Number.isInteger(patch.stale_lock_ttl_sec) || patch.stale_lock_ttl_sec < 1) {
					throw new Error("stale_lock_ttl_sec 必须为 >= 1 的正整数。");
				}
				updates.stale_lock_ttl_sec = String(patch.stale_lock_ttl_sec);
			}
			if (Object.keys(updates).length > 0) {
				setMeta(db, updates);
				if (updates.target_branch) {
					db.query("UPDATE peers SET role = CASE WHEN branch = ? THEN 'main' ELSE 'dev' END").run(updates.target_branch);
				}
				logEvent(db, null, "human", "config_update", null, null, JSON.stringify(updates));
			}
			return getMeta(db);
		});
		syncPolicyFile(paths.policyPath, meta);
		if (patch.todo_file !== undefined) {
			try {
				ensureTodoExcluded(paths.commonDir, meta.todo_file);
			} catch {}
		}
		return meta;
	} finally {
		db.close();
	}
}

export type TeamEndpoint = { pid: number; pane: number };

export function publishAgy(cwd: string, sessionId: string, endpoint: TeamEndpoint, state: HeartbeatState, join = false) {
	return publishHeartbeat(cwd, state, sessionId, join, undefined, endpoint);
}

export function memberBudget(cwd: string, sessionId: string, pid: number, count?: number) {
	const paths = resolveRepoPaths(cwd);
	if (!paths || (count !== undefined && (!Number.isInteger(count) || count < 0 || count > 8))) throw new Error("需要有效主工作树和 0-8 次额度。");
	const db = openDb(paths.dbPath);
	try {
		const key = worktreeKey(paths.toplevel);
		const branch = branchHead(paths.toplevel).branch;
		return withImmediateTx(db, () => {
			if (branch !== getMeta(db).target_branch || !ownsSession(db, key, branch, sessionId, pid)) throw new Error("仅在线绑定主会话可设置补员额度。");
			if (count !== undefined && !db.query("UPDATE team_runtime SET budget=? WHERE worktree_key=? AND session_id=? AND pid=?")
				.run(count, key, sessionId, pid).changes) throw new Error("请在 Tern 运行绑定主会话。");
			return (db.query("SELECT budget FROM team_runtime WHERE worktree_key=? AND session_id=? AND pid=?").get(key, sessionId, pid) as { budget: number } | null)?.budget ?? 0;
		});
	} finally { db.close(); }
}

type HeartbeatState = "idle" | "working" | "offline";

export function bindingFor(db: Database, key: string) {
	return db.query(
		"SELECT b.session_id, p.omp_pid, p.branch, p.tern_pane, p.updated_at, p.agent_state FROM session_bindings b LEFT JOIN peers p " +
		"ON p.worktree_key=b.worktree_key AND p.session_id=b.session_id WHERE b.worktree_key=?",
	).get(key) as { session_id: string; omp_pid: number | null; branch: string | null; tern_pane: number | null; updated_at: number; agent_state: string } | null;
}

export function ownsSession(db: Database, key: string, branch: string, sessionId: string, pid = process.pid) {
	const owner = bindingFor(db, key);
	return !!sessionId && owner?.session_id === sessionId && owner.omp_pid === pid && owner.branch === branch;
}

export interface PanelMembership {
	request_id: string;
	action: "join" | "leave";
	session_id: string;
}

// Tern's PTY PID may belong to a shell or a tool. Ask the matching OMP to use
// its own identity. No Git subprocess or write lock on an idle observer tick.
export function pendingMembership(paths: RepoPaths, id: string): PanelMembership | null {
	const pane = Number(process.env.TERN_PANE);
	if (!pane || !id || !fs.existsSync(paths.dbPath)) return null;
	const db = new Database(paths.dbPath, { readonly: true });
	try {
		return db.query("SELECT request_id,action,session_id FROM panel_membership WHERE worktree_key=? AND session_id=? " +
			"AND pane=? AND result IS NULL AND expires_at>?").get(worktreeKey(paths.toplevel), id, pane, Date.now()) as PanelMembership | null;
	} finally {
		db.close();
	}
}

// Called inside the membership transaction. A rollback also rolls back the acknowledgement.
function acknowledgeMembership(db: Database, key: string, id: string, branch: string, request: PanelMembership) {
	const ack = db.query("UPDATE panel_membership SET result='' WHERE request_id=? AND worktree_key=? AND session_id=? " +
		"AND branch=? AND pane=? AND action=? AND result IS NULL AND expires_at>?")
		.run(request.request_id, key, id, branch, Number(process.env.TERN_PANE), request.action, Date.now());
	if (!ack.changes) throw new Error("绑定请求已失效，或分支、会话已变化。");
}

export function rejectMembership(paths: RepoPaths, request: PanelMembership, reason: string) {
	const db = openDb(paths.dbPath);
	try {
		db.query("UPDATE panel_membership SET result=? WHERE request_id=? AND session_id=? AND pane=? AND result IS NULL")
			.run(reason || "绑定操作失败", request.request_id, request.session_id, Number(process.env.TERN_PANE));
	} finally {
		db.close();
	}
}

export function hasSessionBinding(paths: RepoPaths | null, sessionId: string): boolean {
	if (!sessionId || !paths || !fs.existsSync(paths.dbPath)) return false;
	const db = openDb(paths.dbPath);
	try {
		return bindingFor(db, worktreeKey(paths.toplevel))?.session_id === sessionId;
	} finally {
		db.close();
	}
}

export function assertBoundSession(cwd: string, sessionId: string, allowInit = false) {
	const paths = resolveRepoPaths(cwd);
	if (!paths || !sessionId) throw new Error("需要 Git 工作树与持久 OMP 会话。");
	if (allowInit && !fs.existsSync(paths.dbPath)) return;
	const db = openDb(paths.dbPath);
	try {
		const owner = bindingFor(db, worktreeKey(paths.toplevel));
		if (owner?.session_id !== sessionId || owner.omp_pid !== process.pid || owner.branch !== branchHead(paths.toplevel).branch) {
			throw new Error("当前实例仅可查询。未绑定请用 /merge-join；已有绑定请在原工作树恢复原会话。");
		}
	} finally {
		db.close();
	}
}

// A live PID only disambiguates concurrent resumes of the same durable identity.
function publishHeartbeat(cwd: string, state: HeartbeatState, sessionId: string, join: boolean, request?: PanelMembership, endpoint?: { pid: number; pane: number }) {
	if (!!endpoint !== sessionId.startsWith("agy:")) throw new Error("会话程序与绑定协议不匹配。");
	const pid = endpoint?.pid ?? process.pid;
	const paths = resolveRepoPaths(cwd);
	if (!paths || !fs.existsSync(paths.dbPath)) {
		if (join) throw new Error("请先在主分支执行 /merge-init。");
		return { initialized: false, bound: false };
	}
	const key = worktreeKey(paths.toplevel);
	const db = openDb(paths.dbPath);
	try {
		if (!join && (!sessionId || bindingFor(db, key)?.session_id !== sessionId)) return { initialized: true, bound: false };
		const { branch, headSha, dirty } = state === "offline" ? { branch: "", headSha: "", dirty: false } : currentBranchAndHead(paths.toplevel);
		const pane = endpoint?.pane ?? (Number(process.env.TERN_PANE) || null);
		return withImmediateTx(db, () => {
			const owner = bindingFor(db, key);
			if (join) {
				if (request) {
					if (request.action !== "join" || owner) throw new Error("绑定已变化，请刷新面板。");
					acknowledgeMembership(db, key, sessionId, branch, request);
				}
				if (!sessionId?.trim() || branch === "(detached)") throw new Error("加入需要有效分支和持久会话。");
				if (owner && owner.session_id !== sessionId) throw new Error("此工作树已有绑定，离线也不能抢占。请恢复原会话。");
				if (!owner) {
					if (db.query("SELECT 1 FROM team_launch WHERE worktree_key=? AND expires>? AND (agent!='agy' OR pane IS NOT ?)").get(key, Date.now(), pane)) throw new Error("该工作树正在由 Tern 启动，请勿抢占。");
					if (db.query("SELECT 1 FROM session_bindings WHERE session_id=?").get(sessionId)) throw new Error("该会话已绑定其他工作树。");
					db.query("INSERT INTO session_bindings(worktree_key,session_id) VALUES(?,?)").run(key, sessionId);
					logEvent(db, null, "human", "join", null, null, `${branch} · ${sessionId}`);
				}
			} else if (owner?.session_id !== sessionId) return { initialized: true, bound: false };
			if (state === "offline") {
				db.query("UPDATE peers SET omp_pid=NULL, agent_state='offline', tern_pane=NULL, updated_at=? WHERE worktree_key=? AND session_id=? AND omp_pid=?")
					.run(Date.now(), key, sessionId, pid);
				db.query("DELETE FROM team_runtime WHERE worktree_key=? AND session_id=? AND pid=?").run(key, sessionId, pid);
				return { initialized: true, bound: false };
			}
			if (owner?.omp_pid && (owner.omp_pid !== pid || (endpoint && owner.tern_pane !== pane)) && isPidAlive(owner.omp_pid)) {
				if (join) throw new Error("此会话已有在线实例。");
				return { initialized: true, bound: false };
			}
			if (branch === "(detached)" || (owner?.branch && owner.branch !== branch && (
				db.query("SELECT 1 FROM todo_tasks WHERE assigned_branch=? AND status IN ('ASSIGNED','IN_PROGRESS','IN_REVIEW','BLOCKED') LIMIT 1").get(owner.branch) ||
				db.query("SELECT 1 FROM merge_requests WHERE source_branch=? AND status NOT IN ('REJECTED','MERGED','SUPERSEDED') LIMIT 1").get(owner.branch)))) {
				throw new Error("有在途工作时请恢复原分支，不可转移任务。");
			}
			const meta = getMeta(db);
			const role = branch === meta.target_branch ? "main" : "dev";
			db.query(
				"INSERT INTO peers(worktree_key, worktree_path, branch, role, omp_pid, session_id, tern_pane, agent_state, head_sha, dirty, updated_at) " +
				"VALUES(?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(worktree_key) DO UPDATE SET worktree_path=excluded.worktree_path, " +
				"branch=excluded.branch, role=excluded.role, omp_pid=excluded.omp_pid, session_id=excluded.session_id, " +
				"tern_pane=excluded.tern_pane, agent_state=excluded.agent_state, head_sha=excluded.head_sha, dirty=excluded.dirty, updated_at=excluded.updated_at",
			).run(key, paths.toplevel, branch, role, pid, sessionId, pane, state, headSha, dirty ? 1 : 0, Date.now());
			if (pane) db.query("INSERT INTO team_runtime(worktree_key,session_id,pid,pane) VALUES(?,?,?,?) " +
				"ON CONFLICT(worktree_key) DO UPDATE SET session_id=excluded.session_id,pid=excluded.pid,pane=excluded.pane,budget=0,token=NULL,expires=0 " +
				"WHERE session_id!=excluded.session_id OR pid!=excluded.pid OR pane!=excluded.pane").run(key, sessionId, pid, pane);
			return { initialized: true, bound: true, role, branch, paused: meta.paused,
				memberFast: role === "dev" && !endpoint ? meta.member_fast : "" };
		});
	} finally {
		db.close();
	}
}

export function updateHeartbeat(cwd: string, state: HeartbeatState, sessionId: string) {
	return publishHeartbeat(cwd, state, sessionId, false);
}

export function joinSession(cwd: string, sessionId: string, state: "idle" | "working" = "idle", request?: PanelMembership) {
	return publishHeartbeat(cwd, state, sessionId, true, request);
}

export function leaveSession(cwd: string, sessionId: string, request?: PanelMembership, endpoint?: { pid: number; pane: number }) {
	const paths = resolveRepoPaths(cwd);
	if (!paths) throw new Error("需要 Git 工作树。");
	const key = worktreeKey(paths.toplevel);
	const branch = request ? branchHead(paths.toplevel).branch : undefined;
	const db = openDb(paths.dbPath);
	try {
		withImmediateTx(db, () => {
			const owner = bindingFor(db, key);
			if (request) {
				if (request.action !== "leave" || !branch || branch !== owner?.branch) throw new Error("绑定或分支已变化，请刷新面板。");
				acknowledgeMembership(db, key, sessionId, branch, request);
			}
			if (!owner || owner.session_id !== sessionId || owner.omp_pid !== (endpoint?.pid ?? process.pid) || (endpoint && (owner.tern_pane !== endpoint.pane || owner.agent_state !== "idle"))) throw new Error("只能退出当前实例自己的绑定。");
			const active = db.query("SELECT assigned_worktree FROM todo_tasks WHERE status IN ('ASSIGNED','IN_PROGRESS','IN_REVIEW','BLOCKED')").all() as Array<{ assigned_worktree: string }>;
			const requests = db.query("SELECT source_worktree FROM merge_requests WHERE status NOT IN ('REJECTED','MERGED','SUPERSEDED')").all() as Array<{ source_worktree: string }>;
			if (active.some(t => worktreeKey(t.assigned_worktree) === key) || requests.some(r => worktreeKey(r.source_worktree) === key) ||
				(owner.branch === getMeta(db).target_branch && db.query(BUSY_SQL).get())) {
				throw new Error("存在在途任务或合入单，暂不能解绑。直接退出 OMP 可保留绑定。");
			}
			db.query("DELETE FROM team_runtime WHERE worktree_key=?").run(key);
			db.query("DELETE FROM session_bindings WHERE worktree_key=? AND session_id=?").run(key, sessionId);
			db.query("UPDATE peers SET session_id=NULL, omp_pid=NULL, agent_state='offline', tern_pane=NULL, updated_at=? WHERE worktree_key=?").run(Date.now(), key);
			logEvent(db, null, "human", "leave", null, null, `${owner.branch} · ${sessionId}`);
		});
	} finally {
		db.close();
	}
}

// Branch labels can be reused after a worktree is moved or recreated. They never transfer active work.
function assertWorkOrigin(db: Database, branch: string, key: string) {
	const origins = db.query(
		"SELECT assigned_worktree AS dir FROM todo_tasks WHERE assigned_branch=? AND status IN ('ASSIGNED','IN_PROGRESS','IN_REVIEW','BLOCKED') " +
		"UNION ALL SELECT source_worktree FROM merge_requests WHERE source_branch=? AND status NOT IN ('MERGED','REJECTED','SUPERSEDED')",
	).all(branch, branch) as { dir: string }[];
	if (origins.some(r => r.dir && worktreeKey(r.dir) !== key)) throw new Error("任务属于其他工作树，禁止自动迁移。");
}

function boundPid(db: Database, branch: string, path: string): number | null {
	const owner = bindingFor(db, worktreeKey(path));
	if (!owner?.omp_pid || owner.session_id.startsWith("agy:") || owner.branch !== branch || !isPidAlive(owner.omp_pid)) return null;
	const ref = runGit(path, ["symbolic-ref", "--quiet", "--short", "HEAD"]);
	return ref.status === 0 && ref.stdout.trim() === branch ? owner.omp_pid : null;
}

interface BackoffEntry {
	lastKey: string;
	attempts: number;
	nextAllowedAt: number;
}

const mainWakeBackoff = new Map<string, BackoffEntry>();
const dirtyFlushBackoff = new Map<string, { attempts: number; nextAllowedAt: number }>();

export function resetPollBackoffState(): void {
	mainWakeBackoff.clear();
	dirtyFlushBackoff.clear();
}

export function clearMainWakeBackoff(cwd: string): void {
	const paths = resolveRepoPaths(cwd);
	if (!paths) return;
	mainWakeBackoff.delete(worktreeKey(paths.commonDir));
}

export function unconsumeWakeSignals(cwd: string, signalIds: number[]): void {
	if (!signalIds.length) return;
	const paths = resolveRepoPaths(cwd);
	if (!paths || !fs.existsSync(paths.dbPath)) return;
	const db = openDb(paths.dbPath, false);
	try {
		withImmediateTx(db, () => {
			const stmt = db.query("UPDATE wake_signals SET consumed_at = NULL WHERE id = ?");
			for (const id of signalIds) {
				stmt.run(id);
			}
		});
	} finally {
		db.close();
	}
}

export function unconsumeWakeSignal(cwd: string, signalId: number): void {
	unconsumeWakeSignals(cwd, [signalId]);
}

function quickScanPendingTodoCards(todoPath: string, customColumns: Record<string, string[]>, pendingTaskIds: Set<number>): boolean {
	let text: string;
	try {
		text = fs.readFileSync(todoPath, "utf-8").replace(/^\uFEFF/, "");
	} catch {
		return false;
	}
	const todoAliases = new Set(
		(customColumns.todo && customColumns.todo.length > 0 ? customColumns.todo : DEFAULT_TODO_COLUMN_ALIASES.todo!).map(s =>
			s.trim().toLowerCase(),
		),
	);
	const headingRe = /^##\s+(.+?)\s*$/;
	const countSuffixRe = /\s*[(\（]\s*\d+\s*[)\）]\s*$/;
	const uncheckedCardRe = /^\s*-\s+\[ \]\s+(.+?)\s*$/;
	const tagRe = /\s+\[T(\d+)(?:\s+([^\]]+))?\]\s*$/;

	let inTodoCol = false;
	for (const line of text.split(/\r?\n/)) {
		const hm = headingRe.exec(line);
		if (hm) {
			const normalized = hm[1]!.trim().replace(countSuffixRe, "").trim().toLowerCase();
			inTodoCol = todoAliases.has(normalized);
			continue;
		}
		if (!inTodoCol) continue;
		const cm = uncheckedCardRe.exec(line);
		if (!cm) continue;
		const rest = cm[1]!;
		const tm = tagRe.exec(rest);
		if (!tm) {
			return true; // Untracked hand-written pending card
		}
		const tid = Number.parseInt(tm[1]!, 10);
		if (pendingTaskIds.has(tid)) {
			return true;
		}
	}
	return false;
}

type TeamRoute = TeamEndpoint & { token: string };

// A window may disappear after accepting a prompt. Only a started turn acknowledges delivery.
export function finishDelivery(cwd: string, sid: string, route: TeamRoute, ids: number[], accepted: boolean) {
	const paths = resolveRepoPaths(cwd);
	if (!paths || !fs.existsSync(paths.dbPath)) return false;
	const key = worktreeKey(paths.toplevel);
	const db = openDb(paths.dbPath);
	try {
		return withImmediateTx(db, () => {
			if (!db.query("UPDATE team_runtime SET token=NULL,expires=0 WHERE worktree_key=? AND session_id=? AND pid=? AND pane=? AND token=?")
				.run(key, sid, route.pid, route.pane, route.token).changes) return false;
			if (accepted) {
				const consume = db.query("UPDATE wake_signals SET consumed_at=? WHERE id=? AND consumed_at IS NULL");
				for (const id of ids) consume.run(Date.now(), id);
			} else mainWakeBackoff.delete(worktreeKey(paths.commonDir));
			return true;
		});
	} finally { db.close(); }
}

export function pollWakeAndPendingWork(cwd: string, sessionId: string, replenish = false, route?: TeamRoute): PollWakeResult {
	const paths = resolveRepoPaths(cwd);
	if (!paths || !fs.existsSync(paths.dbPath)) return { shouldWake: false };
	const brRes = runGit(paths.toplevel, ["symbolic-ref", "--quiet", "--short", "HEAD"]);
	const branch = brRes.status === 0 ? brRes.stdout.trim() : "(detached)";
	const repoKey = worktreeKey(paths.commonDir);

	const key = worktreeKey(paths.toplevel);
	const permitted = (db: Database) => {
		if (!ownsSession(db, key, branch, sessionId, route?.pid)) return false;
		if (!route) return !sessionId.startsWith("agy:");
		return !!db.query("SELECT 1 FROM team_runtime r JOIN peers p USING(worktree_key,session_id) WHERE r.worktree_key=? " +
			"AND r.session_id=? AND r.pid=? AND p.tern_pane=r.pane AND r.pane=? AND p.agent_state='idle' AND r.expires<=?")
			.get(key, sessionId, route.pid, route.pane, Date.now());
	};
	let meta!: QueueMeta;
	let role: "main" | "dev" = "dev";
	let hasDirtyBoard = false;
	let todoFilePath: string | null = null;
	let todoSyncWarning: string | undefined;

	// Step 1: Reconcile stale locks & check dirty board (zero subprocesses)
	{
		const db = openDb(paths.dbPath, false);
		try {
			if (!permitted(db)) return { shouldWake: false };
			reconcileStaleLocks(db);
			meta = getMeta(db);
			role = branch === meta.target_branch ? "main" : "dev";
			// Skip the write transaction on idle ticks. Actual consumption still reselects under lock.
			if (role === "main") {
				hasDirtyBoard = Boolean(db.query("SELECT 1 FROM todo_tasks WHERE board_dirty = 1 LIMIT 1").get());
				if (!hasDirtyBoard) {
					if (meta.paused || db.query(BUSY_SQL).get()) return { shouldWake: false, role, branch };
					if (!meta.todo_auto_dispatch &&
						!db.query("SELECT 1 FROM wake_signals WHERE consumed_at IS NULL AND target_role = 'main' LIMIT 1").get() &&
						!db.query("SELECT 1 FROM merge_requests WHERE status IN ('QUEUED','APPROVED') LIMIT 1").get()) {
						return { shouldWake: false, role, branch };
					}
				}
			} else if (!db.query("SELECT 1 FROM wake_signals WHERE consumed_at IS NULL AND target_role = 'dev' AND target_branch = ? LIMIT 1").get(branch)) {
				return { shouldWake: false, role, branch };
			}
		} finally {
			db.close();
		}
	}

	// Step 2: Main branch unconditional board_dirty flush (even when paused or todo_auto_dispatch=false)
	if (role === "main" && hasDirtyBoard) {
		try {
			todoFilePath = resolveTodoFilePath(paths.toplevel, meta.todo_file);
		} catch {
			todoFilePath = null;
		}
		if (todoFilePath && fs.existsSync(todoFilePath)) {
			const now = Date.now();
			const flushEntry = dirtyFlushBackoff.get(repoKey);
			if (!flushEntry || now >= flushEntry.nextAllowedAt) {
				const warn = tryFlushTodoBoardNonFatal(paths.toplevel);
				if (warn) {
					todoSyncWarning = warn;
					const attempts = (flushEntry?.attempts ?? 0) + 1;
					dirtyFlushBackoff.set(repoKey, {
						attempts,
						nextAllowedAt: now + Math.min(60_000, 10_000 * Math.pow(2, attempts - 1)),
					});
				} else {
					dirtyFlushBackoff.delete(repoKey);
				}
			}
		}
	}

	const db = openDb(paths.dbPath, false);
	try {
		const plan = (): PollWakeResult => {
			meta = getMeta(db);
			role = branch === meta.target_branch ? "main" : "dev";

			if (role === "main") {
				if (meta.paused) {
					return { shouldWake: false, role, branch, ...(todoSyncWarning ? { todoSyncWarning } : {}) };
				}
				const busy = db.query(BUSY_SQL).get();
				if (busy) {
					return { shouldWake: false, role, branch, ...(todoSyncWarning ? { todoSyncWarning } : {}) };
				}

				const signals = db
					.query("SELECT id, request_id, message FROM wake_signals WHERE consumed_at IS NULL AND target_role = 'main' ORDER BY id ASC LIMIT 5")
					.all() as Array<{ id: number; request_id: number | null; message: string }>;

				// Priority 1: Merge review queue (always preempts TODO dispatch)
				const nextReq = db
					.query(
						"SELECT id, source_branch, head_sha, status, round FROM merge_requests WHERE status IN ('APPROVED','QUEUED') ORDER BY CASE WHEN status='APPROVED' THEN 0 ELSE 1 END, created_at ASC, id ASC LIMIT 1",
					)
					.get() as { id: number; source_branch: string; head_sha: string; status: string; round: number } | null;

				const now = Date.now();
				if (nextReq) {
					const wakeKey = `merge:${nextReq.id}:${nextReq.status}`;
					const prev = mainWakeBackoff.get(repoKey);
					const hasFreshSignalForReq = signals.some(s => s.request_id === nextReq.id);
					if (prev && prev.lastKey === wakeKey && now < prev.nextAllowedAt && !hasFreshSignalForReq) {
						return { shouldWake: false, role, branch, ...(todoSyncWarning ? { todoSyncWarning } : {}) };
					}

					const signalIds = signals.map(s => s.id);
					if (!route) for (const s of signals) {
						db.query("UPDATE wake_signals SET consumed_at = ? WHERE id = ?").run(now, s.id);
					}
					const attempts = prev && prev.lastKey === wakeKey && !hasFreshSignalForReq ? prev.attempts + 1 : 1;
					mainWakeBackoff.set(repoKey, {
						lastKey: wakeKey,
						attempts,
						nextAllowedAt: now + Math.min(60_000, 15_000 * Math.pow(2, attempts - 1)),
					});

					return {
						shouldWake: true,
						role,
						branch,
						kind: "merge",
						signalIds,
						signalId: signalIds[0],
						...(todoSyncWarning ? { todoSyncWarning } : {}),
						prompt:
							`[OMP 合入队列自动唤醒] 待处理单据 #${nextReq.id}（来源分支 \`${nextReq.source_branch}\`，提交 \`${nextReq.head_sha.slice(0, 7)}\`，当前状态 \`${nextReq.status}\`，第 ${nextReq.round} 轮）。\n` +
							`请按串行门禁流程执行：\n` +
							`1. 调用 \`merge_claim_next\` 原子认领该单据并获取代码审查差异命令；\n` +
							`2. 若状态为 \`REVIEWING\`，运行返回的 \`diff_cmd\` 审查代码变更，随后调用 \`merge_review_verdict\` 提交审校结论（通过为 \`approved\`，普通问题为 \`changes_requested\`，未解决的高风险或需人工裁决为 \`blocked_human\`）；\n` +
							`3. 若状态为 \`APPROVED\`，确认主工作树无未提交修改后调用 \`merge_execute_local\` 合入本地分支，按配置的 \`verify_cmd\` 执行构建验证，最后调用 \`merge_finalize_verify\` 归档结果。严禁自动执行 \`git push\`。`,
					};
				}

				// Consume stray main signals when merge queue is empty
				for (const s of signals) {
					db.query("UPDATE wake_signals SET consumed_at = ? WHERE id = ?").run(now, s.id);
				}

				// Priority 2: Idle TODO auto-dispatch (zero Python subprocesses)
				if (!meta.todo_auto_dispatch) {
					return { shouldWake: false, role, branch, ...(todoSyncWarning ? { todoSyncWarning } : {}) };
				}

				if (replenish) {
					// A crash can follow successful delivery. Restore the original owner of unfinished
					// development, never the current holder of a recycled branch name.
					const pending = db.query(
						"WITH jobs(target_branch, dir, task, mr) AS (" +
						"SELECT assigned_branch, assigned_worktree, id, NULL FROM todo_tasks " +
						"WHERE status IN ('ASSIGNED','IN_PROGRESS') AND merge_request_id IS NULL UNION ALL " +
						"SELECT source_branch, source_worktree, NULL, id FROM merge_requests WHERE status='CHANGES_REQUESTED') " +
						"SELECT j.*, p.omp_pid, p.session_id, p.worktree_key FROM jobs j JOIN peers p ON p.branch=j.target_branch " +
						"JOIN session_bindings b ON b.worktree_key=p.worktree_key AND b.session_id=p.session_id WHERE p.role='dev' " +
						"ORDER BY j.mr IS NULL, j.mr, j.task",
					).all() as Array<{ target_branch: string; dir: string; task: number | null; mr: number | null;
						session_id: string; worktree_key: string; omp_pid: number | null }>;
					const offline = pending.find(s => !isPidAlive(s.omp_pid) && !!s.dir && worktreeKey(s.dir) === s.worktree_key);
					if (offline) {
						const lastKey = `restart:${offline.target_branch}`;
						const prev = mainWakeBackoff.get(repoKey);
						if (prev?.lastKey === lastKey && now < prev.nextAllowedAt) return { shouldWake: false, role, branch };
						mainWakeBackoff.set(repoKey, { lastKey, attempts: 1, nextAllowedAt: now + 60_000 });
						if (!db.query("SELECT 1 FROM wake_signals WHERE target_role='dev' AND target_branch=? AND consumed_at IS NULL LIMIT 1").get(offline.target_branch)) {
							const ref = offline.mr ? `返工单 #${offline.mr}` : `看板任务 [T${offline.task}]`;
							enqueueWake(db, "dev", offline.target_branch, offline.mr, offline.mr ? "changes_requested" : "task_assigned",
								`[原会话恢复] ${ref} 尚未完成。先查询队列和看板核对归属，检查现有改动，继续未完成部分，不要重做或覆盖已有工作。`);
						}
						return { shouldWake: true, role, branch, kind: "member_needed", memberBranch: offline.target_branch, memberSessionId: offline.session_id };
					}
				}

				let resolvedTodoPath: string;
				try {
					resolvedTodoPath = resolveTodoFilePath(paths.toplevel, meta.todo_file);
				} catch {
					return { shouldWake: false, role, branch, ...(todoSyncWarning ? { todoSyncWarning } : {}) };
				}
				if (!fs.existsSync(resolvedTodoPath)) {
					return { shouldWake: false, role, branch, ...(todoSyncWarning ? { todoSyncWarning } : {}) };
				}

				let stat: fs.Stats;
				try {
					stat = fs.statSync(resolvedTodoPath);
				} catch {
					return { shouldWake: false, role, branch, ...(todoSyncWarning ? { todoSyncWarning } : {}) };
				}

				const cooldownMs = meta.todo_cooldown_sec * 1000;
				if (now - stat.mtimeMs < cooldownMs) {
					return { shouldWake: false, role, branch, ...(todoSyncWarning ? { todoSyncWarning } : {}) };
				}

				const pendingRows = db.query("SELECT id FROM todo_tasks WHERE status = 'PENDING'").all() as Array<{ id: number }>;
				const pendingTaskIds = new Set(pendingRows.map(r => Number(r.id)));
				if (!quickScanPendingTodoCards(resolvedTodoPath, meta.todo_columns, pendingTaskIds)) {
					return { shouldWake: false, role, branch, ...(todoSyncWarning ? { todoSyncWarning } : {}) };
				}

				// Light SQLite eligibility check for online idle clean dev peers without active MR or active todo task
				const devPeers = db
					.query(
						"SELECT branch, omp_pid, agent_state, dirty, session_id, updated_at FROM peers JOIN session_bindings USING(worktree_key,session_id) WHERE role = 'dev' AND branch != ? AND branch != '(detached)' AND agent_state = 'idle' AND omp_pid IS NOT NULL AND dirty = 0",
					)
					.all(meta.target_branch) as Array<{ branch: string; omp_pid: number; agent_state: string; dirty: number; session_id: string; updated_at: number }>;

				const activeMrBranches = new Set(
					(
						db
							.query(
								"SELECT DISTINCT source_branch FROM merge_requests WHERE status IN ('QUEUED','REVIEWING','CHANGES_REQUESTED','BLOCKED_HUMAN','APPROVED','MERGING','VERIFYING')",
							)
							.all() as Array<{ source_branch: string }>
					).map(r => r.source_branch),
				);
				const activeTaskBranches = new Set(
					(
						db
							.query(
								"SELECT DISTINCT assigned_branch FROM todo_tasks WHERE status IN ('ASSIGNED','IN_PROGRESS','IN_REVIEW','BLOCKED') AND assigned_branch != ''",
							)
							.all() as Array<{ assigned_branch: string }>
					).map(r => r.assigned_branch),
				);

				const eligibleBranches = devPeers
					.filter(p => (!p.session_id.startsWith("agy:") || now - p.updated_at <= 20_000) && isPidAlive(Number(p.omp_pid)) && !activeMrBranches.has(p.branch) && !activeTaskBranches.has(p.branch))
					.map(p => p.branch)
					.sort();

				if (!replenish && eligibleBranches.length === 0) {
					return { shouldWake: false, role, branch, ...(todoSyncWarning ? { todoSyncWarning } : {}) };
				}

				const eligibleSig = eligibleBranches.join(",");
				const todoWakeKey = `todo:${Math.floor(stat.mtimeMs)}:${meta.member_agent}:${eligibleSig}`;
				const prev = mainWakeBackoff.get(repoKey);
				if (prev && prev.lastKey === todoWakeKey && now < prev.nextAllowedAt) {
					return { shouldWake: false, role, branch, ...(todoSyncWarning ? { todoSyncWarning } : {}) };
				}
				const attempts = prev && prev.lastKey === todoWakeKey ? prev.attempts + 1 : 1;
				mainWakeBackoff.set(repoKey, {
					lastKey: todoWakeKey,
					attempts,
					nextAllowedAt: now + Math.min(60_000, 15_000 * Math.pow(2, attempts - 1)),
				});

				if (!eligibleBranches.length) return { shouldWake: true, role, branch, kind: "member_needed" };
				return {
					shouldWake: true,
					role,
					branch,
					kind: "todo_dispatch",
					...(todoSyncWarning ? { todoSyncWarning } : {}),
					prompt:
						`[OMP 看板空闲值守唤醒] 合入队列当前空闲，\`${meta.todo_file}\` 存在待做卡片且已满 ${meta.todo_cooldown_sec}s 防草稿冷却期，候选空闲开发分支：${eligibleBranches.map(b => `\`${b}\``).join("、")}。\n` +
						`请按主分支统筹流程执行：\n` +
						`1. 先调用 \`todo_list_board\` 核实实时工作树干净状态（含未跟踪文件检测）与所有待做卡片；\n` +
						`2. 结合各合格空闲分支的职责与待做任务内容，调用 \`todo_assign_existing\` 合理分配任务（单次分配数量不得超过当前 \`dispatchable=true\` 的可用工作树数量）；\n` +
						`3. 若核实后当前无满足全部 5 条准入条件的分支，直接简短汇报原因并结束等待。`,
				};
			}

			// Dev branch wake signals
			assertWorkOrigin(db, branch, worktreeKey(paths.toplevel));
			const devSignals = db
				.query("SELECT id, kind, message FROM wake_signals WHERE consumed_at IS NULL AND target_role = 'dev' AND target_branch = ? ORDER BY id ASC LIMIT 5")
				.all(branch) as Array<{ id: number; kind: string; message: string }>;
			if (devSignals.length === 0) return { shouldWake: false, role, branch };
			const ts = Date.now();
			const signalIds = devSignals.map(s => s.id);
			if (!route) for (const s of devSignals) {
				db.query("UPDATE wake_signals SET consumed_at = ? WHERE id = ?").run(ts, s.id);
			}
			const combined = devSignals.map(s => s.message).join("\n\n");
			const hasHumanRejected = devSignals.some(s => s.kind === "human_rejected");
			const hasTaskAssigned = devSignals.some(s => s.kind === "task_assigned");
			const allTaskAssigned = devSignals.every(s => s.kind === "task_assigned" || s.kind === "initial");

			let kind: PollWakeResult["kind"];
			let prompt: string;
			if (hasHumanRejected) {
				if (hasTaskAssigned) {
					kind = "task_assigned";
					prompt = `${combined}\n\n上述历史合入单已被人工驳回，请忽略旧单据并仅按最新派发的新任务开工。`;
				} else {
					kind = "human_rejected";
					prompt = `${combined}\n\n上述单据已被人工驳回并终止本轮合入，请等待人工进一步指示或主分支派发新任务。`;
				}
			} else if (allTaskAssigned) {
				kind = "task_assigned";
				prompt = combined;
			} else {
				kind = "rework";
				prompt = `${combined}\n\n请完成修复与自测、提交新的 Git Commit 后，调用 \`merge_submit\` 重新提单。`;
			}
			return {
				shouldWake: true,
				role,
				branch,
				kind,
				signalIds,
				signalId: signalIds[0],
				prompt,
			};
		};
		return withImmediateTx(db, () => {
			if (!permitted(db)) return { shouldWake: false };
			const result = plan();
			if (route && result.shouldWake) {
				db.query("UPDATE team_runtime SET token=?,expires=? WHERE worktree_key=?")
					.run(route.token, Date.now() + 45_000, key);
			}
			return result;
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
		assertBoardUntouched(changedFiles, meta.todo_file);

		const conflict = checkMergeConflict(paths.toplevel, meta.target_branch, headSha);
		const sensitiveHits = matchSensitiveFiles(changedFiles, meta.blocked_globs);

		return withImmediateTx(db, () => {
			const sameSha = db
				.query(
					"SELECT * FROM merge_requests WHERE source_branch = ? AND head_sha = ? AND status IN ('QUEUED','REVIEWING','CHANGES_REQUESTED','BLOCKED_HUMAN','APPROVED','MERGING','VERIFYING') ORDER BY id DESC LIMIT 1",
				)
				.get(branch, headSha) as any;
			if (sameSha) {
				return { duplicate: true, request: mapRequestRow(sameSha), mainOmpPid: null };
			}

			assertWorkOrigin(db, branch, worktreeKey(paths.toplevel));
			const prevRows = db
				.query("SELECT id, status, round, max_rounds, todo_task_id FROM merge_requests WHERE source_branch = ? AND status IN ('QUEUED','CHANGES_REQUESTED','BLOCKED_HUMAN','APPROVED') ORDER BY id DESC")
				.all(branch) as Array<{ id: number; status: string; round: number; max_rounds: number; todo_task_id: number | null }>;
			let nextRound = 1;
			let inheritedTaskId: number | null = null;
			const ts = Date.now();
			// Clear any unconsumed dev wake signals so IRC + SQLite dual-channel never double-fires after rework is submitted
			db.query("UPDATE wake_signals SET consumed_at = ? WHERE consumed_at IS NULL AND target_role = 'dev' AND target_branch = ?").run(ts, branch);
			for (const pr of prevRows) {
				if (pr.status === "BLOCKED_HUMAN" && pr.round >= pr.max_rounds) {
					throw new Error(`单据 #${pr.id} 已到轮次上限且待人工处理，不可用新提交替代。`);
				}
				nextRound = Math.max(nextRound, pr.status === "CHANGES_REQUESTED" ? pr.round + 1 : pr.round);
				if (inheritedTaskId === null && pr.todo_task_id !== null && pr.todo_task_id !== undefined) {
					inheritedTaskId = Number(pr.todo_task_id);
				}
				db.query("UPDATE merge_requests SET status = 'SUPERSEDED', updated_at = ? WHERE id = ?").run(ts, pr.id);
				logEvent(db, pr.id, `dev:${branch}`, "supersede", pr.status, "SUPERSEDED", `被新提交 ${headSha.slice(0, 7)} 取代`);
			}

			// Link active todo_task in SQLite ONLY (never touch TODO.md from dev branch)
			const activeTask = db
				.query("SELECT id, status FROM todo_tasks WHERE assigned_branch = ? AND status IN ('ASSIGNED', 'IN_PROGRESS') ORDER BY id DESC LIMIT 1")
				.get(branch) as { id: number; status: string } | null;
			let linkedTaskId: number | null = activeTask ? Number(activeTask.id) : null;
			if (linkedTaskId === null && inheritedTaskId !== null) {
				const inhRow = db
					.query("SELECT id FROM todo_tasks WHERE id = ? AND assigned_branch = ? AND status IN ('BLOCKED', 'IN_REVIEW')")
					.get(inheritedTaskId, branch) as { id: number } | null;
				if (inhRow) linkedTaskId = Number(inhRow.id);
			}

			let initialStatus: MergeStatus = "QUEUED";
			let feedback = "";
			if (sensitiveHits.length > 0 && !meta.judge_model) {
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
					"INSERT INTO merge_requests(source_branch, source_worktree, target_branch, head_sha, base_sha, status, round, max_rounds, summary, test_notes, changed_files_json, sensitive_hits_json, conflict_status, review_feedback, todo_task_id, created_at, updated_at) " +
						"VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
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
					linkedTaskId,
					ts,
					ts,
				);
			const reqId = Number(ins.lastInsertRowid);
			if (linkedTaskId !== null) {
				if (initialStatus === "BLOCKED_HUMAN") {
					db.query("UPDATE todo_tasks SET status = 'BLOCKED', merge_request_id = ?, board_dirty = 1, updated_at = ? WHERE id = ?").run(
						reqId,
						ts,
						linkedTaskId,
					);
				} else {
					db.query(
						"UPDATE todo_tasks SET status = CASE WHEN status = 'ASSIGNED' THEN 'IN_PROGRESS' ELSE status END, merge_request_id = ?, board_dirty = 1, updated_at = ? WHERE id = ?",
					).run(reqId, ts, linkedTaskId);
				}
			}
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
			const mainPeer = db.query("SELECT worktree_path FROM peers JOIN session_bindings USING(worktree_key,session_id) WHERE role='main' AND branch=? ORDER BY updated_at DESC LIMIT 1").get(meta.target_branch) as { worktree_path: string } | null;
			const mainPid = mainPeer ? boundPid(db, meta.target_branch, mainPeer.worktree_path) : null;
			const created = db.query("SELECT * FROM merge_requests WHERE id = ?").get(reqId);
			return { duplicate: false, request: mapRequestRow(created), mainOmpPid: mainPid };
		});
	} finally {
		db.close();
	}
}

export function claimNextRequest(cwd: string, force = false, ownerPid = process.pid): {
	claimed: boolean;
	reason?: string;
	request?: MergeRequestRecord;
	meta?: QueueMeta;
	todoSyncWarning?: string;
} {
	const paths = resolveRepoPaths(cwd);
	if (!paths) throw new Error(`目录不是有效的 Git 工作树: ${cwd}`);
	let out: {
		claimed: boolean;
		reason?: string;
		request?: MergeRequestRecord;
		meta?: QueueMeta;
		todoSyncWarning?: string;
	};
	const db = openDb(paths.dbPath, false);
	try {
		const before = getMeta(db);
		const { branch, headSha } = assertMainBranch(paths.toplevel, before, "认领单据");
		reconcileStaleLocks(db);
		// Git can take seconds. Check immutable commits, then reselect the winner under the writer lock.
		const candidate = (force || !before.paused) && !db.query(BUSY_SQL).get() ? db.query(NEXT_SQL).get() as MergeRequestRecord | null : null;
		const checked = candidate && {
			conflict: checkMergeConflict(paths.toplevel, headSha, candidate.head_sha),
			...computeChangedFiles(paths.toplevel, headSha, candidate.head_sha),
		};
		if (checked) assertUnchangedMain(paths.toplevel, branch, headSha);
		out = withImmediateTx(db, () => {
			const meta = getMeta(db);
			if (meta.target_branch !== branch) throw new Error("目标分支已变化，请重新认领。");
			if (meta.paused && !force) return { claimed: false, reason: `队列已暂停 ${meta.pause_reason}`.trim() };
			const busy = db.query(BUSY_SQL).get() as { id: number; status: string } | null;
			if (busy) return { claimed: false, reason: `单据 #${busy.id} 正处于 ${busy.status} 阶段` };
			const row = db.query(NEXT_SQL).get() as MergeRequestRecord | null;
			if (!row) return { claimed: false, reason: "队列为空" };
			if (!candidate || !checked || row.id !== candidate.id || row.status !== candidate.status ||
				row.head_sha !== candidate.head_sha || row.updated_at !== candidate.updated_at || row.target_branch !== branch) {
				return { claimed: false, reason: "预检期间候选单据已变化，请重新认领。" };
			}
			const ts = Date.now();
			db.query("UPDATE wake_signals SET consumed_at = ? WHERE consumed_at IS NULL AND target_role = 'main'").run(ts);
			const reqId = Number(row.id);
			const { conflict, baseSha, files: changedFiles } = checked;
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
				syncTodoTaskOnMrChange(db, reqId, nextSt, Number(row.round ?? 1), fb);
				logEvent(db, reqId, "main", "conflict_precheck_failed", row.status, nextSt, fb);
				if (nextSt === "CHANGES_REQUESTED") {
					enqueueWake(db, "dev", row.source_branch, reqId, "changes_requested", `[合入队列] 单据 #${reqId} 冲突打回：${fb}`);
				}
				return { claimed: false, reason: fb, request: mapRequestRow(db.query("SELECT * FROM merge_requests WHERE id = ?").get(reqId)) };
			}

			if (sensitiveHits.length > 0 && !row.human_override && !meta.judge_model) {
				const fb = `命中敏感路径保护 (${sensitiveHits.slice(0, 5).join(", ")})，已挂起等待人工放行。`;
				db.query("UPDATE merge_requests SET status = 'BLOCKED_HUMAN', base_sha = ?, conflict_status = 'clean', sensitive_hits_json = ?, review_feedback = ?, claimed_by_pid = NULL, updated_at = ? WHERE id = ?").run(
					baseSha,
					JSON.stringify(sensitiveHits),
					fb,
					ts,
					reqId,
				);
				syncTodoTaskOnMrChange(db, reqId, "BLOCKED_HUMAN", Number(row.round ?? 1), fb);
				logEvent(db, reqId, "main", "sensitive_path_blocked", row.status, "BLOCKED_HUMAN", fb);
				return { claimed: false, reason: fb, request: mapRequestRow(db.query("SELECT * FROM merge_requests WHERE id = ?").get(reqId)) };
			}

			const newSt: MergeStatus = row.status === "APPROVED" ? "APPROVED" : "REVIEWING";
			db.query("UPDATE merge_requests SET status = ?, base_sha = ?, conflict_status = 'clean', changed_files_json = ?, sensitive_hits_json = ?, claimed_by_pid = ?, updated_at = ? WHERE id = ?").run(
				newSt,
				baseSha,
				JSON.stringify(changedFiles),
				JSON.stringify(sensitiveHits),
				ownerPid,
				ts,
				reqId,
			);
			syncTodoTaskOnMrChange(db, reqId, newSt, Number(row.round ?? 1));
			logEvent(db, reqId, "main", "claim", row.status, newSt, `PID ${ownerPid} 认领处理`);
			const claimedRequest = mapRequestRow(db.query("SELECT * FROM merge_requests WHERE id = ?").get(reqId));
			return { claimed: true, request: claimedRequest, meta };
		});
	} finally {
		db.close();
	}
	if (out.claimed && out.request?.status === "REVIEWING") {
		const req = out.request;
		const plan = buildReviewPlan(paths.toplevel, req.base_sha, req.head_sha, req.changed_files);
		req.diff_cmd = plan.cmd;
		req.diff_review = plan;
		if (out.meta?.judge_policy === "tiered" && out.meta.judge_model && !req.human_override) {
			req.review_guidance = "只审本地合入，禁止自动推送或操作实机。主审独立核对完整差异及调用方，列出通过的检查和未解决问题。" +
				"文档、界面按实际影响验证；算法和业务变更给出相关回归；运动、压力、夹具及保护路径逐项说明保护是否保留，提供专项及异常路径回归。" +
				"削弱急停、联锁、运动授权等保护或需用户决策必须 blocked_human；可修缺陷 changes_requested。缺证据先对锁定 SHA 补验，禁止照抄原报告重投。";
		}
	}
	const todoSyncWarning = tryFlushTodoBoardNonFatal(paths.toplevel);
	if (todoSyncWarning) out.todoSyncWarning = todoSyncWarning;
	return out;
}

function requireReadableReview(cwd: string, row: MergeRequestRecord): void {
	const cfg = resolveExtensionConfig(process.env);
	if (!cfg.ok) {
		throw new Error(`外部审查扩展配置无效（${cfg.message}），禁止 approved；请转 blocked_human。`);
	}
	if (!cfg.reviewProvider) return;
	const [exe, ...prefixArgs] = cfg.reviewProvider;
	const output = spawnSync(exe!, [...prefixArgs, "verify", "--cwd", cwd, "--base", row.base_sha, "--head", row.head_sha], {
		windowsHide: true,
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

type ReviewVerdict = "approved" | "changes_requested" | "blocked_human";
type ReviewGuard = (db: Database, paths: RepoPaths, meta: QueueMeta) => void;
type JudgeReceipt = { model: string; policy: JudgePolicy; request: MergeRequestRecord; mainHead: string; policyTime: number };

// The agent still reviews the complete diff. The judge classifies its report, not the code.
// Never await a network call with a queue transaction open.
export async function reviewWithJudge(cwd: string, requestId: number, verdict: ReviewVerdict, feedback: string,
	decide: (model: string, request: MergeRequestRecord, policy: JudgePolicy) => Promise<JudgeDecision>, sessionId?: string | ReviewGuard) {
	const guard = typeof sessionId === "function" ? sessionId : undefined;
	if (verdict !== "approved") return commitVerdict(cwd, requestId, verdict, feedback, undefined, guard);
	const paths = resolveRepoPaths(cwd);
	if (!paths) throw new Error(`目录不是有效的 Git 工作树: ${cwd}`);
	const db = openDb(paths.dbPath, false);
	let receipt: JudgeReceipt | undefined;
	try {
		const meta = getMeta(db);
		guard?.(db, paths, meta);
		if (meta.judge_model || meta.judge_policy === "tiered") {
			const { headSha } = assertMainBranch(paths.toplevel, meta, "请求 judge 审批");
			const row = db.query("SELECT * FROM merge_requests WHERE id = ?").get(requestId) as any;
			if (!row || row.status !== "REVIEWING" || row.target_branch !== meta.target_branch) throw new Error("单据尚未认领或已变化。");
			if (!row.human_override) {
				if (meta.judge_policy === "tiered" && (!meta.judge_model || !meta.verify_cmd.trim())) {
					return commitVerdict(cwd, requestId, "blocked_human", "分级审批缺少 judge 或合入验证命令，未放行。", undefined, guard);
				}
				if (meta.paused || row.round > row.max_rounds || row.conflict_status !== "clean") {
					return commitVerdict(cwd, requestId, "blocked_human", "暂停、熔断或冲突单据不可自动批准。", undefined, guard);
				}
				const request = mapRequestRow(row);
				request.sensitive_hits = matchSensitiveFiles(request.changed_files, meta.blocked_globs);
				receipt = { model: meta.judge_model, policy: meta.judge_policy, request, mainHead: headSha, policyTime: meta.updated_at };
			}
		}
	} finally {
		db.close();
	}
	if (!receipt) return commitVerdict(cwd, requestId, verdict, feedback, undefined, guard);
	let decision: JudgeDecision;
	try {
		const plan = buildReviewPlan(paths.toplevel, receipt.request.base_sha, receipt.request.head_sha, receipt.request.changed_files);
		decision = plan.mode === "blocked" ? { approved: false, reason: "差异审查不可用" } : await decide(receipt.model, receipt.request, receipt.policy);
	} catch {
		// Provider exceptions can contain credentials and request payloads.
		decision = { approved: false, reason: "模型不可用、调用失败或超时" };
	}
	if (typeof sessionId === "string") assertBoundSession(cwd, sessionId);
	const note = `[judge ${receipt.model} · ${decision.reason}] ${feedback.trim()}`;
	const result = decision.approved ? "approved" : decision.followup ?? "blocked_human";
	return commitVerdict(cwd, requestId, result, note, receipt, guard);
}

export function recordVerdict(cwd: string, requestId: number, verdict: ReviewVerdict, feedback: string) {
	return commitVerdict(cwd, requestId, verdict, feedback);
}

function commitVerdict(
	cwd: string,
	requestId: number,
	verdict: ReviewVerdict | "supplement",
	feedback: string,
	judge?: JudgeReceipt,
	guard?: ReviewGuard,
): { request: MergeRequestRecord; devOmpPid: number | null; todoSyncWarning?: string } {
	const paths = resolveRepoPaths(cwd);
	if (!paths) throw new Error(`目录不是有效的 Git 工作树: ${cwd}`);
	let out: { request: MergeRequestRecord; devOmpPid: number | null; todoSyncWarning?: string };
	const db = openDb(paths.dbPath, false);
	try {
		const meta = getMeta(db);
		assertMainBranch(paths.toplevel, meta, "提交审校结论");
		let candidate: MergeRequestRecord | undefined;
		if (verdict === "approved") {
			const row = db.query("SELECT * FROM merge_requests WHERE id = ?").get(requestId) as any;
			if (!row) throw new Error("未找到合入单据 #" + requestId);
			if (row.status !== "REVIEWING") {
				throw new Error(`单据 #${requestId} 当前状态为 ${row.status}，必须先 claim 进入 REVIEWING 状态后才能提交审校结论。`);
			}
			candidate = mapRequestRow(row);
			try {
				requireReadableReview(paths.toplevel, candidate);
			} catch (err) {
				if (!judge) throw err;
				verdict = "blocked_human";
				feedback = `外部审查校验未通过。${feedback}`;
			}
		}
		const now = judge && branchHead(paths.toplevel);
		const mainStillMatches = !judge || (now?.branch === judge.request.target_branch && now.headSha === judge.mainHead);
		out = withImmediateTx(db, () => {
			guard?.(db, paths, getMeta(db));
			const row = db.query("SELECT * FROM merge_requests WHERE id = ?").get(requestId) as any;
			if (!row) throw new Error(`未找到单据 #${requestId}`);
			if (row.status !== "REVIEWING") {
				throw new Error(`单据 #${requestId} 当前状态为 ${row.status}，必须处于 REVIEWING 状态才能提交审校结论。`);
			}
			const policy = getMeta(db);
			if (judge) {
				const original = judge.request;
				if (row.head_sha !== original.head_sha || row.base_sha !== original.base_sha || row.updated_at !== original.updated_at ||
					row.round !== original.round || row.claimed_by_pid !== original.claimed_by_pid || row.target_branch !== original.target_branch) {
					throw new Error("judge 等待期间单据已变化，未写入旧结论。");
				}
				if (policy.paused || policy.updated_at !== judge.policyTime || policy.judge_model !== judge.model || policy.judge_policy !== judge.policy ||
					policy.target_branch !== original.target_branch || !mainStillMatches) {
					verdict = "blocked_human";
					feedback = `审批期间队列配置或主树基线变化，未放行。${feedback}`;
				}
			}
			let fb = feedback.trim();
			let nextSt: MergeStatus;
			if (verdict === "approved") {
				if (!row.human_override && !judge && (policy.judge_model || policy.judge_policy === "tiered" || matchSensitiveFiles(JSON.parse(row.changed_files_json), policy.blocked_globs).length)) {
					throw new Error("未经 judge 审批或人工授权，禁止批准。");
				}
				if (candidate?.base_sha !== row.base_sha || candidate?.head_sha !== row.head_sha) throw new Error("审查范围已变化，请重新认领。");
				nextSt = "APPROVED";
			} else if (verdict === "blocked_human") nextSt = "BLOCKED_HUMAN";
			else if (Number(row.round) >= Number(row.max_rounds)) {
				nextSt = "BLOCKED_HUMAN";
				fb = `[已达最大打回轮次 ${row.round}/${row.max_rounds}，转人工介入] ${fb}`.trim();
			} else if (verdict === "supplement") {
				// Missing evidence is main's job. Keep the same SHA, release the lease, and share the rework budget.
				nextSt = "QUEUED";
				enqueueWake(db, "main", row.target_branch, requestId, "review_ready", `单据 #${requestId} 请主审补验后重审，禁止重复送审原报告。`);
			} else nextSt = "CHANGES_REQUESTED";

			const round = Number(row.round) + (nextSt === "QUEUED" ? 1 : 0);
			db.query("UPDATE merge_requests SET status = ?, review_feedback = ?, round = ?, claimed_by_pid = NULL, updated_at = ? WHERE id = ?").run(
				nextSt,
				fb,
				round,
				Date.now(),
				requestId,
			);
			syncTodoTaskOnMrChange(db, requestId, nextSt, round, fb);
			logEvent(db, requestId, judge ? "judge" : "main", `verdict:${verdict}`, row.status, nextSt, fb.slice(0, 240));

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
				devPid = boundPid(db, row.source_branch, row.source_worktree);
			}
			return {
				request: mapRequestRow(db.query("SELECT * FROM merge_requests WHERE id = ?").get(requestId)),
				devOmpPid: devPid,
			};
		});
	} finally {
		db.close();
	}
	const todoSyncWarning = tryFlushTodoBoardNonFatal(paths.toplevel);
	if (todoSyncWarning) out.todoSyncWarning = todoSyncWarning;
	return out;
}

export function executeLocalMerge(cwd: string, requestId: number, ownerPid = process.pid): {
	ok: boolean;
	verifyCmd: string;
	request: MergeRequestRecord;
	error?: string;
	todoSyncWarning?: string;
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
			row = db.query("SELECT * FROM merge_requests WHERE id = ?").get(requestId);
			if (!row) throw new Error(`未找到单据 #${requestId}`);
			if (row.status !== "APPROVED") {
				throw new Error(`单据 #${requestId} 状态为 ${row.status}，须先通过审校 (APPROVED) 才能合入。`);
			}
			if (row.target_branch !== branch) throw new Error("单据目标分支已变化，请重新提单。");
			const { files } = computeChangedFiles(paths.toplevel, mainHeadSha, row.head_sha);
			assertUnchangedMain(paths.toplevel, branch, mainHeadSha);
			withImmediateTx(db, () => {
				meta = getMeta(db);
				if (meta.target_branch !== branch) throw new Error("目标分支已变化，请重新核对。");
				if (db.query(BUSY_SQL).get()) throw new Error("已有单据正在审校、合入或验证。");
				if (meta.judge_policy === "tiered" && !meta.verify_cmd.trim()) throw new Error("分级审批必须配置合入验证命令。");
				assertBoardUntouched(files, meta.todo_file);
				const changed = db.query(
					"UPDATE merge_requests SET status = 'MERGING', pre_merge_main_sha = ?, claimed_by_pid = ?, updated_at = ? " +
					"WHERE id = ? AND status = 'APPROVED' AND head_sha = ? AND target_branch = ? AND updated_at = ?",
				).run(mainHeadSha, ownerPid, Date.now(), requestId, row.head_sha, branch, row.updated_at);
				if (!changed.changes) throw new Error("预检期间放行单据已变化，请重新核对。");
				logEvent(db, requestId, "main", "begin_merge", row.status, "MERGING", `基线 ${mainHeadSha.slice(0, 7)} <- ${String(row.head_sha).slice(0, 7)}`);
			});
		} finally {
			db.close();
		}
	}

	let mergeOk = false;
	let mergeErr = "";
	const headSha = String(row.head_sha);
	if (meta.merge_strategy === "ff-first" || meta.merge_strategy === "ff-only") {
		const ff = runGit(paths.toplevel, ["merge", "--no-overwrite-ignore", "--ff-only", headSha], 30_000);
		if (ff.status === 0) mergeOk = true;
		else if (meta.merge_strategy === "ff-only") mergeErr = ff.stderr.trim() || ff.stdout.trim();
	}
	if (!mergeOk && (meta.merge_strategy === "ff-first" || meta.merge_strategy === "no-ff")) {
		const msg = `Merge branch '${row.source_branch}' (${headSha.slice(0, 7)}) via omp-merge #${requestId}`;
		const noff = runGit(paths.toplevel, ["merge", "--no-overwrite-ignore", "--no-ff", "-m", msg, headSha], 30_000);
		if (noff.status === 0) mergeOk = true;
		else {
			mergeErr = noff.stderr.trim() || noff.stdout.trim();
			runGit(paths.toplevel, ["merge", "--abort"], 15_000);
		}
	}

	let out: {
		ok: boolean;
		verifyCmd: string;
		request: MergeRequestRecord;
		error?: string;
		todoSyncWarning?: string;
	};
	const mergedHead = mergeOk ? branchHead(paths.toplevel).headSha : "";
	const db = openDb(paths.dbPath, false);
	try {
		out = withImmediateTx(db, () => {
			const ts = Date.now();
			if (!mergeOk) {
				const nextSt: MergeStatus = Number(row.round) >= Number(row.max_rounds) ? "BLOCKED_HUMAN" : "CHANGES_REQUESTED";
				const fb = `本地 git merge 冲突或失败，已自动 abort 恢复主树：${mergeErr}`;
				db.query("UPDATE merge_requests SET status = ?, review_feedback = ?, claimed_by_pid = NULL, updated_at = ? WHERE id = ?").run(nextSt, fb, ts, requestId);
				syncTodoTaskOnMrChange(db, requestId, nextSt, Number(row.round ?? 1), fb);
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

			const verifyCmd = meta.verify_cmd.trim();
			if (!verifyCmd) {
				db.query("UPDATE merge_requests SET status = 'MERGED', merged_sha = ?, verify_log = '未配置门禁命令，已完成本地合入', claimed_by_pid = NULL, updated_at = ? WHERE id = ?").run(
					mergedHead,
					ts,
					requestId,
				);
				syncTodoTaskOnMrChange(db, requestId, "MERGED", Number(row.round ?? 1));
				logEvent(db, requestId, "main", "merged_no_verify", "MERGING", "MERGED", `合入提交 ${mergedHead.slice(0, 7)}`);
			} else {
				db.query("UPDATE merge_requests SET status = 'VERIFYING', merged_sha = ?, updated_at = ? WHERE id = ?").run(mergedHead, ts, requestId);
				syncTodoTaskOnMrChange(db, requestId, "VERIFYING", Number(row.round ?? 1));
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
	const todoSyncWarning = tryFlushTodoBoardNonFatal(paths.toplevel);
	if (todoSyncWarning) out.todoSyncWarning = todoSyncWarning;
	return out;
}

export function finalizeVerification(
	cwd: string,
	requestId: number,
	passed: boolean,
	logText: string,
): { request: MergeRequestRecord; rollbackNote: string; devOmpPid: number | null; todoSyncWarning?: string } {
	const paths = resolveRepoPaths(cwd);
	if (!paths) throw new Error(`目录不是有效的 Git 工作树: ${cwd}`);
	let row: any;
	let main: ReturnType<typeof currentBranchAndHead>;
	{
		const db = openDb(paths.dbPath, false);
		try {
			const meta = getMeta(db);
			main = assertMainBranch(paths.toplevel, meta, "完成门禁验证");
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
		const { headSha: curHead, dirty } = main;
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

	let out: { request: MergeRequestRecord; rollbackNote: string; devOmpPid: number | null; todoSyncWarning?: string };
	const db = openDb(paths.dbPath, false);
	try {
		out = withImmediateTx(db, () => {
			const ts = Date.now();
			let devPid: number | null = null;
			const active = db.query("SELECT 1 FROM merge_requests WHERE id = ? AND status = ? AND updated_at = ?").get(requestId, row.status, row.updated_at);
			if (!active) throw new Error("单据状态已变化，请人工核对门禁结果。");
			if (passed) {
				const { headSha: curHead } = main;
				if (!curHead || (row.merged_sha && curHead !== row.merged_sha)) throw new Error("主树 HEAD 与合入提交不符，请人工核对门禁结果。");
				db.query("UPDATE merge_requests SET status = 'MERGED', merged_sha = ?, verify_log = ?, claimed_by_pid = NULL, updated_at = ? WHERE id = ?").run(
					curHead,
					logText.trim() || "门禁验证通过 (0 errors)",
					ts,
					requestId,
				);
				syncTodoTaskOnMrChange(db, requestId, "MERGED", Number(row.round ?? 1));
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
				syncTodoTaskOnMrChange(db, requestId, nextSt, Number(row.round ?? 1), fullFb);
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
					devPid = boundPid(db, row.source_branch, row.source_worktree);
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
	const todoSyncWarning = tryFlushTodoBoardNonFatal(paths.toplevel);
	if (todoSyncWarning) out.todoSyncWarning = todoSyncWarning;
	return out;
}

export function getQueueSummary(cwd: string, readOnly = false): {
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
		if (!readOnly) reconcileStaleLocks(db);
		const meta = getMeta(db);
		const reqRows = db
			.query(
				"SELECT * FROM merge_requests ORDER BY CASE WHEN status IN ('BLOCKED_HUMAN','VERIFYING','MERGING','REVIEWING','APPROVED','QUEUED','CHANGES_REQUESTED') THEN 0 ELSE 1 END, id DESC LIMIT 30",
			)
			.all() as any[];
		const peers = db.query("SELECT p.*, b.session_id AS binding FROM peers p LEFT JOIN session_bindings b USING(worktree_key) ORDER BY role DESC, branch ASC").all() as any[];
		return {
			initialized: true,
			meta,
			requests: reqRows.map(mapRequestRow),
			peers: peers.map(({ binding, ...p }) => {
				const online = !!binding && p.session_id === binding && (!binding.startsWith("agy:") || Date.now() - p.updated_at <= 20_000) && isPidAlive(p.omp_pid);
				return { ...p, online, session_id: binding, pid: online ? p.omp_pid : null, omp_pid: online && !binding.startsWith("agy:") ? p.omp_pid : null, agent_state: online ? p.agent_state : "offline" };
			}),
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
			if (!paused) {
				const queued = db
					.query(
						"SELECT id, source_branch, head_sha, target_branch FROM merge_requests " +
							"WHERE status IN ('APPROVED', 'QUEUED') ORDER BY CASE WHEN status='APPROVED' THEN 0 ELSE 1 END, created_at ASC, id ASC LIMIT 1",
					)
					.get() as { id: number; source_branch: string; head_sha: string; target_branch: string } | null;
				if (queued) {
					enqueueWake(
						db,
						"main",
						queued.target_branch,
						queued.id,
						"review_ready",
						`[合入队列] 队列已恢复运行，单据 #${queued.id} (${queued.source_branch} @ ${String(queued.head_sha).slice(0, 7)}) 待处理。`,
					);
				}
			}
			return getMeta(db);
		});
	} finally {
		db.close();
	}
}

export function humanGateOverride(
	cwd: string,
	requestId: number,
	action: "approve" | "reject" | "requeue",
	note = "",
	directMerge = false,
): MergeRequestRecord & { todoSyncWarning?: string } {
	const paths = resolveRepoPaths(cwd);
	if (!paths) throw new Error(`目录不是有效的 Git 工作树: ${cwd}`);
	const cleanNote = (note || "").trim();
	let updated: MergeRequestRecord & { todoSyncWarning?: string };
	const db = openDb(paths.dbPath, false);
	try {
		updated = withImmediateTx(db, () => {
			const row = db.query("SELECT * FROM merge_requests WHERE id = ?").get(requestId) as any;
			if (!row) throw new Error(`未找到单据 #${requestId}`);
			const oldSt = String(row.status) as MergeStatus;
			const ts = Date.now();
			let newSt: MergeStatus;

			if (action === "approve") {
				if (TERMINAL_STATUSES.includes(oldSt)) {
					throw new Error(`单据 #${requestId} 已处于终态 ${oldSt}，无法放行。`);
				}
				if (oldSt === "MERGING" || oldSt === "VERIFYING") {
					throw new Error(`单据 #${requestId} 正处于 ${oldSt} 阶段，请先完成验证或通过 merge_finalize_verify 回滚主树。`);
				}
				newSt = directMerge ? "APPROVED" : "QUEUED";
				db.query(
					"UPDATE merge_requests SET status = ?, human_override = 1, claimed_by_pid = NULL, review_feedback = CASE WHEN ? != '' THEN ? ELSE review_feedback END, updated_at = ? WHERE id = ?",
				).run(newSt, cleanNote, cleanNote, ts, requestId);
				syncTodoTaskOnMrChange(db, requestId, newSt, Number(row.round ?? 1), cleanNote);
				logEvent(db, requestId, "human", "approve", oldSt, newSt, cleanNote || (directMerge ? "人工直通放行" : "人工放行"));
				enqueueWake(db, "main", row.target_branch, requestId, "human_approved", `[合入队列] 单据 #${requestId} 已被人工放行，请继续处理。`);
			} else if (action === "reject") {
				if (oldSt === "MERGED") {
					throw new Error(`单据 #${requestId} 已完成合入，不能直接驳回。`);
				}
				if (oldSt === "SUPERSEDED") {
					throw new Error(`单据 #${requestId} 已被更新提交取代 (SUPERSEDED)，不能直接驳回。`);
				}
				if (oldSt === "MERGING" || oldSt === "VERIFYING") {
					throw new Error(
						`单据 #${requestId} 正处于 ${oldSt} 阶段，禁止直接驳回以免主树残留合入提交；请先执行 merge_finalize_verify(passed=false) 触发 git reset --keep 回滚。`,
					);
				}
				newSt = "REJECTED";
				const finalNote = cleanNote || "人工驳回单据";
				db.query("UPDATE merge_requests SET status = 'REJECTED', claimed_by_pid = NULL, review_feedback = ?, updated_at = ? WHERE id = ?").run(
					finalNote,
					ts,
					requestId,
				);
				syncTodoTaskOnMrChange(db, requestId, newSt, Number(row.round ?? 1), finalNote);
				logEvent(db, requestId, "human", "reject", oldSt, newSt, cleanNote || "人工驳回");
				enqueueWake(db, "dev", row.source_branch, requestId, "human_rejected", `[合入队列] 单据 #${requestId} 已被人工驳回：${cleanNote || "请核查"}`);
			} else {
				if (oldSt === "MERGED") {
					throw new Error(`单据 #${requestId} 已合入，无需重新入队。`);
				}
				if (oldSt === "SUPERSEDED") {
					throw new Error(`单据 #${requestId} 已被更新提交取代 (SUPERSEDED)，禁止重新入队。`);
				}
				if (oldSt === "MERGING" || oldSt === "VERIFYING") {
					throw new Error(
						`单据 #${requestId} 正处于 ${oldSt} 阶段，禁止直接重新入队以免主树残留合入提交；请先执行 merge_finalize_verify(passed=false) 回滚主树。`,
					);
				}
				newSt = "QUEUED";
				db.query("UPDATE merge_requests SET status = 'QUEUED', claimed_by_pid = NULL, updated_at = ? WHERE id = ?").run(ts, requestId);
				syncTodoTaskOnMrChange(db, requestId, newSt, Number(row.round ?? 1), cleanNote);
				logEvent(db, requestId, "human", "requeue", oldSt, newSt, cleanNote || "手动重新入队");
				enqueueWake(db, "main", row.target_branch, requestId, "review_ready", `[合入队列] 单据 #${requestId} (${row.source_branch} @ ${String(row.head_sha).slice(0, 7)}) 已重新入队待审。`);
			}
			return mapRequestRow(db.query("SELECT * FROM merge_requests WHERE id = ?").get(requestId));
		});
	} finally {
		db.close();
	}
	const todoSyncWarning = tryFlushTodoBoardNonFatal(paths.toplevel);
	if (todoSyncWarning) updated.todoSyncWarning = todoSyncWarning;
	return updated;
}

export function issueReworkOrder(
	cwd: string,
	sourceBranch: string,
	feedback: string,
): { request: MergeRequestRecord; devOmpPid: number | null; todoSyncWarning?: string } {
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

	let out: { request: MergeRequestRecord; devOmpPid: number | null; todoSyncWarning?: string };
	const db = openDb(paths.dbPath, false);
	try {
		const meta = getMeta(db);
		assertMainBranch(paths.toplevel, meta, "下发返工单");
		if (targetBr === meta.target_branch) {
			throw new Error(`不能向集成分支 ${meta.target_branch} 自身下发返工单。`);
		}
		const headSha = wt.head_sha || currentBranchAndHead(wt.path).headSha;
		const { baseSha, files: changedFiles } = computeChangedFiles(paths.toplevel, meta.target_branch, headSha);
		assertBoardUntouched(changedFiles, meta.todo_file);
		const sensitiveHits = matchSensitiveFiles(changedFiles, meta.blocked_globs);

		out = withImmediateTx(db, () => {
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
				const maxRounds = Number(existing.max_rounds ?? meta.max_rounds);
				if (existing.status === "BLOCKED_HUMAN" && prevRound >= maxRounds) {
					throw new Error(`单据 #${reqId} 已到轮次上限，请先人工裁决。`);
				}
				roundNum = existing.status === "CHANGES_REQUESTED" && existing.head_sha !== headSha ? prevRound + 1 : prevRound;
				const override = existing.head_sha === headSha ? existing.human_override : 0;
				if (sensitiveHits.length > 0 && !override && !meta.judge_model) {
					nextSt = "BLOCKED_HUMAN";
					finalFb = `[命中敏感路径保护 (${sensitiveHits.slice(0, 5).join(", ")})，转人工介入] ${fb}`;
				} else if (roundNum > maxRounds) {
					nextSt = "BLOCKED_HUMAN";
					finalFb = `[已达最大打回轮次 ${roundNum}/${maxRounds}，转人工介入] ${fb}`;
				}
				db.query(
					"UPDATE merge_requests SET status = ?, head_sha = ?, base_sha = ?, round = ?, human_override = ?, changed_files_json = ?, sensitive_hits_json = ?, review_feedback = ?, claimed_by_pid = NULL, updated_at = ? WHERE id = ?",
				).run(nextSt, headSha, baseSha, roundNum, override, JSON.stringify(changedFiles), JSON.stringify(sensitiveHits), finalFb, ts, reqId);
				syncTodoTaskOnMrChange(db, reqId, nextSt, roundNum, finalFb);
				logEvent(db, reqId, "main", "issue_rework", existing.status, nextSt, finalFb.slice(0, 240));
			} else {
				if (sensitiveHits.length > 0 && !meta.judge_model) {
					nextSt = "BLOCKED_HUMAN";
					finalFb = `[命中敏感路径保护 (${sensitiveHits.slice(0, 5).join(", ")})，转人工介入] ${fb}`;
				}
				const activeTask = db
					.query(
						"SELECT id FROM todo_tasks WHERE assigned_branch = ? AND status IN ('ASSIGNED', 'IN_PROGRESS', 'IN_REVIEW', 'BLOCKED') ORDER BY id DESC LIMIT 1",
					)
					.get(targetBr) as { id: number } | null;
				const linkedTaskId = activeTask ? Number(activeTask.id) : null;
				const ins = db
					.query(
						"INSERT INTO merge_requests(source_branch, source_worktree, target_branch, head_sha, base_sha, status, round, max_rounds, summary, test_notes, changed_files_json, sensitive_hits_json, conflict_status, review_feedback, todo_task_id, created_at, updated_at) " +
							"VALUES(?, ?, ?, ?, ?, ?, 1, ?, '主分支主动下发返工单', '', ?, ?, 'unknown', ?, ?, ?, ?)",
					)
					.run(
						targetBr,
						wt.path,
						meta.target_branch,
						headSha,
						baseSha,
						nextSt,
						meta.max_rounds,
						JSON.stringify(changedFiles),
						JSON.stringify(sensitiveHits),
						finalFb,
						linkedTaskId,
						ts,
						ts,
					);
				reqId = Number(ins.lastInsertRowid);
				if (linkedTaskId !== null) {
					syncTodoTaskOnMrChange(db, reqId, nextSt, 1, finalFb);
				}
				logEvent(db, reqId, "main", "issue_rework", null, nextSt, finalFb.slice(0, 240));
			}

			let devPid: number | null = null;
			if (nextSt === "CHANGES_REQUESTED") {
				enqueueWake(
					db,
					"dev",
					targetBr,
					reqId,
					"changes_requested",
					`[主分支返工单 #${reqId}] 针对分支 ${targetBr} (${headSha.slice(0, 7)}，第 ${roundNum} 轮) 的返工要求：\n${finalFb}`,
				);
				devPid = boundPid(db, targetBr, wt.path);
			}
			return {
				request: mapRequestRow(db.query("SELECT * FROM merge_requests WHERE id = ?").get(reqId)),
				devOmpPid: devPid,
			};
		});
	} finally {
		db.close();
	}
	const todoSyncWarning = tryFlushTodoBoardNonFatal(paths.toplevel);
	if (todoSyncWarning) out.todoSyncWarning = todoSyncWarning;
	return out;
}
