import { createInterface } from "node:readline";
import { executeAgyAction, type AgyCoreDeps } from "./agy-core";
import { COLLAB_REQ_TYPES, REWORK_CATEGORIES } from "./v3-engine";

const SERVER_INFO = {
	name: "tern-omp-merge",
	version: "0.1.0",
};

const DEFAULT_PROTOCOL_VERSION = "2025-03-26";

interface McpToolDef {
	name: string;
	description: string;
	inputSchema: Record<string, unknown>;
}

interface McpPromptDef {
	name: string;
	description: string;
	arguments?: Array<{ name: string; description: string; required?: boolean }>;
}

const CWD_PROP = {
	type: "string",
	description: "可选：Git 工作树绝对路径（默认当前工作目录 process.cwd()）",
};

const SENSITIVE_RULE_SCHEMA = {
	type: "object",
	properties: {
		pattern: { type: "string" },
		name: { type: "string" },
		description: { type: "string" },
		source: { type: "string", enum: ["default", "custom", "imported"] },
	},
	required: ["pattern"],
	additionalProperties: false,
};

export const MCP_TOOLS: ReadonlyArray<McpToolDef> = [
	{
		name: "merge_init",
		description: "仅用户明确要求时，在当前 Tern AGY 主工作树初始化合入队列；已有队列不改配置、不补绑、不换绑。",
		inputSchema: {
			type: "object",
			properties: {
				cwd: { type: "string", description: "默认当前 Tern 窗格目录；只允许同一 Git 工作树。" },
				target_branch: { type: "string", minLength: 1, description: "默认识别 main、master 或首个工作树分支；必须与当前分支一致。" },
				verify_cmd: { type: "string", minLength: 1, description: "可选：用户指定的合入验证命令，仅保存，不在初始化时执行。" },
				bind_current: { type: "boolean", default: false, description: "仅用户明确要求同时绑定时设为 true，仅首次建队可绑定当前 AGY 主会话。" },
			},
			additionalProperties: false,
		},
	},
	{
		name: "merge_queue_status",
		description:
			"只读查询当前仓库共享的多分支串行审校合入队列状态、在线工作树绑定、自动值守可观测性（看门狗/资源槽位/协作请求）与门禁配置；支持 request_id 查单据详情与 include_stats 查质量统计（全分支、未绑定、未初始化仓库均可调用，不写库）。",
		inputSchema: {
			type: "object",
			properties: {
				cwd: CWD_PROP,
				request_id: { type: "integer", minimum: 1, description: "可选：查询指定单据的完整任务链历史、结构化阻断项与审计事件" },
				include_stats: { type: "boolean", description: "可选：设为 true 时附带团队质量与返工归因统计" },
			},
			additionalProperties: false,
		},
	},
	{
		name: "merge_config_get",
		description:
			"只读查询当前仓库审批策略、生效与自定义阈值、敏感路径保护规则、配置版本与最近审计记录；支持 test_paths 路径匹配测试与 include_export 可移植导出。",
		inputSchema: {
			type: "object",
			properties: {
				cwd: CWD_PROP,
				test_paths: {
					type: "array",
					items: { type: "string" },
					description: "可选：待测试是否命中敏感路径保护规则的文件路径列表",
				},
				include_export: {
					type: "boolean",
					description: "可选：设为 true 时附带 tern-omp-merge-config/v1 可移植导出配置（不含凭据或运行态）",
				},
			},
			additionalProperties: false,
		},
	},
	{
		name: "merge_config_update",
		description:
			"仅主分支在线绑定 agy 会话可用：受控更新合入队列非削弱配置或导入可移植配置，支持 dry_run 预演差异。严禁修改 judge_model、严禁传入 confirm_weakening、严禁执行任何削弱保护操作（削弱变更请先 dry_run=true 并引导人工在 Tern 界面确认）。",
		inputSchema: {
			type: "object",
			properties: {
				cwd: CWD_PROP,
				dry_run: { type: "boolean", description: "设为 true 仅预演差异与削弱风险，不写库" },
				expected_config_version: { type: "integer", minimum: 1, description: "乐观锁期望配置版本号" },
				judge_policy: { type: "string", enum: ["strict", "tiered"] },
				judge_review_pct: { type: "integer", minimum: 1, maximum: 100 },
				judge_tests_pct: { type: "integer", minimum: 1, maximum: 100 },
				judge_sensitive_pct: { type: "integer", minimum: 1, maximum: 100 },
				blocked_globs: { type: "array", items: { type: "string" } },
				blocked_globs_add: { type: "array", items: { type: "string" } },
				blocked_globs_remove: { type: "array", items: { type: "string" } },
				sensitive_rules: { type: "array", items: SENSITIVE_RULE_SCHEMA },
				sensitive_rules_add: { type: "array", items: SENSITIVE_RULE_SCHEMA },
				sensitive_rules_remove: { type: "array", items: { type: "string" } },
				conflict_resolution: { type: "string", enum: ["keep", "incoming"] },
				target_branch: { type: "string" },
				verify_cmd: { type: "string" },
				max_rounds: { type: "integer", minimum: 1 },
				merge_strategy: { type: "string", enum: ["ff-first", "no-ff", "ff-only"] },
				member_agent: { type: "string", enum: ["omp", "agy"] },
				member_fast: { type: "string", enum: ["on", "off"] },
				todo_auto_dispatch: { type: "boolean" },
				todo_cooldown_sec: { type: "integer", minimum: 0 },
				todo_file: { type: "string" },
				stale_lock_ttl_sec: { type: "integer", minimum: 1 },
				round_policy: { type: "string", enum: ["legacy", "categorized"] },
				max_dev_reviews: { type: "integer", minimum: 1, maximum: 20 },
				max_review_missed: { type: "integer", minimum: 0, maximum: 10 },
				max_base_changed: { type: "integer", minimum: 0, maximum: 10 },
				max_evidence_supplements: { type: "integer", minimum: 0, maximum: 10 },
				max_infra_retries: { type: "integer", minimum: 0, maximum: 5 },
				max_total_rounds: { type: "integer", minimum: 1, maximum: 30 },
				pre_review_enabled: { type: "boolean" },
				pre_review_required: { type: "boolean" },
				pre_review_max_rounds: { type: "integer", minimum: 1, maximum: 10 },
				pre_review_timeout_sec: { type: "integer", minimum: 10, maximum: 600 },
				pre_review_max_concurrency: { type: "integer", minimum: 1, maximum: 8 },
				watchdog_enabled: { type: "boolean" },
				watchdog_interval_sec: { type: "integer", minimum: 5, maximum: 300 },
				watchdog_stall_sec: { type: "integer", minimum: 15, maximum: 3600 },
				wake_coalesce_sec: { type: "integer", minimum: 0, maximum: 30 },
				resource_build_slots: { type: "integer", minimum: 0, maximum: 16 },
				resource_regression_exclusive: { type: "boolean" },
				resource_lease_warn_sec: { type: "integer", minimum: 60, maximum: 14400 },
				reset_defaults: { type: "boolean" },
				reason: { type: "string", description: "本次配置变更说明（写入审计日志）" },
				import_payload: { type: "object", description: "tern-omp-merge-config/v1 可移植配置对象" },
				import_mode: { type: "string", enum: ["merge", "overwrite"] },
				accept_verify_cmd: { type: "boolean" },
			},
			additionalProperties: false,
		},
	},
	{
		name: "merge_start_member",
		description:
			"仅主分支在线绑定 agy 会话可用：在 Tern 窗口恢复离线成员或新建开发分支工作树并启动 OMP / agy 成员。",
		inputSchema: {
			type: "object",
			properties: {
				cwd: CWD_PROP,
				branch: { type: "string", description: "开发分支名（非路径）" },
				agent: { type: "string", enum: ["omp", "agy"], description: "可选：默认沿用仓库 member_agent" },
				create: { type: "boolean", description: "新建分支及同级工作树时设为 true" },
				task: { type: "string", description: "仅 agy：首条初始任务（最多 4096 字，不含凭据）" },
			},
			required: ["branch"],
			additionalProperties: false,
		},
	},
	{
		name: "merge_submit",
		description:
			"仅开发分支在线绑定 agy 会话可用：校验工作区干净且未修改 TODO.md，锁定当前 HEAD Commit SHA 并提单至主分支串行审校队列。",
		inputSchema: {
			type: "object",
			properties: {
				cwd: CWD_PROP,
				summary: { type: "string", description: "本次提交的核心变更摘要" },
				test_notes: { type: "string", description: "可选：局部自测与验证证据" },
			},
			required: ["summary"],
			additionalProperties: false,
		},
	},
	{
		name: "merge_claim_next",
		description:
			"仅主分支在线绑定 agy 会话可用：原子认领队列中的下一条待审或已放行单据，返回冲突预检、敏感规则命中与标准 Git Diff 审查命令。",
		inputSchema: {
			type: "object",
			properties: {
				cwd: CWD_PROP,
				force: { type: "boolean", description: "仅用户明确要求在暂停态强行单次认领时设为 true" },
			},
			additionalProperties: false,
		},
	},
	{
		name: "merge_review_verdict",
		description:
			"仅主分支在线绑定 agy 会话可用：提交代码审校结论（approved / changes_requested / blocked_human），支持结构化 findings[] 与 rework_category 分类归因；仓库开启原生 judge 时 approved 自动经由操作者本机 judge 模型复核。",
		inputSchema: {
			type: "object",
			properties: {
				cwd: CWD_PROP,
				request_id: { type: "integer", minimum: 1, description: "合入单据编号" },
				verdict: { type: "string", enum: ["approved", "changes_requested", "blocked_human"] },
				feedback: { type: "string", description: "结构化审校意见、行为验证与风险说明（勿附密钥或源码）" },
				rework_category: { type: "string", enum: [...REWORK_CATEGORIES], description: "可选：无 findings 时指定的默认返工归因分类" },
				findings: {
					type: "array",
					description: "可选：本轮一次性汇总的全部结构化阻断项或建议项",
					items: {
						type: "object",
						properties: {
							id: { type: "string" },
							category: { type: "string", enum: [...REWORK_CATEGORIES] },
							severity: { type: "string", enum: ["blocking", "advisory"] },
							related_finding_ids: { type: "array", items: { type: "string" } },
							description: { type: "string" },
							evidence: { type: "string" },
							acceptance: { type: "string" },
						},
						required: ["id", "description"],
						additionalProperties: false,
					},
				},
			},
			required: ["request_id", "verdict", "feedback"],
			additionalProperties: false,
		},
	},
	{
		name: "merge_execute_local",
		description:
			"仅主分支在线绑定 agy 会话可用：对 APPROVED 单据在干净主工作树执行精确 SHA 本地合入并推进至 VERIFYING 阶段（绝不自动 git push）。",
		inputSchema: {
			type: "object",
			properties: {
				cwd: CWD_PROP,
				request_id: { type: "integer", minimum: 1, description: "合入单据编号" },
				force: { type: "boolean", description: "即使队列处于暂停状态也强制执行单次本地合入（仅在用户明确要求时设为 true）" },
			},
			required: ["request_id"],
			additionalProperties: false,
		},
	},
	{
		name: "merge_finalize_verify",
		description:
			"仅主分支在线绑定 agy 会话可用：归档门禁构建验证结果；passed=true 标记本地 MERGED，passed=false 自动安全回滚主树并打回开发分支。",
		inputSchema: {
			type: "object",
			properties: {
				cwd: CWD_PROP,
				request_id: { type: "integer", minimum: 1, description: "合入单据编号" },
				passed: { type: "boolean", description: "门禁构建与测试是否全部通过" },
				log: { type: "string", description: "验证输出摘要或具体报错定位" },
			},
			required: ["request_id", "passed", "log"],
			additionalProperties: false,
		},
	},
	{
		name: "merge_issue_rework",
		description:
			"仅主分支在线绑定 agy 会话可用：主动向指定并行开发分支下发结构化返工单并自动唤醒对端。",
		inputSchema: {
			type: "object",
			properties: {
				cwd: CWD_PROP,
				source_branch: { type: "string", description: "目标开发分支名" },
				feedback: { type: "string", description: "具体返工要求与验收标准" },
			},
			required: ["source_branch", "feedback"],
			additionalProperties: false,
		},
	},
	{
		name: "todo_list_board",
		description:
			"只读查看主分支 TODO.md 看板的全部待做卡、托管任务、关联单号以及各开发工作树 5 条件实时可派发准入状态（全分支、未绑定、未初始化仓库均可调用）。",
		inputSchema: {
			type: "object",
			properties: { cwd: CWD_PROP },
			additionalProperties: false,
		},
	},
	{
		name: "todo_create_and_assign",
		description:
			"仅主分支在线绑定 agy 会话可用：向主工作树 TODO.md 写入单条或批量（items[]）任务卡片，并可选一步分配给合格空闲干净开发分支。",
		inputSchema: {
			type: "object",
			properties: {
				cwd: CWD_PROP,
				title: { type: "string", description: "单条建卡时的任务标题" },
				body: { type: "string", description: "单条建卡时的任务说明/缩进子项" },
				branch: { type: "string", description: "可选：一步派发目标开发分支" },
				assign: { type: "boolean", description: "可选：传入 branch 时默认 true" },
				items: {
					type: "array",
					description: "批量建卡并可选派发的任务列表",
					items: {
						type: "object",
						properties: {
							title: { type: "string" },
							body: { type: "string" },
							branch: { type: "string" },
							assign: { type: "boolean" },
						},
						required: ["title"],
						additionalProperties: false,
					},
				},
			},
			additionalProperties: false,
		},
	},
	{
		name: "todo_assign_existing",
		description:
			"仅主分支在线绑定 agy 会话可用：将 TODO.md 中已有待做卡（已编号用 task_id，手填卡用 card_line + card_fingerprint）派发至合格空闲开发分支。",
		inputSchema: {
			type: "object",
			properties: {
				cwd: CWD_PROP,
				task_id: { type: "integer", minimum: 0, description: "已入库 PENDING 任务正整数编号" },
				card_line: { type: "integer", minimum: 0, description: "手填待做卡行号（从 1 开始）" },
				card_fingerprint: { type: "string", description: "手填待做卡指纹（来自 todo_list_board）" },
				branch: { type: "string", description: "目标合格空闲开发分支名" },
				note: { type: "string", description: "可选：派发补充说明" },
			},
			required: ["branch"],
			additionalProperties: false,
		},
	},
	{
		name: "todo_sync_board",
		description:
			"仅主分支在线绑定 agy 会话可用：双向校准 TODO.md 与 SQLite 状态（无看板且 init_board 不为 false 时初始化四列模板）。",
		inputSchema: {
			type: "object",
			properties: {
				cwd: CWD_PROP,
				init_board: { type: "boolean", description: "TODO.md 缺失时是否初始化默认模板（默认 true）" },
			},
			additionalProperties: false,
		},
	},
	{
		name: "todo_unbind",
		description:
			"仅主分支在线绑定 agy 会话可用：解除看板任务与开发分支的绑定（requeue_board=true 退回待做列，false 取消托管），释放工作树锁定。",
		inputSchema: {
			type: "object",
			properties: {
				cwd: CWD_PROP,
				task_id: { type: "integer", minimum: 1, description: "看板任务编号" },
				requeue_board: { type: "boolean", description: "true=退回待做列；false=取消托管保持原位" },
				note: { type: "string", description: "可选：解绑原因说明" },
			},
			required: ["task_id"],
			additionalProperties: false,
		},
	},
	{
		name: "merge_my_work",
		description:
			"只读查看当前工作树分支绑定的活跃看板任务（todo_tasks）、待返工/阻断合入单、任务链预算、最新预审结果、开放协作请求与资源租约。",
		inputSchema: {
			type: "object",
			properties: { cwd: CWD_PROP },
			additionalProperties: false,
		},
	},
	{
		name: "merge_pre_review",
		description:
			"开发阶段独立只读预审通道（不占用正式返工轮次，不创建额外工作树）：action=status 全分支只读查询（未初始化零写库）；action=run 仅开发分支在线绑定会话发起候选提交预审。",
		inputSchema: {
			type: "object",
			properties: {
				cwd: CWD_PROP,
				action: { type: "string", enum: ["status", "run"], description: "默认 status" },
				candidate_sha: { type: "string", description: "status 模式可选：指定查询的候选 SHA" },
				summary: { type: "string", description: "run 模式可选：变更摘要" },
				test_notes: { type: "string", description: "run 模式可选：自测与验证结果" },
				contract: { type: "string", description: "run 模式可选：验收契约" },
				write_scope: { type: "array", items: { type: "string" }, description: "run 模式可选：独占写入范围路径前缀" },
			},
			additionalProperties: false,
		},
	},
	{
		name: "merge_collab",
		description:
			"团队成员与主控的结构化协作请求通道（不要求工作树干净或提交代码）：list 只读（未初始化零写库）；开发分支 submit；主分支 reply/resolve/close/escalate_human/standby/resume_standby/defer_dispatch/propose_recovery（恢复提案只登记待人工确认，不自动解除人工锁）。",
		inputSchema: {
			type: "object",
			properties: {
				cwd: CWD_PROP,
				action: {
					type: "string",
					enum: ["list", "submit", "reply", "resolve", "close", "escalate_human", "standby", "resume_standby", "defer_dispatch", "propose_recovery"],
					description: "默认 list",
				},
				req_type: { type: "string", enum: COLLAB_REQ_TYPES.filter(t => t !== "recovery_proposal"), description: "submit 必填：协作请求类型" },
				title: { type: "string", description: "submit 可选：简短标题" },
				message: { type: "string", description: "submit/propose_recovery 可选：请求说明" },
				payload: { type: "object", description: "submit 可选：附加结构化数据" },
				collab_id: { type: "integer", minimum: 1, description: "reply/resolve/close/escalate_human 必填；standby/resume_standby 可选" },
				branch: { type: "string", description: "standby/resume_standby 目标开发分支名" },
				standby: { type: "boolean", description: "reply/resolve 可选：设为 true 时同步将该分支置为 WAITING_MAIN 原席待命" },
				reply: { type: "string", description: "reply/resolve/close/escalate_human 可选：主控回复内容" },
				reason: { type: "string", description: "defer_dispatch/propose_recovery 可选：原因说明" },
				request_id: { type: "integer", minimum: 1, description: "propose_recovery 必填：待恢复单据编号" },
				extra_rounds: { type: "integer", minimum: 1, maximum: 5, description: "propose_recovery 可选：建议追加返工额度" },
			},
			additionalProperties: false,
		},
	},
	{
		name: "merge_resource",
		description:
			"通用编测资源槽位协调通道（普通编译默认并发 2，重型回归独占互斥，主分支合入验证自动纳管）：status 只读（未初始化零写库）；开发分支 request/release；主分支 grant/release/cancel/force_release。",
		inputSchema: {
			type: "object",
			properties: {
				cwd: CWD_PROP,
				action: { type: "string", enum: ["status", "request", "release", "grant", "cancel", "force_release"], description: "默认 status" },
				kind: { type: "string", enum: ["build", "regression"], description: "request 或开发分支按类型 release 时使用" },
				lease_id: { type: "integer", minimum: 1, description: "grant/release/cancel/force_release 使用的资源租约编号" },
				note: { type: "string", description: "request 可选：用途说明" },
			},
			additionalProperties: false,
		},
	},
];

