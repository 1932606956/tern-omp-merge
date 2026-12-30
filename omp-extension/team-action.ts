import * as fs from "node:fs";
import { executeAgyAction, parsePositiveInt, type AgyActionRequest, type AgyCoreDeps } from "./agy-core";

function parseJsonObject(raw: string, label: string): Record<string, unknown> {
	const cleaned = raw.replace(/^\uFEFF/, "").trim();
	if (!cleaned) throw new Error(`${label} 需要传入非空 JSON 对象。`);
	let parsed: unknown;
	try {
		parsed = JSON.parse(cleaned);
	} catch {
		throw new Error(`${label} 参数不是合法的 JSON 对象。`);
	}
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
		throw new Error(`${label} 参数必须是 JSON 对象。`);
	}
	return parsed as Record<string, unknown>;
}

function readStdinText(): string {
	return fs.readFileSync(0, "utf8");
}

function parseJsonStdinRequest(stdinText: string): AgyActionRequest {
	const payload = parseJsonObject(stdinText, "--json-stdin");
	if (typeof payload.op !== "string" || !payload.op.trim()) {
		throw new Error("--json-stdin 必须包含非空字符串字段 op。");
	}
	if (payload.args !== undefined && (!payload.args || typeof payload.args !== "object" || Array.isArray(payload.args))) {
		throw new Error("--json-stdin 的 args 字段必须为 JSON 对象。");
	}
	if (payload.cwd !== undefined && typeof payload.cwd !== "string") {
		throw new Error("--json-stdin 的 cwd 字段必须为字符串。");
	}
	return {
		op: payload.op.trim(),
		args: (payload.args as Record<string, unknown> | undefined) ?? {},
		cwd: payload.cwd as string | undefined,
		channel: "cli",
	};
}

