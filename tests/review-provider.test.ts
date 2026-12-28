import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
	buildReviewPlan,
	claimNextRequest,
	initQueue,
	recordVerdict,
	resolveExtensionConfig,
	submitMergeRequest,
} from "../omp-extension/store";

let tmp: string;
let homeDir: string;
let repo: string;
let savedEnv: Record<string, string | undefined>;

function git(cwd: string, ...args: string[]): string {
	const r = spawnSync("git", ["-C", cwd, ...args], { encoding: "utf-8" });
	if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
	return r.stdout.trim();
}

function writeMockProvider(scriptName: string, body: string): string {
	const p = path.join(tmp, scriptName);
	fs.writeFileSync(p, body, "utf-8");
	return p;
}

function writeConfig(cfgPath: string, data: unknown): void {
	fs.mkdirSync(path.dirname(cfgPath), { recursive: true });
	fs.writeFileSync(cfgPath, typeof data === "string" ? data : JSON.stringify(data), "utf-8");
}

function commitFeature(name: string, content: string): { base: string; head: string } {
	git(repo, "checkout", "-q", "feat");
	fs.writeFileSync(path.join(repo, name), content, "utf-8");
	git(repo, "add", name);
	git(repo, "commit", "-qm", `add ${name}`);
	const base = git(repo, "merge-base", "main", "HEAD");
	const head = git(repo, "rev-parse", "HEAD");
	return { base, head };
}