const TOOL_TO_OP: Record<string, string> = {
	merge_init: "init",
	merge_queue_status: "status",
	merge_config_get: "config-get",
	merge_config_update: "config-update",
	merge_start_member: "member",
	merge_submit: "submit",
	merge_claim_next: "claim",
	merge_review_verdict: "verdict",
	merge_execute_local: "merge",
	merge_finalize_verify: "finish",
	merge_issue_rework: "rework",
	todo_list_board: "board",
	todo_create_and_assign: "add",
	todo_assign_existing: "assign",
	todo_sync_board: "sync",
	todo_unbind: "unbind",
	merge_my_work: "work",
	merge_pre_review: "pre-review",
	merge_collab: "collab",
	merge_resource: "resource",
};

export const MCP_PROMPTS: ReadonlyArray<McpPromptDef> = [
	{
		name: "merge-init",
		description: "在主工作树初始化合入队列，保留已有队列配置与绑定",
		arguments: [
			{ name: "target_branch", description: "目标主分支（默认自动识别）", required: false },
			{ name: "verify_cmd", description: "用户指定的构建验证命令", required: false },
			{ name: "bind_current", description: "用户明确要求首次绑定当前 AGY 会话时填 true", required: false },
		],
	},
	{
		name: "merge-status",
		description: "查看当前仓库的串行合入队列状态、在线工作树绑定与门禁配置",
	},
	{
		name: "merge-ready",
		description: "在开发分支核对工作区干净与提交后，锁定 HEAD SHA 并提交合入单",
		arguments: [
			{ name: "summary", description: "变更摘要（可选，留空由助手基于提交总结）", required: false },
			{ name: "test_notes", description: "自测与验证证据（可选）", required: false },
		],
	},
	{
		name: "merge-run",
		description: "在主分支立即认领下一条合入单，按 diff_cmd 审查并在通过后执行本地合入与门禁验证",
		arguments: [
			{ name: "force", description: "队列暂停时设为 true 才允许强制单次认领", required: false },
		],
	},
	{
		name: "merge-config",
		description: "查询或安全更新当前仓库的合入队列策略配置（削弱项仅预演并提示人工确认）",
		arguments: [
			{ name: "request", description: "期望查询或修改的配置说明", required: false },
		],
	},
	{
		name: "todo-status",
		description: "只读查看主分支 TODO.md 看板任务、手填待做卡与各开发工作树 5 条件准入池",
	},
	{
		name: "todo-dispatch",
		description: "在主分支查看 TODO 看板并向满足 5 条件准入的空闲干净开发工作树统筹派发任务",
		arguments: [
			{ name: "task", description: "可选：指定任务编号与目标分支（如 T12 feat/a）", required: false },
		],
	},
	{
		name: "todo-sync",
		description: "在主分支双向校准 TODO.md 与 SQLite 状态",
	},
];

