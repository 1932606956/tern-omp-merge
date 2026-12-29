from __future__ import annotations

import json
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

CLI_PATH = Path(__file__).resolve().parent.parent / "scripts" / "merge_queue_cli.py"
MAGIC = b"E-SafeNet\x00\x00\x00LOCK"


def git(cwd: Path, *args: str) -> str:
    res = subprocess.run(["git", "-C", str(cwd), *args], check=True, capture_output=True, text=True, encoding="utf-8")
    return res.stdout.strip()


class SystemGitReviewAndDisplayConfigTests(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory(ignore_cleanup_errors=True)
        self.tmp = Path(self._tmp.name)
        self.home = self.tmp / "home"
        self.home.mkdir()
        self.base_env = {
            **os.environ,
            "USERPROFILE": str(self.home),
            "HOME": str(self.home),
        }
        self.base_env.pop("OMP_MERGE_CONFIG", None)

        self.repo = self.tmp / "app"
        self.repo.mkdir()
        git(self.repo, "init", "-q", "-b", "main")
        git(self.repo, "config", "user.name", "Test Engineer")
        git(self.repo, "config", "user.email", "engineer@example.com")
        git(self.repo, "config", "core.autocrlf", "false")
        (self.repo / "a.txt").write_text("base\n", encoding="utf-8")
        git(self.repo, "add", ".")
        git(self.repo, "commit", "-qm", "base")
        self.run_cli("init")
        git(self.repo, "checkout", "-q", "-b", "feat")

    def tearDown(self) -> None:
        self._tmp.cleanup()

    def run_cli(self, *args: str, env: dict | None = None) -> tuple[int, dict]:
        res = subprocess.run(
            [sys.executable, "-B", "-E", str(CLI_PATH), "--cwd", str(self.repo), "--json", *args],
            capture_output=True,
            text=True,
            encoding="utf-8",
            env=self.base_env if env is None else env,
        )
        return res.returncode, json.loads(res.stdout)

    def commit_feature(self, name: str, content: str | bytes, branch: str = "feat") -> None:
        git(self.repo, "checkout", "-q", branch)
        target = self.repo / name
        target.parent.mkdir(parents=True, exist_ok=True)
        if isinstance(content, bytes):
            target.write_bytes(content)
        else:
            target.write_text(content, encoding="utf-8")
        git(self.repo, "add", name)
        git(self.repo, "commit", "-qm", f"add {name}")

    def test_plain_git_review_and_merge_without_external_plugins(self) -> None:
        rc, st = self.run_cli("status")
        self.assertEqual(rc, 0)
        self.assertEqual(st["diff_block"], "")

        self.commit_feature("src/engine.cpp", "int calc() { return 42; }\n")
        base = git(self.repo, "merge-base", "main", "HEAD")
        head = git(self.repo, "rev-parse", "HEAD")
        rc, sub = self.run_cli("submit", "--summary", "plain cpp")
        self.assertEqual(rc, 0)
        rid = sub["request"]["id"]
        git(self.repo, "checkout", "-q", "main")

        rc, claimed = self.run_cli("claim")
        self.assertEqual(rc, 0)
        self.assertEqual(claimed["request"]["diff_review"]["mode"], "plain")
        self.assertEqual(claimed["request"]["diff_cmd"], f"git diff {base}...{head}")

        rc, verd = self.run_cli("verdict", "--id", str(rid), "--verdict", "approved")
        self.assertEqual((rc, verd["request"]["status"]), (0, "APPROVED"))
        rc, beg = self.run_cli("begin-merge", "--id", str(rid), "--finalize-if-no-verify")
        self.assertEqual((rc, beg["ok"], beg["request"]["status"]), (0, True, "MERGED"))

    def test_display_diff_block_ignores_legacy_provider_and_never_blocks_review(self) -> None:
        marker = self.tmp / "should_not_run.txt"
        trap = self.tmp / "trap.py"
        trap.write_text(f"from pathlib import Path; Path({str(marker)!r}).write_text('ran'); raise SystemExit(1)\n", encoding="utf-8")

        cfg_file = self.home / ".omp" / "omp-merge.json"
        cfg_file.parent.mkdir(parents=True)
        cfg_file.write_text(
            json.dumps(
                {
                    "schema": 1,
                    "review_provider": [sys.executable, "-B", "-E", str(trap)],
                    "tern_diff_block": "esafenet-diff.review",
                }
            ),
            encoding="utf-8",
        )
        rc, st = self.run_cli("status")
        self.assertEqual((rc, st["diff_block"]), (0, "esafenet-diff.review"))

        env_off = {**self.base_env, "OMP_MERGE_CONFIG": "off"}
        rc_off, st_off = self.run_cli("status", env=env_off)
        self.assertEqual((rc_off, st_off["diff_block"]), (0, ""))

        self.commit_feature("src/mod.py", "VALUE = 1\n")
        _, sub = self.run_cli("submit", "--summary", "py change")
        rid = sub["request"]["id"]
        git(self.repo, "checkout", "-q", "main")
        rc_cl, claimed = self.run_cli("claim")
        self.assertEqual(rc_cl, 0)
        self.assertEqual(claimed["request"]["diff_review"]["mode"], "plain")
        self.assertFalse(marker.exists())

        bad_cfg = self.tmp / "bad.json"
        bad_cfg.write_text("{not json", encoding="utf-8")
        bad_env = {**self.base_env, "OMP_MERGE_CONFIG": str(bad_cfg)}
        rc_st_bad, st_bad = self.run_cli("status", env=bad_env)
        self.assertEqual((rc_st_bad, st_bad["diff_block"]), (0, ""))
        rc_v, verd = self.run_cli("verdict", "--id", str(rid), "--verdict", "approved", env=bad_env)
        self.assertEqual((rc_v, verd["request"]["status"]), (0, "APPROVED"))
        self.assertFalse(marker.exists())

    def test_normal_binary_assets_are_compatible(self) -> None:
        self.commit_feature("assets/banner.png", b"\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR")
        self.commit_feature("assets/logo.ico", b"\x00\x00\x01\x00\x01\x00\x10\x10")
        self.commit_feature("vendor/plugin.dll", b"MZ\x90\x00\x03\x00\x00\x00")
        self.commit_feature("data/model.bin", b"\x00\xff\x01\x02\x7f\x80")
        self.commit_feature("src/gbk.cpp", "// 中文注释\nint ok = 1;\n".encode("cp936"))

        _, sub = self.run_cli("submit", "--summary", "assets + gbk")
        rid = sub["request"]["id"]
        git(self.repo, "checkout", "-q", "main")
        rc, claimed = self.run_cli("claim")
        self.assertEqual(rc, 0)
        self.assertEqual(claimed["request"]["diff_review"]["mode"], "plain")
        rc_v, verd = self.run_cli("verdict", "--id", str(rid), "--verdict", "approved")
        self.assertEqual((rc_v, verd["request"]["status"]), (0, "APPROVED"))

    def test_unreadable_source_diffs_block_auto_approval_to_blocked_human(self) -> None:
        # 1. Ciphertext source file
        self.commit_feature("src/secret.cpp", bytes(12) + MAGIC + b"cipher")
        _, sub = self.run_cli("submit", "--summary", "encrypted cpp")
        rid = sub["request"]["id"]
        git(self.repo, "checkout", "-q", "main")

        rc, claimed = self.run_cli("claim")
        self.assertEqual(rc, 0)
        self.assertEqual(claimed["request"]["diff_review"]["mode"], "blocked")
        self.assertEqual(claimed["request"]["diff_cmd"], "")
        self.assertEqual(claimed["request"]["diff_review"]["reason"], "unreadable_source_diff")
        self.assertEqual(claimed["request"]["diff_review"]["unreadable_files"], ["src/secret.cpp"])

        # Attempting approved without human_override converts to BLOCKED_HUMAN
        rc_v, verd = self.run_cli("verdict", "--id", str(rid), "--verdict", "approved", "--feedback", "try auto")
        self.assertEqual(rc_v, 0)
        self.assertEqual(verd["request"]["status"], "BLOCKED_HUMAN")
        self.assertIn("src/secret.cpp", verd["request"]["review_feedback"])

        # Explicit human override can still release it
        self.run_cli("approve", "--id", str(rid), "--note", "human checked")
        self.run_cli("claim")
        rc_h, verd_h = self.run_cli("verdict", "--id", str(rid), "--verdict", "approved")
        self.assertEqual((rc_h, verd_h["request"]["status"]), (0, "APPROVED"))
        self.run_cli("reject", "--id", str(rid), "--note", "cleanup")

        # 2. Headless binary control bytes without NUL
        git(self.repo, "checkout", "-q", "-b", "feat-ctrl", "main")
        self.commit_feature("src/opaque.ts", b"\x01\x02\x07\x14export const x = 1;\n", branch="feat-ctrl")
        _, sub2 = self.run_cli("submit", "--summary", "opaque ts")
        rid2 = sub2["request"]["id"]
        git(self.repo, "checkout", "-q", "main")
        _, claimed2 = self.run_cli("claim")
        self.assertEqual(claimed2["request"]["diff_review"]["mode"], "blocked")
        self.assertEqual(claimed2["request"]["diff_review"]["unreadable_files"], ["src/opaque.ts"])
        _, verd2 = self.run_cli("verdict", "--id", str(rid2), "--verdict", "approved")
        self.assertEqual(verd2["request"]["status"], "BLOCKED_HUMAN")

        # 3. Source masked by .gitattributes -diff on main worktree
        (self.repo / ".gitattributes").write_text("*.py -diff\n", encoding="utf-8")
        git(self.repo, "add", ".gitattributes")
        git(self.repo, "commit", "-qm", "main gitattributes -diff")
        git(self.repo, "checkout", "-q", "-b", "feat-attr", "main")
        (self.repo / "masked.py").write_text("x = 1\n", encoding="utf-8")
        git(self.repo, "add", "masked.py")
        git(self.repo, "commit", "-qm", "masked py")
        _, sub3 = self.run_cli("submit", "--summary", "masked py")
        rid3 = sub3["request"]["id"]
        git(self.repo, "checkout", "-q", "main")
        _, claimed3 = self.run_cli("claim")
        self.assertEqual(claimed3["request"]["diff_review"]["mode"], "blocked")
        self.assertEqual(claimed3["request"]["diff_review"]["unreadable_files"], ["masked.py"])
        _, verd3 = self.run_cli("verdict", "--id", str(rid3), "--verdict", "approved")
        self.assertEqual(verd3["request"]["status"], "BLOCKED_HUMAN")


if __name__ == "__main__":
    unittest.main()
