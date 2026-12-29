import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
	buildReviewPlan,
	claimNextRequest,
	executeLocalMerge,
	finalizeVerification,
	humanGateOverride,
	initQueue,
	recordVerdict,
	resolveExtensionConfig,
	reviewWithJudge,
	submitMergeRequest,
	updateQueueConfig,
} from "../omp-extension/store";

let tmp: string;
let homeDir: string;
let repo: string;
let savedEnv: Record<string, string | undefined>;
const MAGIC = Buffer.from("E-SafeNet\x00\x00\x00LOCK");

function git(cwd: string, ...args: string[]): string {
	const r = spawnSync("git", ["-C", cwd, ...args], { encoding: "utf-8" });
	if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
	return r.stdout.trim();
}

function writeConfig(cfgPath: string, data: unknown): void {
	fs.mkdirSync(path.dirname(cfgPath), { recursive: true });
	fs.writeFileSync(cfgPath, typeof data === "string" ? data : JSON.stringify(data), "utf-8");
}

function commitFeature(name: string, content: string | Uint8Array): { base: string; head: string } {
	git(repo, "checkout", "-q", "feat");
	const full = path.join(repo, name);
	fs.mkdirSync(path.dirname(full), { recursive: true });
	fs.writeFileSync(full, content);
	git(repo, "add", name);
	git(repo, "commit", "-qm", `add ${name}`);
	const base = git(repo, "merge-base", "main", "HEAD");
	const head = git(repo, "rev-parse", "HEAD");
	return { base, head };
}

beforeEach(() => {
	tmp = fs.mkdtempSync(path.join(os.tmpdir(), "omq-git-review-ts-"));
	homeDir = path.join(tmp, "home");
	fs.mkdirSync(homeDir, { recursive: true });
	savedEnv = {
		USERPROFILE: process.env.USERPROFILE,
		HOME: process.env.HOME,
		OMP_MERGE_CONFIG: process.env.OMP_MERGE_CONFIG,
	};
	process.env.USERPROFILE = homeDir;
	process.env.HOME = homeDir;
	delete process.env.OMP_MERGE_CONFIG;

	repo = path.join(tmp, "app");
	fs.mkdirSync(repo);
	git(repo, "init", "-q", "-b", "main");
	git(repo, "config", "user.name", "Test Engineer");
	git(repo, "config", "user.email", "engineer@example.com");
	git(repo, "config", "core.autocrlf", "false");
	fs.writeFileSync(path.join(repo, "a.txt"), "base\n", "utf-8");
	git(repo, "add", ".");
	git(repo, "commit", "-qm", "base");
	initQueue(repo);
	git(repo, "checkout", "-q", "-b", "feat");
});

afterEach(() => {
	for (const [k, v] of Object.entries(savedEnv)) {
		if (v === undefined) delete process.env[k];
		else process.env[k] = v;
	}
	fs.rmSync(tmp, { recursive: true, force: true });
});

