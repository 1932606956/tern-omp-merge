import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import {
	claimNextRequest,
	executeLocalMerge,
	finalizeVerification,
	getQueueSummary,
	humanGateOverride,
	initQueue,
	issueReworkOrder,
	pollWakeAndPendingWork,
	recordVerdict,
	setPausedState,
	submitMergeRequest,
	updateHeartbeat,
} from "./store";

function formatSummaryMarkdown(cwd: string): string {
	const snap = getQueueSummary(cwd);
	if (!snap.initialized || !snap.meta) {
		return "当前仓库尚未初始化 OMP 合入队列。可执行 `/merge-init [验证命令]` 初始化（例如 `/merge-init cmake --build build --config Release`）。";
	}
	const m = snap.meta;
	const lines: string[] = [
		`### OMP 串行合入队列 (-> \`${m.target_branch}\`) · ${m.paused ? "⏸ 已暂停" : "▶ 自动流转中"}`,
		`- **门禁验证命令**: ${m.verify_cmd ? `\`${m.verify_cmd}\`` : "未配置（仅审校与本地合入）"}`,
		`- **最大自动打回轮次**: ${m.max_rounds} · **保护路径**: \`${m.blocked_globs.join(", ")}\``,
	];
	if (snap.peers.length > 0) {
		lines.push(
			`- **工作树节点**: ` +
				snap.peers
					.map(p => `\`${p.branch}\` (${p.online ? `PID ${p.omp_pid}` : "离线"}${p.dirty ? ", 脏" : ""})`)
					.join(" · "),
		);
	}
	if (snap.requests.length === 0) {
		lines.push("\n暂无合入单据。");
	} else {
		lines.push("\n| 单号 | 分支 | 提交 | 轮次 | 冲突预检 | 状态 | 摘要/反馈 |");
		lines.push("| :--- | :--- | :--- | :--- | :--- | :--- | :--- |");
		for (const r of snap.requests.slice(0, 12)) {
			const note = (r.review_feedback || r.summary || "-").replace(/\r?\n/g, " ").slice(0, 60);
			lines.push(`| #${r.id} | \`${r.source_branch}\` | \`${r.short_sha}\` | R${r.round}/${r.max_rounds} | ${r.conflict_status} | **${r.status}** | ${note} |`);
		}
	}
	return lines.join("\n");
}

function showEphemeralNotice(pi: ExtensionAPI, text: string): void {
	pi.sendMessage({
		customType: "omp-merge-status",
		content: text,
		display: true,
		excludeFromContext: true,
	});
}

