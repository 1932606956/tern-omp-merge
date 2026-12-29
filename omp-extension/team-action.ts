import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import {
	applyConfigImport, bindingFor, claimNextRequest, executeLocalMerge, finalizeVerification,
	getConfigInspection, getMeta, issueReworkOrder, openDb, planAndUpdateConfig, planConfigImport,
	resolveRepoPaths, runGit, submitMergeRequest, todoAdd, todoAssign, todoStatus, worktreeKey,
	type ConfigImportMode, type QueueConfigPatch,
} from "./store";
import { acpSession } from "./team";
import { launchMember } from "./members";

function positive(value?: string) {
	if (!value || !/^[1-9]\d*$/.test(value) || !Number.isSafeInteger(Number(value))) throw new Error("需要正整数编号。");
	return Number(value);
}

function parseTestPathsArg(raw?: string): string[] | undefined {
	if (!raw || !raw.trim() || raw === "--export") return undefined;
	const trimmed = raw.trim();
	if (trimmed.startsWith("[")) {
		const parsed = JSON.parse(trimmed);
		if (!Array.isArray(parsed) || !parsed.every(x => typeof x === "string")) {
			throw new Error("test_paths 必须为字符串 JSON 数组。");
		}
		return parsed;
	}
	return trimmed.split(",").map(s => s.trim()).filter(Boolean);
}

function parseJsonArg(raw?: string): Record<string, unknown> {
	const text = raw === "-" ? fs.readFileSync(0, "utf8") : (raw ?? "");
	if (!text.trim()) throw new Error("config-update 需要传入 JSON 补丁对象（或传 - 从标准输入读取）。");
	let parsed: unknown;
	try {
		parsed = JSON.parse(text.replace(/^\uFEFF/, ""));
	} catch {
		throw new Error("config-update 参数不是合法的 JSON 对象。");
	}
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
		throw new Error("config-update 参数必须是 JSON 对象。");
	}
	return parsed as Record<string, unknown>;
}