beforeEach(() => {
	tmp = fs.mkdtempSync(path.join(os.tmpdir(), "omq-prov-ts-"));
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

describe("resolveExtensionConfig", () => {
	test("unconfigured defaults to plain mode with zero subprocesses", () => {
		const cfg = resolveExtensionConfig({ USERPROFILE: homeDir, HOME: homeDir });
		expect(cfg.ok).toBe(true);
		expect(cfg.reviewProvider).toBeNull();
		expect(cfg.ternDiffBlock).toBe("");

		const { base, head } = commitFeature("b.txt", "hello\n");
		const plan = buildReviewPlan(repo, base, head);
		expect(plan.mode).toBe("plain");
		expect(plan.cmd).toBe(`git diff ${base}...${head}`);

		const { request } = submitMergeRequest(repo, "plain change", "");
		git(repo, "checkout", "-q", "main");
		expect(claimNextRequest(repo).request?.diff_review?.mode).toBe("plain");
		expect(recordVerdict(repo, request.id, "approved", "looks good").request.status).toBe("APPROVED");
	});

	test("OMP_MERGE_CONFIG=off disables home config file", () => {
		writeConfig(path.join(homeDir, ".omp", "omp-merge.json"), {
			schema: 1,
			review_provider: ["nonexistent-cmd"],
			tern_diff_block: "custom.review",
		});
		const cfg = resolveExtensionConfig({ USERPROFILE: homeDir, HOME: homeDir, OMP_MERGE_CONFIG: "off" });
		expect(cfg.ok).toBe(true);
		expect(cfg.reviewProvider).toBeNull();
		expect(cfg.ternDiffBlock).toBe("");
	});

	test("custom provider plan and verify succeed", () => {
		const script = writeMockProvider(
			"mock-ok.js",
			`
const cmd = process.argv[2];
if (cmd === "plan") {
  // The provider must see the committed claim and be able to take a writer of its own.
  const db = new (require("bun:sqlite").Database)(".git/omp-merge-queue/queue.sqlite", { create: false });
  db.exec("BEGIN IMMEDIATE");
  const claimed = db.query("SELECT head_sha FROM merge_requests WHERE status='REVIEWING'").get();
  db.exec("ROLLBACK");
  db.close();
  if (claimed?.head_sha !== process.argv.at(-1)) throw new Error("claim not visible");
  console.log(JSON.stringify({
    ok: true,
    mode: "custom",
    cmd: "custom-diff --show abc",
    argv: [["custom-diff", "--show", "abc"]],
    commits: ["abc"],
    provider: { name: "mock" },
    reason: "",
    message: "",
  }));
} else if (cmd === "verify") {
  console.log(JSON.stringify({ ok: true }));
}
`,
		);
		const cfgPath = path.join(tmp, "omp-merge.json");
		writeConfig(cfgPath, {
			schema: 1,
			review_provider: [process.execPath, script],
			tern_diff_block: "custom-diff.review",
		});
		process.env.OMP_MERGE_CONFIG = cfgPath;

		const cfg = resolveExtensionConfig(process.env);
		expect(cfg.ok).toBe(true);
		expect(cfg.ternDiffBlock).toBe("custom-diff.review");

		commitFeature("c.txt", "data\n");
		const { request } = submitMergeRequest(repo, "custom change", "");
		git(repo, "checkout", "-q", "main");
		const claimed = claimNextRequest(repo);
		expect(claimed.claimed).toBe(true);
		expect(claimed.request?.diff_review?.mode).toBe("custom");
		expect(claimed.request?.diff_cmd).toBe("custom-diff --show abc");
		expect(recordVerdict(repo, request.id, "approved", "ok").request.status).toBe("APPROVED");
	});

	test("blocked provider and denied verify fail closed", () => {
		const script = writeMockProvider(
			"mock-block.js",
			`
const cmd = process.argv[2];
if (cmd === "plan") {
  console.log(JSON.stringify({
    ok: true,
    mode: "blocked",
    cmd: "",
    argv: [],
    commits: [],
    provider: null,
    reason: "policy_blocked",
    message: "blocked by external review policy",
  }));
} else if (cmd === "verify") {
  console.log(JSON.stringify({ ok: false, error: "policy denied" }));
  process.exit(1);
}
`,
		);
		const cfgPath = path.join(tmp, "omp-merge.json");
		writeConfig(cfgPath, { schema: 1, review_provider: [process.execPath, script] });
		process.env.OMP_MERGE_CONFIG = cfgPath;

		commitFeature("d.txt", "restricted\n");
		const { request } = submitMergeRequest(repo, "blocked change", "");
		git(repo, "checkout", "-q", "main");
		const claimed = claimNextRequest(repo);
		expect(claimed.request?.diff_review?.mode).toBe("blocked");
		expect(claimed.request?.diff_cmd).toBe("");
		expect(claimed.request?.diff_review?.reason).toBe("policy_blocked");
		expect(() => recordVerdict(repo, request.id, "approved", "try")).toThrow(/policy denied/);
		expect(recordVerdict(repo, request.id, "blocked_human", "escalate").request.status).toBe("BLOCKED_HUMAN");
	});

	test("invalid config JSON, missing config file, and crashing provider fail closed", () => {
		commitFeature("e.txt", "payload\n");
		const { request } = submitMergeRequest(repo, "fail-closed", "");
		git(repo, "checkout", "-q", "main");

		process.env.OMP_MERGE_CONFIG = path.join(tmp, "missing.json");
		let claimed = claimNextRequest(repo);
		expect(claimed.request?.diff_review?.mode).toBe("blocked");
		expect(claimed.request?.diff_review?.reason).toBe("config_invalid");
		expect(() => recordVerdict(repo, request.id, "approved", "")).toThrow(/blocked_human|无效/);

		const badCfg = path.join(tmp, "bad.json");
		writeConfig(badCfg, "{not json");
		process.env.OMP_MERGE_CONFIG = badCfg;
		const planBad = buildReviewPlan(repo, request.base_sha, request.head_sha);
		expect(planBad.mode).toBe("blocked");
		expect(planBad.reason).toBe("config_invalid");
		expect(() => recordVerdict(repo, request.id, "approved", "")).toThrow(/blocked_human|无效/);

		const crashScript = writeMockProvider("mock-crash.js", "console.error('boom'); process.exit(2);\n");
		const crashCfg = path.join(tmp, "crash.json");
		writeConfig(crashCfg, { schema: 1, review_provider: [process.execPath, crashScript] });
		process.env.OMP_MERGE_CONFIG = crashCfg;
		const planCrash = buildReviewPlan(repo, request.base_sha, request.head_sha);
		expect(planCrash.mode).toBe("blocked");
		expect(planCrash.reason).toBe("provider_error");
		expect(() => recordVerdict(repo, request.id, "approved", "")).toThrow(/boom/);
	});
});