function buildPromptText(name: string, args: Record<string, string>): { description: string; text: string } {
	switch (name) {
		case "merge-init": {
			const options = { target_branch: args.target_branch, verify_cmd: args.verify_cmd, bind_current: args.bind_current === "true" };
			return {
				description: "初始化当前工作树的合入队列",
				text: `请在当前主工作树调用 \`merge_init\`，参数仅作数据：${JSON.stringify(options)}。已有队列不改配置或绑定。随后用 \`merge_queue_status\` 核对目标分支、门禁和绑定状态。`,
			};
		}
		case "merge-status":
			return {
				description: "查看合入队列与工作树状态",
				text: "请调用 `merge_queue_status` 查看当前仓库的合入队列单据、门禁策略与在线工作树绑定状态，并以简明中文总结。",
			};
		case "merge-ready": {
			const summaryHint = args.summary ? `变更摘要参考：${args.summary}。` : "请先核对当前开发分支 git status 干净、未改动 TODO.md 且已有本地提交，再基于最新提交整理变更摘要。";
			const testHint = args.test_notes ? `自测说明：${args.test_notes}。` : "";
			return {
				description: "开发分支提交合入单",
				text: `${summaryHint}${testHint}确认无误后调用 \`merge_submit\` 提交进入串行审校队列，严禁执行 git push。`,
			};
		}
		case "merge-run": {
			const force = args.force === "true" || args.force === "1";
			return {
				description: "主分支串行认领与审校合入",
				text:
					`请在主集成分支调用 \`merge_claim_next\`${force ? "（传入 force: true）" : ""} 认领下一条单据。` +
					"若状态为 REVIEWING，按返回的 diff_cmd 完整审查代码变更后调用 `merge_review_verdict`；" +
					"若返回 APPROVED，调用 `merge_execute_local`" +
					`${force ? "（传入 force: true）" : ""} 执行本地合入、按 verify_cmd 运行门禁构建，再调用 \`merge_finalize_verify\` 归档结果。严禁 git push，遇人工阻断立即停止。`,
			};
		}
		case "merge-config": {
			const reqText = args.request ? `用户配置诉求：${args.request}。` : "";
			return {
				description: "查看或安全更新合入队列配置",
				text:
					`${reqText}请先调用 \`merge_config_get\` 查看当前配置与权限。若需修改配置，仅在主分支通过 \`merge_config_update\` 执行；` +
					"涉及削弱保护的修改仅可 `dry_run: true` 预演，严禁修改 judge_model 或尝试绕过确认，需引导人工在 Tern 自动化设置界面（Ctrl+Alt+Shift+Q → t）亲自确认。",
			};
		}
		case "todo-status":
			return {
				description: "查看 TODO.md 看板与开发工作树准入池",
				text: "请调用 `todo_list_board` 查看主分支 TODO.md 看板进度、待做卡片以及各开发工作树的 5 条件实时可派发状态。",
			};
		case "todo-dispatch": {
			const taskHint = args.task ? `用户指定派发目标：${args.task}。` : "";
			return {
				description: "主分支统筹派发 TODO 看板任务",
				text:
					`${taskHint}请先调用 \`todo_list_board\` 核实待做卡片（托管卡用 task_id，手填卡用 card_line + card_fingerprint）与满足 5 条件准入的空闲干净开发分支，` +
					"再调用 `todo_assign_existing` 分配任务（单次派发数量不得超过可用空闲分支数，不要直接编辑 TODO.md）。",
			};
		}
		case "todo-sync":
			return {
				description: "双向校准 TODO.md 与 SQLite",
				text: "请在主集成分支调用 `todo_sync_board` 双向校准 TODO.md 与 SQLite 状态，并汇报更新与识别到的人工变更。",
			};
		default:
			throw new Error(`未知 prompt: ${name}`);
	}
}