function act([op, a, b, c]: string[]) {
	const paths = resolveRepoPaths(process.cwd());
	if (!paths) throw new Error("需要已初始化的 Git 工作树。");
	const cwd = paths.toplevel;
	const key = worktreeKey(cwd);
	const db = openDb(paths.dbPath);
	try {
		const owner = bindingFor(db, key);
		const branch = runGit(cwd, ["symbolic-ref", "--short", "HEAD"]).stdout.trim();
		const meta = getMeta(db);
		if (!owner?.session_id.startsWith("agy:") || !owner.omp_pid || !owner.tern_pane || owner.tern_pane !== Number(process.env.TERN_PANE) ||
			owner.branch !== branch || Date.now() - owner.updated_at > 20_000 || acpSession(owner.omp_pid)?.sid !== owner.session_id) {
			throw new Error("必须从当前工作树绑定的在线 Tern agy 会话执行。");
		}
		const pid = owner.omp_pid;
		const sid = owner.session_id;
		if (op === "config-get") {
			const includeExport = a === "--export" || b === "--export" || c === "--export";
			const testPaths = parseTestPathsArg(a === "--export" ? b : a);
			return getConfigInspection(cwd, { sessionId: sid, pid, agentKind: "main", testPaths, includeExport });
		}
		if (branch !== meta.target_branch) {
			if (op === "config-update") {
				throw new Error("开发分支仅支持只读查询 config-get，禁止修改仓库配置。");
			}
			if (op === "work") return {
				task: db.query("SELECT id,title,body,status,assigned_worktree FROM todo_tasks WHERE assigned_branch=? AND status IN ('ASSIGNED','IN_PROGRESS','IN_REVIEW','BLOCKED')").get(branch),
				request: db.query("SELECT id,head_sha,source_worktree,review_feedback,verify_log FROM merge_requests WHERE source_branch=? AND status='CHANGES_REQUESTED'").get(branch),
			};
			if (op === "submit" && a && b) return submitMergeRequest(cwd, a, b);
			throw new Error("开发成员仅支持 work、submit <摘要> <测试证据>、config-get。");
		}
		if (op === "config-update") {
			const raw = parseJsonArg(a);
			if ("judge_model" in raw) {
				throw new Error("agy 通道严禁修改 judge_model，请由人工在 Tern 自动化设置界面或 OMP /merge-judge 授权。");
			}
			if ("confirm_weakening" in raw || "confirmWeakening" in raw) {
				throw new Error("agy 通道严禁传入 confirm_weakening 绕过人工确认，削弱保护操作必须由人工在 Tern 界面确认。");
			}
			const dryRun = raw.dry_run === true;
			const reason = typeof raw.reason === "string" ? raw.reason : undefined;
			if (raw.import_payload !== undefined) {
				const mode: ConfigImportMode = raw.import_mode === "overwrite" ? "overwrite" : "merge";
				const acceptVerifyCmd = raw.accept_verify_cmd === true;
				const conflictResolution = raw.conflict_resolution === "incoming" ? "incoming" : "keep";
				if (dryRun) {
					return planConfigImport(cwd, raw.import_payload, mode, acceptVerifyCmd, conflictResolution);
				}
				return applyConfigImport(cwd, raw.import_payload, {
					mode,
					acceptVerifyCmd,
					conflictResolution,
					confirmWeakening: false,
					expectedConfigVersion: typeof raw.expected_config_version === "number" ? raw.expected_config_version : undefined,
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
			const { dry_run: _dry, reason: _reason, ...rest } = raw;
			return planAndUpdateConfig(cwd, rest as QueueConfigPatch, {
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
		if (op === "board") return todoStatus(cwd);
		if (meta.paused && op !== "finish") throw new Error("队列已暂停。");
		if (op === "assign" && a) return todoAssign(cwd, { branch: a, id: positive(b) });
		if (op === "card" && a && c) return todoAssign(cwd, { branch: a, cardLine: positive(b), cardFingerprint: c });
		if (op === "add" && a) return todoAdd(cwd, a, b);
		if (op === "member" && a && (!b || b === "omp" || b === "agy") && (!c || c === "new")) {
			return launchMember(cwd, sid, { branch: a, agent: b || undefined, create: c === "new" }, pid);
		}
		if (op === "rework" && a && b) return issueReworkOrder(cwd, a, b);
		if (op === "claim") return claimNextRequest(cwd, false, pid);
		if (op === "verdict" && b && c) {
			const out = spawnSync(process.execPath, ["--no-env-file", "--no-install", path.join(import.meta.dir, "team-verdict.ts")], {
				windowsHide: true, encoding: "utf8", cwd: import.meta.dir, timeout: 65_000,
				input: JSON.stringify({ cwd, session_id: sid, pid, request_id: positive(a), verdict: b, feedback: c }),
			});
			if (!out.stdout) throw new Error("审校未完成，请检查模型及门禁状态。");
			const result = JSON.parse(out.stdout);
			if (out.status !== 0 || !result.ok) throw new Error(result.error || "审校未通过。");
			return result;
		}
		if (op === "merge") return executeLocalMerge(cwd, positive(a), pid);
		if (op === "finish" && (b === "0" || b === "1") && c) {
			if (!db.query("SELECT 1 FROM merge_requests WHERE id=? AND claimed_by_pid=? AND status='VERIFYING'").get(positive(a), pid)) throw new Error("门禁验证归属已变化。");
			return finalizeVerification(cwd, positive(a), b === "1", c);
		}
		throw new Error("主分支命令：board / add / assign / card / member / claim / verdict / merge / finish / rework / config-get / config-update。");
	} finally { db.close(); }
}

try { console.log(JSON.stringify(act(process.argv.slice(2)))); }
catch (err) {
	console.log(JSON.stringify({ ok: false, error: err instanceof Error ? err.message : String(err) }));
	process.exitCode = 1;
}