export function parseCliRequest(argv: string[], stdinText?: () => string): AgyActionRequest {
	const readStdin = stdinText ?? readStdinText;
	if (argv[0] === "--json-stdin") {
		return parseJsonStdinRequest(readStdin());
	}

	const [op, a, b, c, d] = argv;
	if (!op) {
		throw new Error(
			"用法：team-action.ts --json-stdin 或 team-action.ts <status|board|work|config-get|pre-review|collab|resource|submit|init|pause|add|assign|card|sync|unbind|member|budget|claim|verdict|merge|finish|rework|config-update> [参数...]",
		);
	}

	if (op === "status" || op === "board" || op === "work") {
		return { op, args: {}, channel: "cli" };
	}

	if (op === "config-get") {
		const rest = argv.slice(1);
		const includeExport = rest.includes("--export");
		const nonFlags = rest.filter(tok => tok !== "--export");
		return {
			op,
			args: {
				include_export: includeExport,
				...(nonFlags[0] ? { test_paths: nonFlags[0] } : {}),
			},
			channel: "cli",
		};
	}

	if (op === "config-update") {
		const raw = a === "-" ? readStdin() : (a ?? "");
		return {
			op,
			args: parseJsonObject(raw, "config-update"),
			channel: "cli",
		};
	}

	if (op === "init") {
		const rest = argv.slice(1);
		let targetBranch: string | undefined;
		const positional: string[] = [];
		for (let i = 0; i < rest.length; i++) {
			const tok = rest[i]!;
			if (tok.startsWith("--target-branch=")) {
				targetBranch = tok.slice("--target-branch=".length);
			} else if (tok === "--target-branch" && i + 1 < rest.length) {
				targetBranch = rest[++i];
			} else {
				positional.push(tok);
			}
		}
		return {
			op,
			args: {
				...(positional.length > 0 ? { verify_cmd: positional.join(" ") } : {}),
				...(targetBranch ? { target_branch: targetBranch } : {}),
			},
			channel: "cli",
		};
	}

	if (op === "pause") {
		return {
			op,
			args: { reason: argv.slice(1).join(" ").trim() },
			channel: "cli",
		};
	}

	if (op === "submit") {
		if (!a || !a.trim()) {
			throw new Error("用法: submit <变更摘要> [自测证据]");
		}
		return {
			op,
			args: {
				summary: a,
				test_notes: b ?? "",
			},
			channel: "cli",
		};
	}

	if (op === "add") {
		const rest = argv.slice(1);
		let branch: string | undefined;
		let assign: boolean | undefined;
		const positional: string[] = [];
		for (let i = 0; i < rest.length; i++) {
			const tok = rest[i]!;
			if (tok.startsWith("--branch=")) {
				branch = tok.slice("--branch=".length);
			} else if (tok === "--branch" && i + 1 < rest.length) {
				branch = rest[++i];
			} else if (tok === "--assign") {
				assign = true;
			} else if (tok === "--no-assign") {
				assign = false;
			} else {
				positional.push(tok);
			}
		}
		if (!positional[0]) {
			throw new Error("用法: add <任务标题> [补充说明] [--branch <分支>] [--assign|--no-assign]");
		}
		return {
			op,
			args: {
				title: positional[0],
				...(positional[1] !== undefined ? { body: positional[1] } : {}),
				...(branch !== undefined ? { branch } : {}),
				...(assign !== undefined ? { assign } : {}),
			},
			channel: "cli",
		};
	}

	if (op === "assign") {
		if (!a || !b) {
			throw new Error("用法: assign <分支> <任务ID> [补充说明]");
		}
		return {
			op,
			args: {
				branch: a,
				task_id: parsePositiveInt(b, "任务编号"),
				...(c !== undefined ? { note: argv.slice(3).join(" ") } : {}),
			},
			channel: "cli",
		};
	}

	if (op === "card") {
		if (!a || !b || !c) {
			throw new Error("用法: card <分支> <行号> <指纹> [补充说明]");
		}
		return {
			op,
			args: {
				branch: a,
				card_line: parsePositiveInt(b, "手填卡行号"),
				card_fingerprint: c,
				...(d !== undefined ? { note: argv.slice(4).join(" ") } : {}),
			},
			channel: "cli",
		};
	}

	if (op === "sync") {
		const rest = argv.slice(1);
		const initBoard = !rest.includes("--no-init");
		return {
			op,
			args: { init_board: initBoard },
			channel: "cli",
		};
	}

	if (op === "unbind") {
		const rest = argv.slice(1);
		let requeue = false;
		const positional: string[] = [];
		for (const tok of rest) {
			if (tok === "--requeue" || tok === "--requeue-board") requeue = true;
			else positional.push(tok);
		}
		if (!positional[0]) {
			throw new Error("用法: unbind <任务ID> [--requeue] [说明]");
		}
		return {
			op,
			args: {
				task_id: parsePositiveInt(positional[0], "任务编号"),
				requeue_board: requeue,
				...(positional.length > 1 ? { note: positional.slice(1).join(" ") } : {}),
			},
			channel: "cli",
		};
	}

	if (op === "budget") {
		return {
			op,
			args: a !== undefined ? { count: a } : {},
			channel: "cli",
		};
	}

	if (op === "member") {
		if (a === "auto") {
			return {
				op: "budget",
				args: b !== undefined ? { count: b } : {},
				channel: "cli",
			};
		}
		const rest = argv.slice(1);
		let task: string | undefined;
		let create = false;
		let agent: string | undefined;
		const positional: string[] = [];
		for (let i = 0; i < rest.length; i++) {
			const tok = rest[i]!;
			if (tok === "--new" || tok === "new") {
				create = true;
			} else if (tok.startsWith("--task=")) {
				task = tok.slice("--task=".length);
			} else if (tok === "--task" && i + 1 < rest.length) {
				task = rest[++i];
			} else {
				positional.push(tok);
			}
		}
		const branch = positional[0];
		if (!branch) {
			throw new Error("用法: member <分支> [omp|agy] [new] [--task <首条任务>] 或 member auto <0-8>");
		}
		if (positional[1] !== undefined) {
			if (positional[1] !== "omp" && positional[1] !== "agy") {
				throw new Error("member 的程序类型仅支持 omp 或 agy。");
			}
			agent = positional[1];
		}
		if (positional.length > 2) {
			throw new Error("member 参数过多。用法: member <分支> [omp|agy] [new] [--task <首条任务>]");
		}
		return {
			op,
			args: {
				branch,
				...(agent ? { agent } : {}),
				create,
				...(task !== undefined ? { task } : {}),
			},
			channel: "cli",
		};
	}

	if (op === "rework") {
		if (!a || !b) {
			throw new Error("用法: rework <分支> <返工要求>");
		}
		return {
			op,
			args: {
				source_branch: a,
				feedback: argv.slice(2).join(" "),
			},
			channel: "cli",
		};
	}

	if (op === "claim") {
		const force = argv.slice(1).includes("--force");
		return {
			op,
			args: { force },
			channel: "cli",
		};
	}

	if (op === "verdict") {
		if (!a || !b || !c) {
			throw new Error("用法: verdict <单号> <approved|changes_requested|blocked_human> <审校意见>");
		}
		return {
			op,
			args: {
				request_id: parsePositiveInt(a, "合入单号"),
				verdict: b,
				feedback: argv.slice(3).join(" "),
			},
			channel: "cli",
		};
	}

	if (op === "merge") {
		if (!a) {
			throw new Error("用法: merge <单号>");
		}
		return {
			op,
			args: {
				request_id: parsePositiveInt(a, "合入单号"),
			},
			channel: "cli",
		};
	}

	if (op === "finish") {
		if (!a || (b !== "0" && b !== "1") || !c) {
			throw new Error("用法: finish <单号> <1|0> <验证日志>");
		}
		return {
			op,
			args: {
				request_id: parsePositiveInt(a, "合入单号"),
				passed: b === "1",
				log: argv.slice(3).join(" "),
			},
			channel: "cli",
		};
	}

	if (op === "pre-review") {
		const action = a || "status";
		return {
			op,
			args: {
				action,
				...(b !== undefined ? { summary: b } : {}),
				...(c !== undefined ? { test_notes: c } : {}),
			},
			channel: "cli",
		};
	}

	if (op === "collab") {
		const action = a || "list";
		if (action === "list") return { op, args: { action }, channel: "cli" };
		if (action === "submit") {
			if (!b) throw new Error("用法: collab submit <req_type> [title] [message]");
			return { op, args: { action, req_type: b, ...(c !== undefined ? { title: c } : {}), ...(d !== undefined ? { message: argv.slice(4).join(" ") } : {}) }, channel: "cli" };
		}
		if (action === "defer_dispatch") {
			return { op, args: { action, reason: argv.slice(2).join(" ") }, channel: "cli" };
		}
		if (action === "propose_recovery") {
			if (!b) throw new Error("用法: collab propose_recovery <单号> [说明]");
			return { op, args: { action, request_id: parsePositiveInt(b, "合入单号"), ...(c !== undefined ? { reason: argv.slice(3).join(" ") } : {}) }, channel: "cli" };
		}
		if (action === "standby" || action === "resume_standby") {
			if (!b) throw new Error(`用法: collab ${action} <branch|collab_id> [原因说明]`);
			const isId = /^\d+$/.test(b);
			return {
				op,
				args: {
					action,
					...(isId ? { collab_id: parsePositiveInt(b, "协作请求编号") } : { branch: b }),
					...(c !== undefined ? { reason: argv.slice(3).join(" ") } : {}),
				},
				channel: "cli",
			};
		}
		if (!b) throw new Error(`用法: collab ${action} <collab_id> [回复说明]`);
		const restArgs = argv.slice(3);
		const standby = restArgs.includes("--standby");
		const replyParts = restArgs.filter(tok => tok !== "--standby");
		return { op, args: { action, collab_id: parsePositiveInt(b, "协作请求编号"), ...(replyParts.length ? { reply: replyParts.join(" ") } : {}), ...(standby ? { standby: true } : {}) }, channel: "cli" };
	}

	if (op === "resource") {
		const action = a || "status";
		if (action === "status") return { op, args: { action }, channel: "cli" };
		if (action === "request") {
			return { op, args: { action, kind: b || "build", ...(c !== undefined ? { note: argv.slice(3).join(" ") } : {}) }, channel: "cli" };
		}
		if (!b) throw new Error(`用法: resource ${action} <lease_id|build|regression>`);
		if (action === "release" && (b === "build" || b === "regression")) {
			return { op, args: { action, kind: b }, channel: "cli" };
		}
		return { op, args: { action, lease_id: parsePositiveInt(b, "资源租约编号") }, channel: "cli" };
	}

	// Pass unknown or forbidden ops through executeAgyAction so unified errors apply.
	return { op, args: {}, channel: "cli" };
}

export function runTeamActionCli(argv: string[], deps: AgyCoreDeps = {}, stdinText?: () => string): unknown {
	const req = parseCliRequest(argv, stdinText);
	return executeAgyAction(req, deps);
}

if (import.meta.main) {
	try {
		console.log(JSON.stringify(runTeamActionCli(process.argv.slice(2))));
	} catch (err) {
		console.log(JSON.stringify({ ok: false, error: err instanceof Error ? err.message : String(err) }));
		process.exitCode = 1;
	}
}
