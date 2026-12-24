from __future__ import annotations

import json
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

CLI_PATH = Path(__file__).resolve().parent.parent / "scripts" / "merge_queue_cli.py"


def run_git(cwd: Path, *args: str) -> str:
    res = subprocess.run(
        ["git", "-C", str(cwd), *args],
        check=True,
        capture_output=True,
        text=True,
        encoding="utf-8",
    )
    return res.stdout.strip()


def run_cli(cwd: Path, *args: str, expect_ok: bool = True) -> dict:
    res = subprocess.run(
        [sys.executable, "-B", "-E", str(CLI_PATH), "--cwd", str(cwd), "--json", *args],
        capture_output=True,
        text=True,
        encoding="utf-8",
        env={**os.environ, "OMP_MERGE_CONFIG": "off"},
    )
    payload = json.loads(res.stdout)
    if expect_ok:
        assert res.returncode == 0, f"CLI failed: {payload} stderr={res.stderr}"
        assert payload["ok"] is True
    return payload


class MergeQueueCliTests(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory(ignore_cleanup_errors=True)
        tmp_path = Path(self._tmp.name)
        self.main_wt = tmp_path / "app_core"
        self.agent_a_wt = tmp_path / "app_core-agent-a"
        self.agent_b_wt = tmp_path / "app_core-agent-b"

        self.main_wt.mkdir()
        run_git(self.main_wt, "init", "-b", "main")
        run_git(self.main_wt, "config", "user.name", "Test Engineer")
        run_git(self.main_wt, "config", "user.email", "engineer@example.com")

        (self.main_wt / "app.cpp").write_text("int main() { return 0; }\n", encoding="utf-8")
        run_git(self.main_wt, "add", "app.cpp")
        run_git(self.main_wt, "commit", "-m", "initial main")

        run_git(self.main_wt, "worktree", "add", "-b", "feat/agent-a", str(self.agent_a_wt), "main")
        run_git(self.main_wt, "worktree", "add", "-b", "feat/agent-b", str(self.agent_b_wt), "main")

    def tearDown(self) -> None:
        self._tmp.cleanup()

    def test_uninitialized_status_does_not_create_db(self) -> None:
        st = run_cli(self.main_wt, "status")
        self.assertFalse(st["initialized"])
        self.assertTrue(st["has_multiple_worktrees"])
        self.assertEqual(len(st["worktrees"]), 3)
        self.assertFalse(Path(st["db_path"]).exists())

    def test_end_to_end_review_rework_merge_and_rollback(self) -> None:
        st = run_cli(
            self.main_wt,
            "init",
            "--verify-cmd",
            "cmake --build build --config Release",
            "--max-rounds",
            "2",
        )
        self.assertTrue(st["initialized"])
        self.assertEqual(st["meta"]["verify_cmd"], "cmake --build build --config Release")

        # Dirty worktree submit must be rejected
        (self.agent_a_wt / "feature.cpp").write_text("int feat() { return 1; }\n", encoding="utf-8")
        run_git(self.agent_a_wt, "add", "feature.cpp")
        bad = run_cli(self.agent_a_wt, "submit", "--summary", "dirty try", expect_ok=False)
        self.assertFalse(bad["ok"])
        self.assertIn("未提交", bad["error"])

        # Commit and submit Round 1
        run_git(self.agent_a_wt, "commit", "-m", "feat: round 1")
        sha1 = run_git(self.agent_a_wt, "rev-parse", "HEAD")
        sub1 = run_cli(self.agent_a_wt, "submit", "--summary", "新增会话辅助函数", "--test-notes", "单元测试通过")
        req1 = sub1["request"]
        self.assertEqual(req1["status"], "QUEUED")
        self.assertEqual(req1["head_sha"], sha1)
        self.assertEqual(req1["round"], 1)

        # Main claims and requests changes
        claim1 = run_cli(self.main_wt, "claim")
        self.assertTrue(claim1["claimed"])
        self.assertEqual(claim1["request"]["status"], "REVIEWING")

        verd1 = run_cli(
            self.main_wt,
            "verdict",
            "--id",
            str(req1["id"]),
            "--verdict",
            "changes_requested",
            "--feedback",
            "缺少空指针保护",
        )
        self.assertEqual(verd1["request"]["status"], "CHANGES_REQUESTED")

        wakes = run_cli(self.agent_a_wt, "consume-wakes", "--role", "dev", "--branch", "feat/agent-a")
        self.assertEqual(len(wakes["signals"]), 1)
        self.assertIn("缺少空指针保护", wakes["signals"][0]["message"])

        # Developer fixes in Round 2 -> supersedes Round 1 and increments round to 2
        (self.agent_a_wt / "feature.cpp").write_text("int feat() { return 2; }\n", encoding="utf-8")
        run_git(self.agent_a_wt, "add", "feature.cpp")
        run_git(self.agent_a_wt, "commit", "-m", "fix: null guard")
        sha2 = run_git(self.agent_a_wt, "rev-parse", "HEAD")

        sub2 = run_cli(self.agent_a_wt, "submit", "--summary", "补充空指针保护")
        req2 = sub2["request"]
        self.assertEqual(req2["round"], 2)
        self.assertEqual(req2["head_sha"], sha2)
        self.assertEqual(req2["status"], "QUEUED")

        # Main claims, approves, merges, and simulates failed build gate -> clean rollback
        orig_main_sha = run_git(self.main_wt, "rev-parse", "HEAD")
        run_cli(self.main_wt, "claim")
        run_cli(self.main_wt, "verdict", "--id", str(req2["id"]), "--verdict", "approved")
        bm = run_cli(self.main_wt, "begin-merge", "--id", str(req2["id"]))
        self.assertEqual(bm["request"]["status"], "VERIFYING")
        self.assertTrue((self.main_wt / "feature.cpp").exists())

        fv_fail = run_cli(
            self.main_wt,
            "finish-verify",
            "--id",
            str(req2["id"]),
            "--passed",
            "0",
            "--log",
            "LNK2019 unresolved symbol",
        )
        self.assertEqual(fv_fail["request"]["status"], "BLOCKED_HUMAN")
        self.assertEqual(run_git(self.main_wt, "rev-parse", "HEAD"), orig_main_sha)
        self.assertFalse((self.main_wt / "feature.cpp").exists())

        # Human approves override -> direct merge -> verify pass -> MERGED
        app = run_cli(self.main_wt, "approve", "--id", str(req2["id"]), "--direct-merge", "--note", "人工确认通过")
        self.assertEqual(app["request"]["status"], "APPROVED")
        self.assertTrue(app["request"]["human_override"])

        run_cli(self.main_wt, "begin-merge", "--id", str(req2["id"]))
        fv_ok = run_cli(
            self.main_wt,
            "finish-verify",
            "--id",
            str(req2["id"]),
            "--passed",
            "1",
            "--log",
            "Release/Debug/RelWithDebInfo 0 errors",
        )
        self.assertEqual(fv_ok["request"]["status"], "MERGED")
        self.assertTrue((self.main_wt / "feature.cpp").exists())

    def test_sensitive_path_and_conflict_detection(self) -> None:
        run_cli(self.main_wt, "init")

        (self.agent_b_wt / "security_interlock.cpp").write_text("void stop() {}\n", encoding="utf-8")
        run_git(self.agent_b_wt, "add", "security_interlock.cpp")
        run_git(self.agent_b_wt, "commit", "-m", "touch interlock")
        sub_sens = run_cli(self.agent_b_wt, "submit", "--summary", "调整安全联锁策略")
        self.assertEqual(sub_sens["request"]["status"], "BLOCKED_HUMAN")
        self.assertIn("security_interlock.cpp", sub_sens["request"]["sensitive_hits"])

        (self.main_wt / "app.cpp").write_text("int main() { return 42; }\n", encoding="utf-8")
        run_git(self.main_wt, "add", "app.cpp")
        run_git(self.main_wt, "commit", "-m", "main change app.cpp")

        (self.agent_a_wt / "app.cpp").write_text("int main() { return 99; }\n", encoding="utf-8")
        run_git(self.agent_a_wt, "add", "app.cpp")
        run_git(self.agent_a_wt, "commit", "-m", "agent-a conflicting change")

        sub_conf = run_cli(self.agent_a_wt, "submit", "--summary", "修改返回值")
        self.assertEqual(sub_conf["request"]["conflict_status"], "conflict")
        claim_conf = run_cli(self.main_wt, "claim")
        self.assertFalse(claim_conf["claimed"])
        self.assertEqual(claim_conf["reason"], "conflict_rejected")
        self.assertEqual(claim_conf["request"]["status"], "CHANGES_REQUESTED")


if __name__ == "__main__":
    unittest.main()