export default function ompMergeQueueExtension(pi: ExtensionAPI) {
	const z = pi.zod;
	pi.setLabel("OMP Merge Queue");

	let lastHeartbeatAt = 0;

	function tryAutoWake(ctx: ExtensionContext) {
		if (ctx.agent.kind !== "main") return;
		const now = Date.now();
		if (now - lastHeartbeatAt >= 10_000) {
			lastHeartbeatAt = now;
			try {
				updateHeartbeat(ctx.cwd, ctx.isIdle() ? "idle" : "working", ctx.sessionManager?.getSessionId?.());
			} catch {}
		}
		if (!ctx.isIdle() || ctx.hasPendingMessages()) return;
		try {
			const res = pollWakeAndPendingWork(ctx.cwd);
			if (res.shouldWake && res.prompt) {
				pi.sendUserMessage(res.prompt, { attribution: "agent" });
			}
		} catch {}
	}

	pi.on("session_start", async (_event, ctx) => {
		if (ctx.agent.kind !== "main") return;
		try {
			updateHeartbeat(ctx.cwd, "idle", ctx.sessionManager?.getSessionId?.());
			lastHeartbeatAt = Date.now();
		} catch {}

		ctx.setInterval?.(() => {
			tryAutoWake(ctx);
		}, 2500);
	});

	pi.on("turn_start", async (_event, ctx) => {
		if (ctx.agent.kind !== "main") return;
		try {
			updateHeartbeat(ctx.cwd, "working", ctx.sessionManager?.getSessionId?.());
			lastHeartbeatAt = Date.now();
		} catch {}
	});

	pi.on("agent_end", async (_event, ctx) => {
		if (ctx.agent.kind !== "main") return;
		try {
			updateHeartbeat(ctx.cwd, "idle", ctx.sessionManager?.getSessionId?.());
			lastHeartbeatAt = Date.now();
		} catch {}
	});

	pi.on("session_shutdown", async (_event, ctx) => {
		if (ctx.agent.kind !== "main") return;
		try {
			updateHeartbeat(ctx.cwd, "offline", ctx.sessionManager?.getSessionId?.());
		} catch {}
	});

	pi.registerCommand("merge-init", {
		description: "初始化当前仓库的 OMP 串行审校合入队列（可选传入门禁构建命令，如 cmake --build build --config Release）",
		handler: async (args, ctx) => {
			try {
				const verifyCmd = (args ?? "").trim() || undefined;
				const { meta } = initQueue(ctx.cwd, verifyCmd);
				updateHeartbeat(ctx.cwd, ctx.isIdle() ? "idle" : "working", ctx.sessionManager?.getSessionId?.());
				showEphemeralNotice(
					pi,
					`已初始化 OMP 合入队列（目标分支 \`${meta.target_branch}\`，门禁命令：${meta.verify_cmd ? `\`${meta.verify_cmd}\`` : "未配置"}）。`,
				);
			} catch (err: any) {
				ctx.ui.notify(err?.message ?? String(err), "error");
			}
		},
	});

	pi.registerCommand("merge-status", {
		description: "查看当前仓库 OMP 串行合入队列与在线工作树状态",
		handler: async (_args, ctx) => {
			try {
				showEphemeralNotice(pi, formatSummaryMarkdown(ctx.cwd));
			} catch (err: any) {
				ctx.ui.notify(err?.message ?? String(err), "error");
			}
		},
	});

	pi.registerCommand("merge-ready", {
		description: "锁定当前开发分支 HEAD Commit SHA 并提单进入主分支串行审校队列",
		handler: async (args, ctx) => {
			try {
				const res = submitMergeRequest(ctx.cwd, (args ?? "").trim(), "");
				const r = res.request;
				showEphemeralNotice(
					pi,
					res.duplicate
						? `提交 \`${r.short_sha}\` 已在队列中（单据 #${r.id}，状态 **${r.status}**）。`
						: `已提单 **#${r.id}**（分支 \`${r.source_branch}\` @ \`${r.short_sha}\`，第 ${r.round} 轮，状态 **${r.status}**）。${r.review_feedback ? `\n> ${r.review_feedback}` : ""}`,
				);
			} catch (err: any) {
				ctx.ui.notify(err?.message ?? String(err), "error");
			}
		},
	});

	pi.registerCommand("merge-run", {
		description: "在主分支立即认领并审校/合入队列中的下一条待办单据",
		handler: async (_args, ctx) => {
			pi.sendUserMessage(
				"请立即调用 `merge_claim_next` 检查并认领合入队列中的下一条单据，使用返回的差异审查命令审校并在通过后执行本地合入与门禁验证（严禁自动 git push）。",
				{ attribution: "user" },
			);
			ctx.ui.notify("已触发主分支串行审校合入流程", "info");
		},
	});

	pi.registerCommand("merge-pause", {
		description: "暂停自动审校与合入流转",
		handler: async (args, ctx) => {
			try {
				setPausedState(ctx.cwd, true, (args ?? "").trim());
				ctx.ui.notify("已暂停 OMP 自动合入队列", "info");
			} catch (err: any) {
				ctx.ui.notify(err?.message ?? String(err), "error");
			}
		},
	});

	pi.registerCommand("merge-resume", {
		description: "恢复自动审校与合入流转",
		handler: async (_args, ctx) => {
			try {
				setPausedState(ctx.cwd, false);
				ctx.ui.notify("已恢复 OMP 自动合入队列", "info");
				tryAutoWake(ctx);
			} catch (err: any) {
				ctx.ui.notify(err?.message ?? String(err), "error");
			}
		},
	});

	pi.registerCommand("merge-approve", {
		description: "人工放行处于 BLOCKED_HUMAN 状态的单据：/merge-approve <单号> [备注]",
		handler: async (args, ctx) => {
			const parts = (args ?? "").trim().split(/\s+/);
			const id = Number.parseInt(parts[0] ?? "", 10);
			if (!id) {
				ctx.ui.notify("用法: /merge-approve <单号> [备注]", "warning");
				return;
			}
			try {
				const r = humanGateOverride(ctx.cwd, id, "approve", parts.slice(1).join(" "));
				showEphemeralNotice(pi, `已人工放行单据 **#${r.id}** (\`${r.source_branch}\` @ \`${r.short_sha}\`)，状态已更新为 **${r.status}**。`);
			} catch (err: any) {
				ctx.ui.notify(err?.message ?? String(err), "error");
			}
		},
	});

	pi.registerCommand("merge-reject", {
		description: "人工驳回单据：/merge-reject <单号> [原因]",
		handler: async (args, ctx) => {
			const parts = (args ?? "").trim().split(/\s+/);
			const id = Number.parseInt(parts[0] ?? "", 10);
			if (!id) {
				ctx.ui.notify("用法: /merge-reject <单号> [原因]", "warning");
				return;
			}
			try {
				const r = humanGateOverride(ctx.cwd, id, "reject", parts.slice(1).join(" "));
				showEphemeralNotice(pi, `已驳回单据 **#${r.id}** (\`${r.source_branch}\` @ \`${r.short_sha}\`)。`);
			} catch (err: any) {
				ctx.ui.notify(err?.message ?? String(err), "error");
			}
		},
	});

	pi.registerCommand("merge-rework", {
		description: "从主分支主动向指定开发分支下发结构化返工单：/merge-rework <分支名> <返工要求>",
		handler: async (args, ctx) => {
			const trimmed = (args ?? "").trim();
			const spaceIdx = trimmed.search(/\s/);
			if (spaceIdx <= 0) {
				ctx.ui.notify("用法: /merge-rework <分支名> <返工要求>（例如 /merge-rework feat/agent-a 修复空指针）", "warning");
				return;
			}
			const br = trimmed.slice(0, spaceIdx).trim();
			const fb = trimmed.slice(spaceIdx + 1).trim();
			try {
				const res = issueReworkOrder(ctx.cwd, br, fb);
				const r = res.request;
				showEphemeralNotice(
					pi,
					`已向 **\`${r.source_branch}\`** 下发返工单 **#${r.id}**（状态 **${r.status}**，${res.devOmpPid ? `对端 OMP 在线 PID ${res.devOmpPid}，空闲后自动唤醒` : "待对端 OMP 上线自动接收"}）。`,
				);
			} catch (err: any) {
				ctx.ui.notify(err?.message ?? String(err), "error");
			}
		},
	});

	pi.registerTool({
		name: "merge_queue_status",
		label: "Merge Queue Status",
		description: "读取当前仓库共享的 OMP 多分支串行审校合入队列状态、在线工作树 PID 及门禁配置。",
		parameters: z.object({}),
		async execute(_id, _params, _signal, _onUpdate, ctx) {
			const snap = getQueueSummary(ctx.cwd);
			return {
				content: [{ type: "text", text: formatSummaryMarkdown(ctx.cwd) }],
				details: snap,
			};
		},
	});

	pi.registerTool({
		name: "merge_submit",
		label: "Submit Branch to Merge Queue",
		description:
			"在并行开发分支工作树完成代码提交后，校验工作区干净、锁定当前 HEAD Commit SHA 并提单至主分支串行审校合入队列（自动唤醒空闲主分支 OMP 实例）。",
		parameters: z.object({
			summary: z.string().describe("本次提交的核心变更摘要"),
			test_notes: z.string().optional().describe("开发分支已执行的局部自测与验证说明"),
		}),
		async execute(_id, params, _signal, _onUpdate, ctx) {
			const res = submitMergeRequest(ctx.cwd, params.summary, params.test_notes ?? "");
			const r = res.request;
			const ircHint =
				res.mainOmpPid && r.status === "QUEUED"
					? `\n主分支 OMP 在线 (PID ${res.mainOmpPid})：已通过 SQLite wake_signals 自动排队唤醒（无需重复调用 IRC，除非对方未挂载本扩展）。`
					: "";
			return {
				content: [
					{
						type: "text",
						text:
							`单据 #${r.id} 已记录：分支 ${r.source_branch} @ ${r.head_sha} (第 ${r.round}/${r.max_rounds} 轮)，状态=${r.status}，三方冲突预检=${r.conflict_status}。` +
							(r.review_feedback ? `\n提示: ${r.review_feedback}` : "") +
							ircHint,
					},
				],
				details: res,
			};
		},
	});

	pi.registerTool({
		name: "merge_claim_next",
		label: "Claim Next Merge Request",
		description:
			"在主集成分支 (main) 原子认领队列中的下一条待审或已放行单据。自动执行只读 git merge-tree 冲突预检、敏感路径校验，并返回代码审查 Diff 命令。",
		parameters: z.object({
			force: z.boolean().optional().describe("即使队列处于暂停状态也强制认领（仅在用户明确要求时设为 true）"),
		}),
		async execute(_id, params, _signal, _onUpdate, ctx) {
			const res = claimNextRequest(ctx.cwd, Boolean(params.force));
			if (!res.claimed || !res.request) {
				return {
					content: [{ type: "text", text: `未认领到可执行单据：${res.reason ?? "无待办项"}` }],
					details: res,
				};
			}
			const r = res.request;
			return {
				content: [
					{
						type: "text",
						text:
							`已认领单据 #${r.id}（${r.source_branch} -> ${r.target_branch}，锁定 SHA: ${r.head_sha}，第 ${r.round}/${r.max_rounds} 轮，当前状态: ${r.status}）。\n` +
							`- 变更文件 (${r.changed_files.length}): ${r.changed_files.join(", ")}\n` +
							(r.diff_review?.mode === "blocked"
								? `- 审校已阻断（${r.diff_review.reason}）：${r.diff_review.message}\n`
								: `- 审校 Diff 命令（${r.diff_review?.mode === "custom" ? "外部审查扩展生成，请按序运行" : "标准 Git Diff"}）:\n  ${r.diff_cmd}\n`) +
							`- 开发摘要: ${r.summary || "(无)"}\n` +
							`- 自测说明: ${r.test_notes || "(无)"}\n` +
							(r.status === "APPROVED"
								? "该单据已处于 APPROVED 状态，可直接调用 `merge_execute_local` 执行本地合入与门禁验证。"
								: r.diff_review?.mode === "blocked"
									? "无法取得可审查差异：不得提交 approved，请调用 `merge_review_verdict` 以 blocked_human 记录原因。"
									: "请先运行上述 Diff 命令完成代码审查，再调用 `merge_review_verdict` 记录结论。"),
					},
				],
				details: res,
			};
		},
	});

	pi.registerTool({
		name: "merge_review_verdict",
		label: "Record Merge Review Verdict",
		description:
			"在主分支完成代码审校后记录结论：approved（通过并准备本地合入）、changes_requested（打回开发分支自动修复，达轮次上限自动熔断转人工）、blocked_human（涉及高风险变更或需人工拍板）。",
		parameters: z.object({
			request_id: z.number().describe("合入单据编号"),
			verdict: z.enum(["approved", "changes_requested", "blocked_human"]).describe("审校结论"),
			feedback: z.string().describe("结构化审校意见；打回时须写明具体文件、问题根因与修复验收标准"),
		}),
		async execute(_id, params, _signal, _onUpdate, ctx) {
			const res = recordVerdict(ctx.cwd, params.request_id, params.verdict, params.feedback);
			const r = res.request;
			const ircHint =
				res.devOmpPid && r.status === "CHANGES_REQUESTED"
					? `\n开发分支 OMP 在线 (PID ${res.devOmpPid})：结构化返工单已写入 SQLite wake_signals，对方空闲时将在 2.5s 内自动接收唤醒（无需额外手发 IRC；若对方未挂载本扩展可回退 write agent://${res.devOmpPid}）。`
					: "";
			return {
				content: [
					{
						type: "text",
						text:
							`单据 #${r.id} 审校结论已落盘：新状态 = ${r.status}。` +
							(r.status === "APPROVED" ? "\n下一步请调用 `merge_execute_local` 执行主树干净合入与门禁构建。" : "") +
							ircHint,
					},
				],
				details: res,
			};
		},
	});

	pi.registerTool({
		name: "merge_execute_local",
		label: "Execute Local Merge on Main",
		description:
			"对已处于 APPROVED 状态的单据，在干净的主集成分支执行精确 Commit SHA 本地合入（记录合入前基线 SHA 供失败回滚），并推进到 VERIFYING 阶段。",
		parameters: z.object({
			request_id: z.number().describe("合入单据编号"),
		}),
		async execute(_id, params, _signal, _onUpdate, ctx) {
			const res = executeLocalMerge(ctx.cwd, params.request_id);
			if (!res.ok) {
				return {
					content: [{ type: "text", text: `本地合入未成功：${res.error}` }],
					details: res,
				};
			}
			const r = res.request;
			const nextStep = res.verifyCmd
				? `本地合入已完成（主分支当前提交 ${r.merged_sha.slice(0, 7)}，回滚基线 ${r.pre_merge_main_sha.slice(0, 7)}）。请立即在主工作树运行门禁命令：\n\`${res.verifyCmd}\`\n执行完毕后必须调用 \`merge_finalize_verify\` 记录通过或触发自动回滚。`
				: `本地合入已完成（${r.merged_sha.slice(0, 7)}），当前未配置 verify_cmd，单据已标记为 MERGED。严禁自动执行 git push。`;
			return {
				content: [{ type: "text", text: nextStep }],
				details: res,
			};
		},
	});

	pi.registerTool({
		name: "merge_finalize_verify",
		label: "Finalize Merge Verification or Rollback",
		description:
			"在主分支执行完门禁构建后归档结果。passed=true 时标记为 MERGED（止步于本地，不自动 push）；passed=false 时自动安全回滚主树至合入前基线并将编译报错打回开发分支。",
		parameters: z.object({
			request_id: z.number().describe("合入单据编号"),
			passed: z.boolean().describe("门禁构建/测试是否全部通过 (0 errors)"),
			log: z.string().describe("构建验证关键输出摘要或具体编译错误定位"),
		}),
		async execute(_id, params, _signal, _onUpdate, ctx) {
			const res = finalizeVerification(ctx.cwd, params.request_id, params.passed, params.log);
			const r = res.request;
			return {
				content: [
					{
						type: "text",
						text: params.passed
							? `单据 #${r.id} 已通过门禁验证并标记为 MERGED（主分支提交 ${r.merged_sha.slice(0, 7)}）。请停在此处等待用户人工确认后再决定是否 git push 远端。`
							: `单据 #${r.id} 门禁验证失败，新状态=${r.status}。${res.rollbackNote}` +
								(r.status === "CHANGES_REQUESTED" ? " 编译报错返工单已写入 SQLite wake_signals 自动唤醒开发分支。" : ""),
					},
				],
				details: res,
			};
		},
	});

	pi.registerTool({
		name: "merge_issue_rework",
		label: "Issue Rework Order to Feature Branch",
		description:
			"在主集成分支主动向指定并行开发分支（如 feat/agent-a 或 feat/agent-b）下发结构化返工单（替代裸发 IRC 返工消息，使返工单完整显示在 Tern 合入队列面板并自动唤醒目标分支修复重提）。",
		parameters: z.object({
			source_branch: z.string().describe("需要返工的开发分支名，如 feat/agent-a 或 feat/agent-b"),
			feedback: z.string().describe("具体返工原因、涉及文件与验收标准"),
		}),
		async execute(_id, params, _signal, _onUpdate, ctx) {
			const res = issueReworkOrder(ctx.cwd, params.source_branch, params.feedback);
			const r = res.request;
			return {
				content: [
					{
						type: "text",
						text:
							`返工单 #${r.id} 已下发至分支 ${r.source_branch}（当前状态=${r.status}，第 ${r.round}/${r.max_rounds} 轮）。` +
							(res.devOmpPid
								? `\n目标分支 OMP 在线 (PID ${res.devOmpPid})：已通过 SQLite wake_signals 自动投递返工指令（若对方未挂载本扩展，可回退调用 write agent://${res.devOmpPid}）。`
								: "\n目标分支 OMP 当前未上报心跳：返工单已持久化在队列中，对方启动或空闲后将自动接收。"),
					},
				],
				details: res,
			};
		},
	});
}
