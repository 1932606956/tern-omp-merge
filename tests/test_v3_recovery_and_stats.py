import json
import os
import sqlite3
import subprocess
import tempfile
import unittest
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parent.parent
CLI_PATH = REPO_ROOT / "scripts" / "merge_queue_cli.py"


def run_git(cwd: Path, *args: str) -> str:
    res = subprocess.run(
        ["git", "-c", "user.name=Test", "-c", "user.email=test@example.org", "-c", "commit.gpgSign=false", *args],
        cwd=str(cwd),
        capture_output=True,
        text=True,
        encoding="utf-8",
        check=True,
    )
    return res.stdout.strip()


def run_cli(cwd: Path, *args: str, expect_ok: bool = True) -> dict:
    res = subprocess.run(
        ["python", str(CLI_PATH), "--cwd", str(cwd), "--json", *args],
        capture_output=True,
        text=True,
        encoding="utf-8",
    )
    payload = json.loads(res.stdout) if res.stdout.strip() else {"ok": False, "stderr": res.stderr}
    if expect_ok and (res.returncode != 0 or not payload.get("ok", True)):
        raise AssertionError(f"CLI {args} failed ({res.returncode}): {payload} {res.stderr}")
    return payload


class TestV3RecoveryMigrationAndStats(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory(prefix="omq-v3-py-")
        self.root = Path(self.tmp.name)
        self.main_dir = self.root / "main"
        self.dev_dir = self.root / "dev"
        self.main_dir.mkdir()
        run_git(self.main_dir, "init", "-q", "-b", "main")
        (self.main_dir / "base.txt").write_text("base\n", encoding="utf-8")
        run_git(self.main_dir, "add", "base.txt")
        run_git(self.main_dir, "commit", "-qm", "base")
        run_git(self.main_dir, "worktree", "add", "-q", "-b", "feat/dev", str(self.dev_dir))
        run_cli(self.main_dir, "init", "--verify-cmd=echo ok", "--max-rounds", "1")

    def tearDown(self) -> None:
        self.tmp.cleanup()

    def _commit(self, d: Path, name: str, content: str) -> str:
        (d / name).write_text(content, encoding="utf-8")
        run_git(d, "add", name)
        run_git(d, "commit", "-qm", f"update {name}")
        return run_git(d, "rev-parse", "HEAD")

    def test_d1_to_d9_recovery_paths_and_safety_lock(self) -> None:
        # Submit -> claim -> changes_requested hits ROUND_LIMIT (max_rounds=1)
        sha1 = self._commit(self.dev_dir, "a.txt", "v1\n")
        sub = run_cli(self.dev_dir, "submit", "--summary=v1")
        req_id = sub["request"]["id"]
        run_cli(self.main_dir, "claim")
        run_cli(self.main_dir, "verdict", "--id", str(req_id), "--verdict", "changes_requested", "--feedback=fix bug")

        st = run_cli(self.main_dir, "status")
        mr = next(r for r in st["requests"] if r["id"] == req_id)
        self.assertEqual(mr["status"], "BLOCKED_HUMAN")
        self.assertEqual(mr["blocked_reason"], "ROUND_LIMIT")

        # Requeue must reject exhausted ROUND_LIMIT
        bad_rq = run_cli(self.main_dir, "requeue", "--id", str(req_id), f"--expected-head={sha1}", expect_ok=False)
        self.assertFalse(bad_rq.get("ok"))

        # D1/D2: Pause first -> D8 keeps paused warning & paused state; extend_rework adds +1 and returns to CHANGES_REQUESTED
        run_cli(self.main_dir, "pause", "--reason=hold")
        rec = run_cli(
            self.main_dir,
            "recover",
            "--id", str(req_id),
            "--action=extend_rework",
            "--extra-rounds=1",
            f"--expected-head={sha1}",
            f"--expected-updated-at={mr['updated_at']}",
            "--note=fix edge",
        )
        self.assertTrue(rec["paused_warning"])
        self.assertEqual(rec["request"]["status"], "CHANGES_REQUESTED")
        self.assertEqual(rec["request"]["max_rounds"], 2)
        self.assertEqual(rec["request"]["safety_locked_sha"], sha1)

        # D6: Stale expected_updated_at rejected (prevents double extend)
        dup_rec = run_cli(
            self.main_dir,
            "recover",
            "--id", str(req_id),
            "--action=extend_rework",
            "--extra-rounds=1",
            f"--expected-updated-at={mr['updated_at']}",
            expect_ok=False,
        )
        self.assertFalse(dup_rec.get("ok"))
        # Queue remains paused (D8)
        self.assertTrue(run_cli(self.main_dir, "status")["meta"]["paused"])
        run_cli(self.main_dir, "resume")

        # D3: Safety block rejects normal extend_rework; safety_return requires confirm + note and locks old SHA
        sha2 = self._commit(self.dev_dir, "a.txt", "v2\n")
        sub2 = run_cli(self.dev_dir, "submit", "--summary=v2")
        req2 = sub2["request"]["id"]
        run_cli(self.main_dir, "claim")
        findings = json.dumps([{"id": "S1", "category": "SAFETY_BLOCK", "severity": "blocking", "description": "safety weakened"}])
        run_cli(self.main_dir, "verdict", "--id", str(req2), "--verdict", "blocked_human", "--feedback=safety issue", f"--findings-json={findings}")

        bad_ext = run_cli(self.main_dir, "recover", "--id", str(req2), "--action=extend_rework", expect_ok=False)
        self.assertFalse(bad_ext.get("ok"))
        bad_sr = run_cli(self.main_dir, "recover", "--id", str(req2), "--action=safety_return", "--note=fix it", expect_ok=False)
        self.assertFalse(bad_sr.get("ok"))
        ok_sr = run_cli(self.main_dir, "recover", "--id", str(req2), "--action=safety_return", "--confirm-safety-return", "--note=restore interlock")
        self.assertEqual(ok_sr["request"]["status"], "CHANGES_REQUESTED")
        self.assertEqual(ok_sr["request"]["safety_locked_sha"], sha2)

        # D4/D9: Re-opening DB preserves safety lock & requeue works on CHANGES_REQUESTED
        rq_ok = run_cli(self.main_dir, "requeue", "--id", str(req2), f"--expected-head={sha2}")
        self.assertEqual(rq_ok["request"]["status"], "QUEUED")

    def test_f1_to_f6_legacy_db_migration_preserves_locks_pause_and_stats(self) -> None:
        # Build a clean legacy v2 SQLite DB without v3 tables/columns
        with tempfile.TemporaryDirectory(prefix="omq-legacy-") as ltmp:
            lmain = Path(ltmp) / "main"
            lmain.mkdir()
            run_git(lmain, "init", "-q", "-b", "main")
            (lmain / "x.txt").write_text("x\n", encoding="utf-8")
            run_git(lmain, "add", "x.txt")
            run_git(lmain, "commit", "-qm", "init")
            qdir = lmain / ".git" / "omp-merge-queue"
            qdir.mkdir(parents=True)
            db_path = qdir / "queue.sqlite"
            conn = sqlite3.connect(str(db_path))
            conn.executescript(
                """
                CREATE TABLE queue_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
                INSERT INTO queue_meta VALUES ('schema_version', '2');
                INSERT INTO queue_meta VALUES ('paused', '1');
                INSERT INTO queue_meta VALUES ('judge_policy', 'tiered');
                INSERT INTO queue_meta VALUES ('target_branch', 'main');
                CREATE TABLE merge_requests (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    source_branch TEXT NOT NULL, source_worktree TEXT NOT NULL, target_branch TEXT NOT NULL,
                    head_sha TEXT NOT NULL, base_sha TEXT NOT NULL, status TEXT NOT NULL,
                    round INTEGER NOT NULL DEFAULT 1, max_rounds INTEGER NOT NULL DEFAULT 3,
                    summary TEXT DEFAULT '', test_notes TEXT DEFAULT '',
                    changed_files_json TEXT DEFAULT '[]', sensitive_hits_json TEXT DEFAULT '[]',
                    conflict_status TEXT DEFAULT 'unknown', review_feedback TEXT DEFAULT '',
                    verify_log TEXT DEFAULT '', pre_merge_main_sha TEXT DEFAULT '', merged_sha TEXT DEFAULT '',
                    human_override INTEGER DEFAULT 0, claimed_by_pid INTEGER,
                    created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
                );
                INSERT INTO merge_requests(source_branch, source_worktree, target_branch, head_sha, base_sha, status, round, max_rounds, review_feedback, created_at, updated_at)
                VALUES ('feat/old', 'C:/old', 'main', 'abc1234', 'def5678', 'BLOCKED_HUMAN', 3, 3, '达到轮次上限', 1000, 1000);
                CREATE TABLE queue_events (
                    id INTEGER PRIMARY KEY AUTOINCREMENT, request_id INTEGER, actor TEXT, action TEXT,
                    from_status TEXT, to_status TEXT, detail TEXT, created_at INTEGER NOT NULL
                );
                CREATE TABLE wake_signals (
                    id INTEGER PRIMARY KEY AUTOINCREMENT, target_role TEXT, target_branch TEXT,
                    request_id INTEGER, kind TEXT, message TEXT, created_at INTEGER NOT NULL, consumed_at INTEGER
                );
                CREATE TABLE peers (
                    worktree_key TEXT PRIMARY KEY, worktree_path TEXT, branch TEXT, role TEXT,
                    omp_pid INTEGER, session_id TEXT, tern_pane INTEGER, agent_state TEXT,
                    head_sha TEXT, dirty INTEGER DEFAULT 0, updated_at INTEGER NOT NULL
                );
                CREATE TABLE todo_tasks (
                    id INTEGER PRIMARY KEY AUTOINCREMENT, title TEXT, body TEXT, status TEXT,
                    source_column TEXT, assigned_branch TEXT, assigned_worktree TEXT,
                    merge_request_id INTEGER, origin TEXT, note TEXT, board_dirty INTEGER DEFAULT 0,
                    created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, completed_at INTEGER
                );
                """
            )
            conn.commit()
            conn.close()

            st = run_cli(lmain, "status", "--include-stats")
            self.assertTrue(st["meta"]["paused"])
            self.assertEqual(st["meta"]["judge_policy"], "tiered")
            self.assertEqual(st["meta"]["round_policy"], "legacy")
            self.assertEqual(len(st["requests"]), 1)
            self.assertEqual(st["requests"][0]["status"], "BLOCKED_HUMAN")
            self.assertEqual(st["requests"][0]["blocked_reason"], "ROUND_LIMIT")
            # Legacy untagged request stats should not fabricate categories
            stats = st["stats"]
            self.assertEqual(stats["overall"]["completed_tasks"], 0)
            self.assertIn("overall", stats)
            self.assertIn("rework_reasons", stats)
            self.assertIn("UNKNOWN", stats["rework_reasons"])

    def test_stats_chain_denominators_exclude_superseded(self) -> None:
        # First submission gets reworked (legacy untagged -> UNKNOWN), second supersedes and merges
        run_cli(self.main_dir, "config", "--max-rounds", "3")
        self._commit(self.dev_dir, "s.txt", "s1\n")
        sub1 = run_cli(self.dev_dir, "submit", "--summary=s1")
        req1 = sub1["request"]["id"]
        run_cli(self.main_dir, "claim")
        run_cli(self.main_dir, "verdict", "--id", str(req1), "--verdict", "changes_requested", "--feedback=fix")
        self._commit(self.dev_dir, "s.txt", "s2\n")
        sub2 = run_cli(self.dev_dir, "submit", "--summary=s2")
        req2 = sub2["request"]["id"]
        run_cli(self.main_dir, "claim")
        run_cli(self.main_dir, "verdict", "--id", str(req2), "--verdict", "approved", "--feedback=ok")
        run_cli(self.main_dir, "begin-merge", "--id", str(req2))
        run_cli(self.main_dir, "finish-verify", "--id", str(req2), "--passed", "1", "--log=ok")

        stats = run_cli(self.main_dir, "stats")["stats"]
        self.assertEqual(stats["overall"]["completed_tasks"], 1)
        self.assertEqual(stats["overall"]["total_chains"], 1)
        self.assertIn("UNKNOWN", stats["rework_reasons"])
        self.assertEqual(stats["review_quality"]["pre_review_runs"], 0)

    def test_observability_pending_collab_counts(self) -> None:
        st0 = run_cli(self.main_dir, "status")
        self.assertEqual(st0["observability"]["pending_collab_count"], 0)
        self.assertEqual(len(st0["observability"]["open_collabs"]), 0)

        created = run_cli(self.dev_dir, "collab", "submit", "--req-type=plan_confirm", "--title=check contract")
        cid = str(created["request"]["id"])
        st1 = run_cli(self.main_dir, "status")
        self.assertEqual(st1["observability"]["pending_collab_count"], 1)
        self.assertEqual(len(st1["observability"]["open_collabs"]), 1)

        run_cli(self.main_dir, "collab", "reply", "--id", cid, "--reply=ok")
        st2 = run_cli(self.main_dir, "status")
        self.assertEqual(st2["observability"]["pending_collab_count"], 0)
        self.assertEqual(len(st2["observability"]["open_collabs"]), 0)

        run_cli(self.main_dir, "collab", "close", "--id", cid, "--reply=done")
        st3 = run_cli(self.main_dir, "status")
        self.assertEqual(st3["observability"]["pending_collab_count"], 0)
        self.assertEqual(len(st3["observability"]["open_collabs"]), 0)


if __name__ == "__main__":
    unittest.main()