describe("system Git review & display config", () => {
	test("plain source diff uses git diff <base>...<head> and merges without external plugins", () => {
		const cfg = resolveExtensionConfig({ USERPROFILE: homeDir, HOME: homeDir });
		expect(cfg.ok).toBe(true);
		expect(cfg.ternDiffBlock).toBe("");

		const { base, head } = commitFeature("src/calc.cpp", "// 中文注释\nint add(int a, int b) { return a + b; }\n");
		const plan = buildReviewPlan(repo, base, head);
		expect(plan.mode).toBe("plain");
		expect(plan.cmd).toBe(`git diff ${base}...${head}`);

		const { request } = submitMergeRequest(repo, "plain cpp change", "");
		git(repo, "checkout", "-q", "main");
		const claimed = claimNextRequest(repo);
		expect(claimed.request?.diff_review?.mode).toBe("plain");
		expect(claimed.request?.diff_cmd).toBe(`git diff ${base}...${head}`);
		expect(recordVerdict(repo, request.id, "approved", "looks good").request.status).toBe("APPROVED");
		const merged = executeLocalMerge(repo, request.id);
		expect(merged.ok).toBe(true);
		expect(merged.request.status).toBe("MERGED");
	});

	test("tern_diff_block is display-only; legacy review_provider or broken UI config never blocks Git review", () => {
		const marker = path.join(tmp, "should-not-run.txt");
		const trapScript = path.join(tmp, "trap.js");
		fs.writeFileSync(trapScript, `require("fs").writeFileSync(${JSON.stringify(marker)}, "ran"); process.exit(1);\n`);

		const cfgPath = path.join(homeDir, ".omp", "omp-merge.json");
		writeConfig(cfgPath, {
			schema: 1,
			review_provider: [process.execPath, trapScript],
			tern_diff_block: "esafenet-diff.review",
		});

		const cfg = resolveExtensionConfig({ USERPROFILE: homeDir, HOME: homeDir });
		expect(cfg.ok).toBe(true);
		expect(cfg.ternDiffBlock).toBe("esafenet-diff.review");
		expect("reviewProvider" in cfg).toBe(false);

		const cfgOff = resolveExtensionConfig({ USERPROFILE: homeDir, HOME: homeDir, OMP_MERGE_CONFIG: "off" });
		expect(cfgOff.ternDiffBlock).toBe("");

		commitFeature("src/feature.ts", "export const v = 1;\n");
		const { request } = submitMergeRequest(repo, "ts feature", "");
		git(repo, "checkout", "-q", "main");
		const claimed = claimNextRequest(repo);
		expect(claimed.request?.diff_review?.mode).toBe("plain");
		expect(fs.existsSync(marker)).toBe(false);

		// Even a malformed OMP_MERGE_CONFIG display file must not break Git merge review
		const badCfg = path.join(tmp, "bad-ui.json");
		writeConfig(badCfg, "{invalid json");
		process.env.OMP_MERGE_CONFIG = badCfg;
		expect(resolveExtensionConfig(process.env).ok).toBe(false);
		expect(recordVerdict(repo, request.id, "approved", "verified via system git").request.status).toBe("APPROVED");
		expect(fs.existsSync(marker)).toBe(false);
	});

	test("normal binary assets (png, ico, dll, woff2, bin) are not false-positively blocked", () => {
		commitFeature("assets/logo.png", Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01, 0x02]));
		commitFeature("assets/app.ico", Buffer.from([0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x10, 0x10]));
		commitFeature("vendor/helper.dll", Buffer.from([0x4d, 0x5a, 0x90, 0x00, 0x03, 0x00, 0x00, 0x00]));
		commitFeature("fixtures/weights.bin", Buffer.from([0x00, 0xff, 0x05, 0x12, 0x7f, 0x80]));
		// Also test GBK/CP936 Chinese source file alongside binary assets
		const gbkBytes = Buffer.from([0x2f, 0x2f, 0x20, 0xd6, 0xd0, 0xce, 0xc4, 0x0a, 0x69, 0x6e, 0x74, 0x20, 0x78, 0x3b, 0x0a]);
		const { base, head } = commitFeature("src/gbk_unit.cpp", gbkBytes);

		const plan = buildReviewPlan(repo, base, head);
		expect(plan.mode).toBe("plain");

		const { request } = submitMergeRequest(repo, "binary assets + gbk source", "");
		git(repo, "checkout", "-q", "main");
		const claimed = claimNextRequest(repo);
		expect(claimed.request?.diff_review?.mode).toBe("plain");
		expect(recordVerdict(repo, request.id, "approved", "assets + source ok").request.status).toBe("APPROVED");
	});

	test("unreadable source diffs (ciphertext, binary control bytes, -diff attribute) block auto-approval and route to BLOCKED_HUMAN", async () => {
		// 1. E-SafeNet LOCK ciphertext header in .cpp blob
		commitFeature("src/encrypted.cpp", Buffer.concat([Buffer.alloc(12), MAGIC, Buffer.from("ciphertext-body")]));
		const { request: r1 } = submitMergeRequest(repo, "encrypted source", "");
		git(repo, "checkout", "-q", "main");

		const c1 = claimNextRequest(repo);
		expect(c1.request?.diff_review?.mode).toBe("blocked");
		expect(c1.request?.diff_cmd).toBe("");
		expect(c1.request?.diff_review?.reason).toBe("unreadable_source_diff");
		expect(c1.request?.diff_review?.unreadable_files).toEqual(["src/encrypted.cpp"]);

		// Attempting approved without human_override automatically routes to BLOCKED_HUMAN
		const v1 = recordVerdict(repo, r1.id, "approved", "attempted auto approve");
		expect(v1.request.status).toBe("BLOCKED_HUMAN");
		expect(v1.request.review_feedback).toContain("src/encrypted.cpp");

		// Explicit human override still allows human release when re-reviewed
		humanGateOverride(repo, r1.id, "approve", "human inspected offline", false);
		claimNextRequest(repo);
		expect(recordVerdict(repo, r1.id, "approved", "human authorized").request.status).toBe("APPROVED");
		humanGateOverride(repo, r1.id, "reject", "reset for next subtest");

		// 2. Headless binary control bytes without NUL (e.g. proxy stream ciphertext) + Judge active
		git(repo, "checkout", "-q", "-b", "feat-ctrl", "main");
		fs.writeFileSync(path.join(repo, "script.py"), Buffer.from([0x01, 0x02, 0x07, 0x12, 0x41, 0x42, 0x0a]));
		git(repo, "add", "script.py");
		git(repo, "commit", "-qm", "opaque control bytes in py");
		const { request: r2 } = submitMergeRequest(repo, "opaque py", "");
		git(repo, "checkout", "-q", "main");
		const commonDir = path.join(repo, ".git");
		updateQueueConfig(repo, { judge_model: "mock/judge-1" }, { commonDir, judgeModel: "" });

		const c2 = claimNextRequest(repo);
		expect(c2.request?.diff_review?.mode).toBe("blocked");
		expect(c2.request?.diff_review?.unreadable_files).toEqual(["script.py"]);

		let judgeCalled = false;
		const v2 = await reviewWithJudge(repo, r2.id, "approved", "looks fine", async () => {
			judgeCalled = true;
			return { approved: true, reason: "should never be called" };
		});
		expect(judgeCalled).toBe(false);
		expect(v2.request.status).toBe("BLOCKED_HUMAN");
		updateQueueConfig(repo, { judge_model: "" }, { commonDir, judgeModel: "mock/judge-1", authorizeWeakening: true });

		// 3. Plain source masked by .gitattributes -diff on main worktree
		fs.writeFileSync(path.join(repo, ".gitattributes"), "*.luau -diff\n", "utf-8");
		git(repo, "add", ".gitattributes");
		git(repo, "commit", "-qm", "main gitattributes -diff");
		git(repo, "checkout", "-q", "-b", "feat-attr", "main");
		fs.writeFileSync(path.join(repo, "view.luau"), "return { ok = true }\n", "utf-8");
		git(repo, "add", "view.luau");
		git(repo, "commit", "-qm", "masked diff attribute");
		const { request: r3 } = submitMergeRequest(repo, "masked luau", "");
		git(repo, "checkout", "-q", "main");

		const c3 = claimNextRequest(repo);
		expect(c3.request?.diff_review?.mode).toBe("blocked");
		expect(c3.request?.diff_review?.unreadable_files).toEqual(["view.luau"]);
		expect(recordVerdict(repo, r3.id, "approved", "try approve").request.status).toBe("BLOCKED_HUMAN");
	});
});