export interface JsonRpcRequest {
	jsonrpc?: string;
	id?: string | number | null;
	method?: string;
	params?: Record<string, unknown>;
}

export interface JsonRpcResponse {
	jsonrpc: "2.0";
	id: string | number | null;
	result?: unknown;
	error?: { code: number; message: string; data?: unknown };
}

export function createMcpHandler(deps: AgyCoreDeps = {}) {
	return function handleMessage(msg: JsonRpcRequest): JsonRpcResponse | null {
		const hasId = msg.id !== undefined;
		const id = msg.id ?? null;
		const method = msg.method;

		// Notifications (no id) must not receive a JSON-RPC response.
		if (!hasId) {
			return null;
		}

		if (msg.jsonrpc !== "2.0" || typeof method !== "string") {
			return { jsonrpc: "2.0", id, error: { code: -32600, message: "Invalid Request" } };
		}

		const params = msg.params && typeof msg.params === "object" && !Array.isArray(msg.params) ? msg.params : {};

		if (method === "initialize") {
			const requested = typeof params.protocolVersion === "string" && params.protocolVersion.trim()
				? params.protocolVersion.trim()
				: DEFAULT_PROTOCOL_VERSION;
			return {
				jsonrpc: "2.0",
				id,
				result: {
					protocolVersion: requested,
					capabilities: {
						tools: { listChanged: false },
						prompts: { listChanged: false },
					},
					serverInfo: SERVER_INFO,
				},
			};
		}

		if (method === "ping") {
			return { jsonrpc: "2.0", id, result: {} };
		}

		if (method === "tools/list") {
			return { jsonrpc: "2.0", id, result: { tools: MCP_TOOLS } };
		}

		if (method === "tools/call") {
			const toolName = typeof params.name === "string" ? params.name : "";
			const op = TOOL_TO_OP[toolName];
			if (!op) {
				return {
					jsonrpc: "2.0",
					id,
					error: { code: -32602, message: `Unknown tool: ${toolName}` },
				};
			}
			const rawArgs =
				params.arguments && typeof params.arguments === "object" && !Array.isArray(params.arguments)
					? ({ ...(params.arguments as Record<string, unknown>) })
					: {};
			if (op === "init" && ((params.arguments !== undefined && (!params.arguments || typeof params.arguments !== "object" || Array.isArray(params.arguments))) ||
				(rawArgs.cwd !== undefined && (typeof rawArgs.cwd !== "string" || !rawArgs.cwd.trim())))) {
				return { jsonrpc: "2.0", id, error: { code: -32602, message: "merge_init 需要参数对象，cwd 须为非空路径。" } };
			}
			const cwd = typeof rawArgs.cwd === "string" ? rawArgs.cwd : undefined;
			delete rawArgs.cwd;

			try {
				const result = executeAgyAction({ op, args: rawArgs, cwd, channel: "mcp" }, deps);
				const isError =
					result && typeof result === "object" && "ok" in result && (result as { ok?: unknown }).ok === false;
				return {
					jsonrpc: "2.0",
					id,
					result: {
						content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
						isError: Boolean(isError),
					},
				};
			} catch (err) {
				const message = err instanceof Error ? err.message : String(err);
				return {
					jsonrpc: "2.0",
					id,
					result: {
						content: [{ type: "text", text: JSON.stringify({ ok: false, error: message }, null, 2) }],
						isError: true,
					},
				};
			}
		}

		if (method === "prompts/list") {
			return { jsonrpc: "2.0", id, result: { prompts: MCP_PROMPTS } };
		}

		if (method === "prompts/get") {
			const promptName = typeof params.name === "string" ? params.name : "";
			const rawPromptArgs =
				params.arguments && typeof params.arguments === "object" && !Array.isArray(params.arguments)
					? (params.arguments as Record<string, unknown>)
					: {};
			const stringArgs: Record<string, string> = {};
			for (const [k, v] of Object.entries(rawPromptArgs)) {
				if (typeof v === "string") stringArgs[k] = v;
				else if (typeof v === "boolean" || typeof v === "number") stringArgs[k] = String(v);
			}
			try {
				const built = buildPromptText(promptName, stringArgs);
				return {
					jsonrpc: "2.0",
					id,
					result: {
						description: built.description,
						messages: [
							{
								role: "user",
								content: { type: "text", text: built.text },
							},
						],
					},
				};
			} catch (err) {
				return {
					jsonrpc: "2.0",
					id,
					error: { code: -32602, message: err instanceof Error ? err.message : String(err) },
				};
			}
		}

		return { jsonrpc: "2.0", id, error: { code: -32601, message: `Method not found: ${method}` } };
	};
}

export function startMcpStdioServer(deps: AgyCoreDeps = {}): void {
	const handle = createMcpHandler(deps);
	const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
	rl.on("line", line => {
		const trimmed = line.replace(/^\uFEFF/, "").trim();
		if (!trimmed) return;
		let parsed: JsonRpcRequest;
		try {
			parsed = JSON.parse(trimmed) as JsonRpcRequest;
		} catch {
			process.stdout.write(
				JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } }) + "\n",
			);
			return;
		}
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
			process.stdout.write(
				JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid Request" } }) + "\n",
			);
			return;
		}
		const response = handle(parsed);
		if (response !== null) {
			process.stdout.write(JSON.stringify(response) + "\n");
		}
	});
}

if (import.meta.main) {
	startMcpStdioServer();
}
