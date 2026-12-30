import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import {
	executePreReviewWithBudget,
	getPreReviewStatus,
	runPreReview,
	splitDiffIntoLosslessSegments,
	type PreReviewContext,
} from "../omp-extension/pre-review";
import {
	claimNextRequest,
	executeLocalMerge,
	finalizeVerification,
	initQueue,
	joinSession,
	openDb,
	recordVerdict,
	resolveRepoPaths,
	reviewWithJudge,
	runGit,
	submitMergeRequest,
	todoAdd,
	updateQueueConfig,
	type ReviewFinding,
} from "../omp-extension/store";

function git(cwd: string, ...args: string[]) {
	const r = runGit(cwd, [
		"-c", "user.name=Test",
		"-c", "user.email=test@example.org",
		"-c", "commit.gpgSign=false",
		...args,
	]);
	if (r.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${r.stderr}`);
	return r.stdout.trim();
}

function setupRepo(verifyCmd = "echo ok") {
	const tmp = mkdtempSync(path.join(tmpdir(), "omq-v3-"));
	const mainDir = path.join(tmp, "main");
	const devDir = path.join(tmp, "dev");
	mkdirSync(mainDir);
	git(mainDir, "init", "-q", "-b", "main");
	writeFileSync(path.join(mainDir, "base.ts"), "export const base = 0;\n");
	git(mainDir, "add", "base.ts");
	git(mainDir, "commit", "-qm", "base");
	git(mainDir, "worktree", "add", "-q", "-b", "feat/work", devDir);
	initQueue(mainDir, verifyCmd, "main");
	const mainSid = "11111111-1111-4111-8111-111111111111";
	const devSid = "22222222-2222-4222-8222-222222222222";
	joinSession(mainDir, mainSid, "idle");
	joinSession(devDir, devSid, "idle");
	return { tmp, mainDir, devDir, mainSid, devSid };
}

function commitFile(dir: string, file: string, content: string, msg = "change") {
	const full = path.join(dir, file);
	mkdirSync(path.dirname(full), { recursive: true });
	writeFileSync(full, content);
	git(dir, "add", file);
	git(dir, "commit", "-qm", msg);
	return git(dir, "rev-parse", "HEAD");
}

function finding(id: string, category: ReviewFinding["category"], desc: string): ReviewFinding {
	return { id, category, severity: "blocking", related_finding_ids: [], description: desc, evidence: "test", acceptance: "fix" };
}

test("A1-A8: pre-review loop, write_scope guard, cert invalidation, unavailable, limit, safety block", async () => {
	const env = setupRepo();
	try {
		updateQueueConfig(env.mainDir, {
			pre_review_enabled: true,
			pre_review_required: true,
			pre_review_max_rounds: 3,
		});

		// A8: cannot submit without valid pre-review certificate even with summary claiming passed
		commitFile(env.devDir, "src/mod.ts", "export const v = 1;\n", "c1");
		expect(() => submitMergeRequest(env.devDir, "已预审通过", "fake")).toThrow(/预审/);

		// A1: ordinary defect + out-of-scope write returns CHANGES_REQUESTED without formal MR round
		const pr1 = await runPreReview(env.devDir, {
			writeScope: ["allowed/"],
			runner: async () => ({
				outcome: "changes_requested",
				feedback: "missing null check",
				findings: [finding("P1", "UNRESOLVED", "null check")],
			}),
		});
		expect(pr1.status).toBe("CHANGES_REQUESTED");
		expect(pr1.findings.some(f => f.id === "SCOPE-1")).toBe(true);
		expect(getPreReviewStatus(env.devDir).latest?.status).toBe("CHANGES_REQUESTED");

		// A5: unavailable does NOT fabricate PASSED and does NOT consume pre-review round (stays at 1 from pr1)
		const prErr = await runPreReview(env.devDir, {
			runner: async () => { throw new Error("service down"); },
		});
		expect(prErr.status).toBe("UNAVAILABLE");
		expect(prErr.round).toBe(1);

		// A2: PASSED unlocks formal submit
		const pr2 = await runPreReview(env.devDir, {
			writeScope: ["src/"],
			runner: async () => ({ outcome: "passed", feedback: "all good" }),
		});
		expect(pr2.status).toBe("PASSED");

		// A3: changing code invalidates old certificate
		commitFile(env.devDir, "src/mod.ts", "export const v = 2;\n", "c2");
		expect(() => submitMergeRequest(env.devDir, "after change", "ok")).toThrow(/预审/);

		// A4: re-pass, then advancing target branch invalidates certificate
		const pr3 = await runPreReview(env.devDir, {
			writeScope: ["src/"],
			runner: async () => ({ outcome: "passed", feedback: "ok v2" }),
		});
		expect(pr3.status).toBe("PASSED");
		commitFile(env.mainDir, "main_advance.ts", "export const m = 1;\n", "main move");
		expect(() => submitMergeRequest(env.devDir, "stale base", "ok")).toThrow(/基线|预审/);

		// A6: reaching pre_review_max_rounds (3) blocks with PRE_REVIEW_LIMIT
		const prLimit = await runPreReview(env.devDir, {
			runner: async () => ({ outcome: "passed", feedback: "too late" }),
		});
		expect(prLimit.status).toBe("BLOCKED_HUMAN");
		expect(prLimit.blockedRequestId).toBeGreaterThan(0);
	} finally {
		rmSync(env.tmp, { recursive: true, force: true });
	}
});

test("A7: pre-review SAFETY_BLOCK locks SHA and blocks human immediately", async () => {
	const env = setupRepo();
	try {
		updateQueueConfig(env.mainDir, { pre_review_enabled: true });
		commitFile(env.devDir, "safety_guard.ts", "export const bypass = true;\n", "bad safety");
		const pr = await runPreReview(env.devDir, {
			runner: async () => ({
				outcome: "blocked_human",
				feedback: "weakens safety interlock",
				findings: [finding("S1", "SAFETY_BLOCK", "interlock removed")],
			}),
		});
		expect(pr.status).toBe("BLOCKED_HUMAN");
		const db = openDb(resolveRepoPaths(env.mainDir)!.dbPath, false);
		try {
			const mr = db.query("SELECT status, blocked_reason, safety_locked_sha FROM merge_requests WHERE id=?").get(pr.blockedRequestId!) as any;
			expect(mr.status).toBe("BLOCKED_HUMAN");
			expect(mr.blocked_reason).toBe("SAFETY_RISK");
			expect(mr.safety_locked_sha).toBe(pr.candidateSha);
		} finally { db.close(); }
	} finally {
		rmSync(env.tmp, { recursive: true, force: true });
	}
});

test("G Case 1 + B2/B3/B4/B6/B9: R1 3 defects -> R2 2 review_missed -> R3 1 regression -> R4 merged under categorized budgets", () => {
	const env = setupRepo();
	try {
		updateQueueConfig(env.mainDir, {
			round_policy: "categorized",
			max_rounds: 3,
			max_dev_reviews: 5,
			max_review_missed: 2,
			max_base_changed: 2,
			max_evidence_supplements: 2,
			max_total_rounds: 8,
		});
		todoAdd(env.mainDir, "Complex asset task", "", "feat/work", true);

		// R1: 3 ordinary unresolved defects -> single charge (dev_reworks_used = 1)
		commitFile(env.devDir, "f.ts", "export const r = 1;\n", "r1");
		submitMergeRequest(env.devDir, "r1", "ok");
		const c1 = claimNextRequest(env.mainDir);
		const v1 = recordVerdict(env.mainDir, c1.request!.id, "changes_requested", "3 defects", {
			findings: [
				finding("B1", "UNRESOLVED", "thin geom"),
				finding("B2", "UNRESOLVED", "empty check"),
				finding("B3", "UNRESOLVED", "unit mismatch"),
			],
		});
		expect(v1.request.status).toBe("CHANGES_REQUESTED");
		expect(v1.request.budget_snapshot?.dev_reworks_used).toBe(1);

		// R2: fixed B1-B3, reviewer missed D1-D2 -> charges review_missed_used (NOT dev_reworks_used)
		commitFile(env.devDir, "f.ts", "export const r = 2;\n", "r2");
		submitMergeRequest(env.devDir, "r2", "ok");
		const c2 = claimNextRequest(env.mainDir);
		const v2 = recordVerdict(env.mainDir, c2.request!.id, "changes_requested", "missed issues", {
			findings: [
				finding("D1", "REVIEW_MISSED", "prior missed edge 1"),
				finding("D2", "REVIEW_MISSED", "prior missed edge 2"),
			],
		});
		expect(v2.request.status).toBe("CHANGES_REQUESTED");
		expect(v2.request.budget_snapshot?.dev_reworks_used).toBe(1);
		expect(v2.request.budget_snapshot?.review_missed_used).toBe(1);

		// R3: regression F1 -> charges dev_reworks_used = 2
		commitFile(env.devDir, "f.ts", "export const r = 3;\n", "r3");
		submitMergeRequest(env.devDir, "r3", "ok");
		const c3 = claimNextRequest(env.mainDir);
		const v3 = recordVerdict(env.mainDir, c3.request!.id, "changes_requested", "new regression", {
			findings: [finding("F1", "REGRESSION", "broke state")],
		});
		expect(v3.request.status).toBe("CHANGES_REQUESTED");
		expect(v3.request.budget_snapshot?.dev_reworks_used).toBe(2);

		// R4: approved and merged (does NOT hit legacy 3-round block!)
		commitFile(env.devDir, "f.ts", "export const r = 4;\n", "r4");
		submitMergeRequest(env.devDir, "r4", "ok");
		const c4 = claimNextRequest(env.mainDir);
		expect(recordVerdict(env.mainDir, c4.request!.id, "approved", "all fixed").request.status).toBe("APPROVED");
		expect(executeLocalMerge(env.mainDir, c4.request!.id).ok).toBe(true);
		expect(finalizeVerification(env.mainDir, c4.request!.id, true, "ok").request.status).toBe("MERGED");

		// B7: next task on same branch gets fresh independent chain budget
		todoAdd(env.mainDir, "Next task", "", "feat/work", true);
		commitFile(env.devDir, "next.ts", "export const n = 1;\n", "next");
		const nextSub = submitMergeRequest(env.devDir, "next", "ok");
		expect(nextSub.request.budget_snapshot?.dev_reworks_used).toBe(0);
		expect(nextSub.request.budget_snapshot?.review_missed_used).toBe(0);
	} finally {
		rmSync(env.tmp, { recursive: true, force: true });
	}
}, 60_000);

test("G Case 2 & B1/B4/B5: consecutive unfixed stalls with NO_PROGRESS, mixed UNRESOLVED+REVIEW_MISSED charges dev", () => {
	const env = setupRepo();
	try {
		updateQueueConfig(env.mainDir, { round_policy: "categorized", max_dev_reviews: 5, max_total_rounds: 8 });
		commitFile(env.devDir, "stuck.ts", "export const s = 1;\n", "s1");
		submitMergeRequest(env.devDir, "s1", "ok");
		const c1 = claimNextRequest(env.mainDir);
		const r1 = recordVerdict(env.mainDir, c1.request!.id, "changes_requested", "mixed", {
			findings: [
				finding("B1", "UNRESOLVED", "still broken"),
				finding("M1", "REVIEW_MISSED", "missed too"),
			],
		});
		// Mixed rule: UNRESOLVED wins over REVIEW_MISSED
		expect(r1.request.rework_category).toBe("UNRESOLVED");
		expect(r1.request.budget_snapshot?.dev_reworks_used).toBe(1);

		commitFile(env.devDir, "stuck.ts", "export const s = 2;\n", "s2");
		submitMergeRequest(env.devDir, "s2", "ok");
		const c2 = claimNextRequest(env.mainDir);
		recordVerdict(env.mainDir, c2.request!.id, "changes_requested", "still B1", {
			findings: [finding("B1", "UNRESOLVED", "still broken")],
		});

		commitFile(env.devDir, "stuck.ts", "export const s = 3;\n", "s3");
		submitMergeRequest(env.devDir, "s3", "ok");
		const c3 = claimNextRequest(env.mainDir);
		const r3 = recordVerdict(env.mainDir, c3.request!.id, "changes_requested", "still B1 3rd time", {
			findings: [finding("B1", "UNRESOLVED", "still broken")],
		});
		expect(r3.request.status).toBe("BLOCKED_HUMAN");
		expect(r3.request.blocked_reason).toBe("NO_PROGRESS");
	} finally {
		rmSync(env.tmp, { recursive: true, force: true });
	}
});

test("G Case 3: SAFETY_BLOCK immediately blocks human regardless of remaining budget", () => {
	const env = setupRepo();
	try {
		updateQueueConfig(env.mainDir, { round_policy: "categorized", max_dev_reviews: 5, max_total_rounds: 8 });
		commitFile(env.devDir, "ctrl.ts", "export const stop = false;\n", "s");
		submitMergeRequest(env.devDir, "s", "ok");
		const c = claimNextRequest(env.mainDir);
		const res = recordVerdict(env.mainDir, c.request!.id, "changes_requested", "removed emergency stop", {
			findings: [finding("S1", "SAFETY_BLOCK", "emergency stop weakened")],
		});
		expect(res.request.status).toBe("BLOCKED_HUMAN");
		expect(res.request.blocked_reason).toBe("SAFETY_RISK");
		expect(res.request.safety_locked_sha).toBe(c.request!.head_sha);
	} finally {
		rmSync(env.tmp, { recursive: true, force: true });
	}
});

test("G Case 4 & C3/C4/C6/C7: same-SHA Judge supplements, duplicate evidence blocked, transient infra retry", async () => {
	const env = setupRepo();
	try {
		const db = openDb(resolveRepoPaths(env.mainDir)!.dbPath, false);
		try { db.query("INSERT OR REPLACE INTO queue_meta(key, value) VALUES('judge_model', 'mock/judge')").run(); } finally { db.close(); }
		updateQueueConfig(env.mainDir, {
			judge_policy: "tiered",
			round_policy: "categorized",
			max_evidence_supplements: 2,
			max_infra_retries: 2,
			max_total_rounds: 8,
		});

		commitFile(env.devDir, "feat.ts", "export const ok = true;\n", "feat");
		const sub = submitMergeRequest(env.devDir, "feat", "ok");
		const sha = sub.request.head_sha;

		// Supplement 1 (distinct evidence) -> QUEUED, dev_reworks_used stays 0
		claimNextRequest(env.mainDir);
		const s1 = await reviewWithJudge(env.mainDir, sub.request.id, "approved", "evidence pass 1", async () => ({
			approved: false,
			followup: "supplement",
			reason: "need edge log 1",
		}));
		expect(s1.request.status).toBe("QUEUED");
		expect(s1.request.head_sha).toBe(sha);
		expect(s1.request.budget_snapshot?.dev_reworks_used).toBe(0);
		expect(s1.request.budget_snapshot?.evidence_supplements_used).toBe(1);

		// Supplement 2 (distinct evidence) -> QUEUED, dev_reworks_used stays 0
		claimNextRequest(env.mainDir);
		const s2 = await reviewWithJudge(env.mainDir, sub.request.id, "approved", "evidence pass 2", async () => ({
			approved: false,
			followup: "supplement",
			reason: "need edge log 2",
		}));
		expect(s2.request.status).toBe("QUEUED");
		expect(s2.request.budget_snapshot?.dev_reworks_used).toBe(0);
		expect(s2.request.budget_snapshot?.evidence_supplements_used).toBe(2);

		// Transient Judge timeout -> infra retry, never approved!
		claimNextRequest(env.mainDir);
		const infra = await reviewWithJudge(env.mainDir, sub.request.id, "approved", "evidence pass 3", async () => {
			throw new Error("network timeout 503");
		});
		expect(infra.request.status).toBe("QUEUED");
		expect(infra.request.budget_snapshot?.infra_retries_used).toBe(1);

		// Final Judge approval on SAME SHA
		claimNextRequest(env.mainDir);
		const final = await reviewWithJudge(env.mainDir, sub.request.id, "approved", "all evidence complete", async () => ({
			approved: true,
			reason: "cleared",
		}));
		expect(final.request.status).toBe("APPROVED");
		expect(final.request.head_sha).toBe(sha);
		expect(final.request.budget_snapshot?.dev_reworks_used).toBe(0);
	} finally {
		rmSync(env.tmp, { recursive: true, force: true });
	}
});

test("Pre-review lossless large diff: single-pass 272k budget and segmented parallel merge", async () => {
	const bigFile = (name: string, hunks: number, linesPerHunk: number, marker: string) => {
		const out = [`diff --git a/${name} b/${name}\nindex 1111111..2222222 100644\n--- a/${name}\n+++ b/${name}\n`];
		for (let h = 0; h < hunks; h++) {
			out.push(`@@ -${h * 100 + 1},1 +${h * 100 + 1},${linesPerHunk} @@ fn_${h}()\n`);
			for (let l = 0; l < linesPerHunk; l++) {
				out.push(`+const line_${h}_${l} = "${"x".repeat(60)}${h === hunks - 1 && l === linesPerHunk - 1 ? `_${marker}` : ""}";\n`);
			}
		}
		return out.join("");
	};
	const largeDiff =
		bigFile("src/part_a.cpp", 4, 200, "TAIL_A") +
		bigFile("tools/verify_big.py", 6, 200, "TAIL_BUG_MARKER");
	expect(largeDiff.length).toBeGreaterThan(150_000);
	const longNotes = "EVIDENCE_HEAD\n" + "n".repeat(14_960) + "\nEVIDENCE_TAIL_OK";
	const baseCtx: PreReviewContext = {
		taskId: 1,
		chainId: "todo:1",
		sourceBranch: "feat/big",
		targetBranch: "main",
		baseSha: "a".repeat(40),
		targetHeadSha: "a".repeat(40),
		prevCandidateSha: "",
		incrementalMode: "none",
		incrementalChangedFiles: [],
		incrementalDiffText: "",
		commitsSincePrev: [],
		candidateSha: "b".repeat(40),
		diffHash: "c".repeat(64),
		diffText: largeDiff,
		changedFiles: ["src/part_a.cpp", "tools/verify_big.py"],
		writeScope: ["src/", "tools/"],
		contractText: "contract",
		summary: "summary",
		selfTestNotes: longNotes,
		openFindings: [],
		callerContext: "",
		repoGuidelines: "",
		sensitiveHits: [],
	};

	// 1. 272k contextWindow: single lossless pass, full diff + 15k self_test_notes intact
	const singleCalls: any[] = [];
	const singleOut = await executePreReviewWithBudget(baseCtx, {
		contextWindow: 272_000,
		maxOutTokens: 4096,
		callModel: async input => {
			singleCalls.push(input);
			return { outcome: "passed", feedback: "full single pass ok", findings: [] };
		},
	});
	expect(singleOut.outcome).toBe("passed");
	expect(singleCalls).toHaveLength(1);
	expect(singleCalls[0].role).toBe("single");
	expect(singleCalls[0].payload.diff_complete).toBe(true);
	expect(String(singleCalls[0].payload.diff)).toContain("TAIL_A");
	expect(String(singleCalls[0].payload.diff)).toContain("TAIL_BUG_MARKER");
	expect(String(singleCalls[0].payload.self_test_notes)).toContain("EVIDENCE_TAIL_OK");
	expect(singleCalls[0].payload.truncated_metadata_fields).toEqual([]);

	// 2. Small segment budget: lossless hunk-aware split + parallel review + synthesize preserves tail defect
	const segs = splitDiffIntoLosslessSegments(largeDiff, 40_000);
	expect(segs.length).toBeGreaterThanOrEqual(4);
	expect(segs.join("")).toContain("TAIL_A");
	expect(segs.join("")).toContain("TAIL_BUG_MARKER");

	const segCalls: any[] = [];
	const segOut = await executePreReviewWithBudget(baseCtx, {
		contextWindow: 272_000,
		maxSegmentChars: 40_000,
		concurrency: 3,
		callModel: async input => {
			segCalls.push(input);
			if (input.role === "segment") {
				const hasBug = String(input.payload.diff).includes("TAIL_BUG_MARKER");
				return hasBug
					? { outcome: "changes_requested", feedback: "found tail bug", findings: [finding("SEG-B1", "UNRESOLVED", "tail defect")] }
					: { outcome: "passed", feedback: "segment ok", findings: [] };
			}
			// Synth tries to say passed — guard must keep concrete segment defect!
			return { outcome: "passed", feedback: "synth summary", findings: [] };
		},
	});
	const segCount = segCalls.filter(c => c.role === "segment").length;
	expect(segCount).toBe(segs.length);
	expect(segCalls.filter(c => c.role === "synthesize")).toHaveLength(1);
	expect(segOut.outcome).toBe("changes_requested");
	expect(segOut.findings.some(f => f.id === "SEG-B1")).toBe(true);
});

test("Pre-review extracts net incremental diff after target merge, C++ caller context, and exempts bounded same-SHA EVIDENCE_REQUIRED", async () => {
	const env = setupRepo();
	try {
		updateQueueConfig(env.mainDir, {
			pre_review_enabled: true,
			pre_review_max_rounds: 2,
			max_evidence_supplements: 1,
		});
		// Baseline C++ class method in main
		commitFile(
			env.mainDir,
			"opr/profile.cpp",
			"bool OprM3dControlProfile::matches(int axis) {\n  return axis >= 0;\n}\n",
			"add cpp baseline",
		);
		git(env.devDir, "merge", "--no-edit", "main");
		const prevSha = commitFile(env.devDir, "opr/assets.cpp", "int v = 1;\n", "dev r1");
		const sub = submitMergeRequest(env.devDir, "r1", "ok");
		claimNextRequest(env.mainDir);
		recordVerdict(env.mainDir, sub.request.id, "changes_requested", "fix assets");

		// Simulate legacy chain where chain.last_reviewed_sha is blank and only MR.head_sha has prevSha
		const db = openDb(resolveRepoPaths(env.mainDir)!.dbPath, false);
		try { db.query("UPDATE task_chains SET last_reviewed_sha='' WHERE chain_id=?").run(sub.request.chain_id); } finally { db.close(); }

		// Target branch advances with an unrelated large file, dev merges main and fixes 1 file calling C++ method
		commitFile(env.mainDir, "unrelated_main.txt", "main noise\n".repeat(200), "main advance");
		git(env.devDir, "merge", "--no-edit", "main");
		const candSha = commitFile(
			env.devDir,
			"opr/assets.cpp",
			"bool check(OprM3dControlProfile& p) { return p.OprM3dControlProfile::matches(1); }\n",
			"dev r2 fix",
		);

		let seenCtx: PreReviewContext | undefined;
		const r1 = await runPreReview(env.devDir, {
			runner: async ctx => {
				seenCtx = ctx;
				return { outcome: "evidence_required", feedback: "need run log" };
			},
		});
		expect(seenCtx).toBeDefined();
		expect(seenCtx!.prevCandidateSha).toBe(prevSha);
		expect(seenCtx!.candidateSha).toBe(candSha);
		expect(seenCtx!.incrementalMode).toBe("net_after_target_sync");
		expect(seenCtx!.incrementalChangedFiles).toEqual(["opr/assets.cpp"]);
		expect(seenCtx!.incrementalDiffText).not.toContain("main noise");
		expect(seenCtx!.callerContext).toContain("OprM3dControlProfile::matches");
		expect(r1.status).toBe("EVIDENCE_REQUIRED");
		expect(r1.round).toBe(1);

		// Same-SHA supplement #1 (within max_evidence_supplements=1) does NOT double-charge pre_reviews_used
		const r2 = await runPreReview(env.devDir, {
			runner: async () => ({ outcome: "evidence_required", feedback: "still missing log" }),
		});
		expect(r2.status).toBe("EVIDENCE_REQUIRED");
		expect(r2.round).toBe(1);

		// Exceeding same-SHA EVIDENCE_REQUIRED cap (2 > 1) stops safely with PRE_REVIEW_LIMIT
		const r3 = await runPreReview(env.devDir, {
			runner: async () => ({ outcome: "passed", feedback: "too late" }),
		});
		expect(r3.status).toBe("BLOCKED_HUMAN");
	} finally {
		rmSync(env.tmp, { recursive: true, force: true });
	}
});
