from __future__ import annotations

import json
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

CLI_PATH = Path(__file__).resolve().parent.parent / "scripts" / "merge_queue_cli.py"


def git(cwd: Path, *args: str) -> str:
    res = subprocess.run(["git", "-C", str(cwd), *args], check=True, capture_output=True, text=True, encoding="utf-8")
    return res.stdout.strip()


class ReviewProviderTests(unittest.TestCase):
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

    def commit_feature(self, name: str, content: str) -> None:
        git(self.repo, "checkout", "-q", "feat")
        (self.repo / name).write_text(content, encoding="utf-8")
        git(self.repo, "add", name)
        git(self.repo, "commit", "-qm", f"add {name}")

    def test_unconfigured_defaults_to_plain_and_empty_diff_block(self) -> None:
        rc, st = self.run_cli("status")
        self.assertEqual(rc, 0)
        self.assertEqual(st["diff_block"], "")

        self.commit_feature("b.txt", "hello\n")
        rc, sub = self.run_cli("submit", "--summary", "plain")
        self.assertEqual(rc, 0)
        rid = sub["request"]["id"]
        git(self.repo, "checkout", "-q", "main")
        rc, claimed = self.run_cli("claim")
        self.assertEqual(rc, 0)
        self.assertEqual(claimed["request"]["diff_review"]["mode"], "plain")
        self.assertTrue(claimed["request"]["diff_cmd"].startswith("git diff "))
        rc, verd = self.run_cli("verdict", "--id", str(rid), "--verdict", "approved")
        self.assertEqual((rc, verd["request"]["status"]), (0, "APPROVED"))

    def test_env_off_ignores_home_config(self) -> None:
        cfg_file = self.home / ".omp" / "omp-merge.json"
        cfg_file.parent.mkdir(parents=True)
        cfg_file.write_text(
            json.dumps({"schema": 1, "review_provider": ["nonexistent"], "tern_diff_block": "custom.review"}),
            encoding="utf-8",
        )
        env_off = {**self.base_env, "OMP_MERGE_CONFIG": "off"}
        rc, st = self.run_cli("status", env=env_off)
        self.assertEqual(rc, 0)
        self.assertEqual(st["diff_block"], "")

    def test_custom_provider_plan_verify_and_diff_block(self) -> None:
        mock_script = self.tmp / "mock_ok.py"
        mock_script.write_text(
            "import json, sys\n"
            "if sys.argv[1] == 'plan':\n"
            "    print(json.dumps({'ok': True, 'mode': 'custom', 'cmd': 'custom-diff --show 1', "
            "'argv': [['custom-diff', '--show', '1']], 'commits': ['1'], 'provider': {'name': 'mock'}, "
            "'reason': '', 'message': ''}))\n"
            "elif sys.argv[1] == 'verify':\n"
            "    print(json.dumps({'ok': True}))\n",
            encoding="utf-8",
        )
        cfg_file = self.tmp / "omp-merge.json"
        cfg_file.write_text(
            json.dumps(
                {
                    "schema": 1,
                    "review_provider": [sys.executable, "-B", "-E", str(mock_script)],
                    "tern_diff_block": "custom-diff.review",
                }
            ),
            encoding="utf-8",
        )
        env = {**self.base_env, "OMP_MERGE_CONFIG": str(cfg_file)}
        rc, st = self.run_cli("status", env=env)
        self.assertEqual((rc, st["diff_block"]), (0, "custom-diff.review"))

        self.commit_feature("c.txt", "ok\n")
        rc, sub = self.run_cli("submit", "--summary", "custom", env=env)
        rid = sub["request"]["id"]
        git(self.repo, "checkout", "-q", "main")
        rc, claimed = self.run_cli("claim", env=env)
        self.assertEqual(rc, 0)
        self.assertEqual(claimed["request"]["diff_review"]["mode"], "custom")
        self.assertEqual(claimed["request"]["diff_cmd"], "custom-diff --show 1")
        rc, verd = self.run_cli("verdict", "--id", str(rid), "--verdict", "approved", env=env)
        self.assertEqual((rc, verd["request"]["status"]), (0, "APPROVED"))

    def test_blocked_provider_and_verify_denied_fail_closed(self) -> None:
        mock_script = self.tmp / "mock_block.py"
        mock_script.write_text(
            "import json, sys\n"
            "if sys.argv[1] == 'plan':\n"
            "    print(json.dumps({'ok': True, 'mode': 'blocked', 'cmd': '', 'argv': [], "
            "'commits': [], 'provider': None, 'reason': 'policy_blocked', 'message': 'blocked by policy'}))\n"
            "elif sys.argv[1] == 'verify':\n"
            "    print(json.dumps({'ok': False, 'error': 'policy denied'}))\n"
            "    sys.exit(1)\n",
            encoding="utf-8",
        )
        cfg_file = self.tmp / "omp-merge.json"
        cfg_file.write_text(
            json.dumps({"schema": 1, "review_provider": [sys.executable, "-B", "-E", str(mock_script)]}),
            encoding="utf-8",
        )
        env = {**self.base_env, "OMP_MERGE_CONFIG": str(cfg_file)}
        self.commit_feature("d.txt", "restricted\n")
        rc, sub = self.run_cli("submit", "--summary", "blocked", env=env)
        rid = sub["request"]["id"]
        git(self.repo, "checkout", "-q", "main")
        rc, claimed = self.run_cli("claim", env=env)
        self.assertEqual(claimed["request"]["diff_review"]["mode"], "blocked")
        self.assertEqual(claimed["request"]["diff_cmd"], "")
        self.assertEqual(claimed["request"]["diff_review"]["reason"], "policy_blocked")

        rc_app, app_res = self.run_cli("verdict", "--id", str(rid), "--verdict", "approved", env=env)
        self.assertNotEqual(rc_app, 0)
        self.assertIn("policy denied", app_res["error"])

        rc_bh, bh_res = self.run_cli("verdict", "--id", str(rid), "--verdict", "blocked_human", env=env)
        self.assertEqual((rc_bh, bh_res["request"]["status"]), (0, "BLOCKED_HUMAN"))

    def test_invalid_config_missing_config_and_crashing_provider_fail_closed(self) -> None:
        self.commit_feature("e.txt", "data\n")
        _, sub = self.run_cli("submit", "--summary", "fail-closed")
        rid = sub["request"]["id"]
        git(self.repo, "checkout", "-q", "main")

        missing_env = {**self.base_env, "OMP_MERGE_CONFIG": str(self.tmp / "missing.json")}
        _, claimed = self.run_cli("claim", env=missing_env)
        self.assertEqual(claimed["request"]["diff_review"]["mode"], "blocked")
        self.assertEqual(claimed["request"]["diff_review"]["reason"], "config_invalid")
        rc, bad_v = self.run_cli("verdict", "--id", str(rid), "--verdict", "approved", env=missing_env)
        self.assertNotEqual(rc, 0)
        self.assertFalse(bad_v["ok"])

        bad_cfg = self.tmp / "bad.json"
        bad_cfg.write_text("{not json", encoding="utf-8")
        bad_env = {**self.base_env, "OMP_MERGE_CONFIG": str(bad_cfg)}
        rc, bad_v2 = self.run_cli("verdict", "--id", str(rid), "--verdict", "approved", env=bad_env)
        self.assertNotEqual(rc, 0)
        self.assertFalse(bad_v2["ok"])

        crash_script = self.tmp / "crash.py"
        crash_script.write_text("import sys; sys.stderr.write('boom'); sys.exit(2)\n", encoding="utf-8")
        crash_cfg = self.tmp / "crash.json"
        crash_cfg.write_text(
            json.dumps({"schema": 1, "review_provider": [sys.executable, "-B", "-E", str(crash_script)]}),
            encoding="utf-8",
        )
        crash_env = {**self.base_env, "OMP_MERGE_CONFIG": str(crash_cfg)}
        self.run_cli("requeue", "--id", str(rid), env=crash_env)
        _, claimed_crash = self.run_cli("claim", env=crash_env)
        self.assertEqual(claimed_crash["request"]["diff_review"]["mode"], "blocked")
        self.assertEqual(claimed_crash["request"]["diff_review"]["reason"], "provider_error")
        rc, bad_v3 = self.run_cli("verdict", "--id", str(rid), "--verdict", "approved", env=crash_env)
        self.assertNotEqual(rc, 0)
        self.assertIn("boom", bad_v3["error"])


if __name__ == "__main__":
    unittest.main()
