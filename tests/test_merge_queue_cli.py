from __future__ import annotations

import json
import os
import sqlite3
import subprocess
import sys
import tempfile
import time
import unittest
from pathlib import Path

CLI_PATH = Path(__file__).resolve().parent.parent / "scripts" / "merge_queue_cli.py"
SCRIPTS_DIR = Path(__file__).resolve().parent.parent / "scripts"
if str(SCRIPTS_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPTS_DIR))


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

    def test_p0_state_machine_guards_and_branch_enforcement(self) -> None:
        run_cli(self.main_wt, "init", "--verify-cmd", "echo ok")

        (self.agent_a_wt / "p0.cpp").write_text("int p0() { return 1; }\n", encoding="utf-8")
        run_git(self.agent_a_wt, "add", "p0.cpp")
        run_git(self.agent_a_wt, "commit", "-m", "feat: p0")
        sub = run_cli(self.agent_a_wt, "submit", "--summary", "p0 test")
        rid = sub["request"]["id"]

        # Dev branch must be rejected on claim / verdict / rework
        bad_claim = run_cli(self.agent_a_wt, "claim", expect_ok=False)
        self.assertFalse(bad_claim["ok"])
        bad_verd_dev = run_cli(
            self.agent_a_wt, "verdict", "--id", str(rid), "--verdict", "approved", expect_ok=False
        )
        self.assertFalse(bad_verd_dev["ok"])
        bad_rework_dev = run_cli(
            self.agent_a_wt, "rework", "--branch", "feat/agent-a", "--feedback", "fix", expect_ok=False
        )
        self.assertFalse(bad_rework_dev["ok"])

        # QUEUED request cannot receive verdict directly without claim
        bad_verd_queued = run_cli(
            self.main_wt, "verdict", "--id", str(rid), "--verdict", "approved", expect_ok=False
        )
        self.assertFalse(bad_verd_queued["ok"])

        # Main claims with live pid; REVIEWING cannot skip verdict to begin-merge
        claim = run_cli(self.main_wt, "claim", "--pid", str(os.getpid()))
        self.assertTrue(claim["claimed"])
        self.assertEqual(claim["request"]["status"], "REVIEWING")
        self.assertEqual(claim["request"]["claimed_by_pid"], os.getpid())

        bad_bm = run_cli(self.main_wt, "begin-merge", "--id", str(rid), expect_ok=False)
        self.assertFalse(bad_bm["ok"])

        # Verdict clears claimed_by_pid
        verd = run_cli(self.main_wt, "verdict", "--id", str(rid), "--verdict", "approved")
        self.assertEqual(verd["request"]["status"], "APPROVED")
        self.assertIsNone(verd["request"]["claimed_by_pid"])

        # Enter VERIFYING -> reject & requeue must be blocked to protect main tree
        bm = run_cli(self.main_wt, "begin-merge", "--id", str(rid))
        self.assertEqual(bm["request"]["status"], "VERIFYING")
        bad_rej = run_cli(self.main_wt, "reject", "--id", str(rid), "--note", "nope", expect_ok=False)
        self.assertFalse(bad_rej["ok"])
        bad_req = run_cli(self.main_wt, "requeue", "--id", str(rid), expect_ok=False)
        self.assertFalse(bad_req["ok"])

        # Finish verify pass -> MERGED
        fv = run_cli(self.main_wt, "finish-verify", "--id", str(rid), "--passed", "1", "--log", "ok")
        self.assertEqual(fv["request"]["status"], "MERGED")

        # Heartbeat offline must clear omp_pid
        run_cli(self.agent_a_wt, "heartbeat", "--pid", str(os.getpid()), "--state", "idle")
        st_online = run_cli(self.main_wt, "status")
        peer_a = next(p for p in st_online["peers"] if p["branch"] == "feat/agent-a")
        self.assertEqual(peer_a["omp_pid"], os.getpid())
        self.assertTrue(peer_a["online"])

        run_cli(self.agent_a_wt, "heartbeat", "--state", "offline")
        st_offline = run_cli(self.main_wt, "status")
        peer_a_off = next(p for p in st_offline["peers"] if p["branch"] == "feat/agent-a")
        self.assertIsNone(peer_a_off["omp_pid"])
        self.assertFalse(peer_a_off["online"])
        self.assertEqual(peer_a_off["agent_state"], "offline")

    def test_null_pid_ttl_lease_does_not_prematurely_reap(self) -> None:
        st_init = run_cli(self.main_wt, "init")
        db_path = st_init["db_path"]

        (self.agent_a_wt / "lease.cpp").write_text("int lease() { return 1; }\n", encoding="utf-8")
        run_git(self.agent_a_wt, "add", "lease.cpp")
        run_git(self.agent_a_wt, "commit", "-m", "feat: lease")
        sub = run_cli(self.agent_a_wt, "submit", "--summary", "lease test")
        rid = sub["request"]["id"]

        # Claim without --pid -> claimed_by_pid stays NULL
        claimed = run_cli(self.main_wt, "claim")
        self.assertTrue(claimed["claimed"])
        self.assertEqual(claimed["request"]["status"], "REVIEWING")
        self.assertIsNone(claimed["request"]["claimed_by_pid"])

        # Immediate status (triggers reconcile_stale_locks) must NOT reap the fresh NULL-PID lease
        st1 = run_cli(self.main_wt, "status")
        req1 = next(r for r in st1["requests"] if r["id"] == rid)
        self.assertEqual(req1["status"], "REVIEWING")

        # Backdate updated_at past stale_lock_ttl_sec (default 1800s) -> must reap back to QUEUED
        expired_ms = int(time.time() * 1000) - 1805 * 1000
        conn = sqlite3.connect(db_path)
        try:
            conn.execute("UPDATE merge_requests SET updated_at = ? WHERE id = ?", (expired_ms, rid))
            conn.commit()
        finally:
            conn.close()

        st2 = run_cli(self.main_wt, "status")
        req2 = next(r for r in st2["requests"] if r["id"] == rid)
        self.assertEqual(req2["status"], "QUEUED")

    def test_orphan_branch_sensitive_path_is_detected(self) -> None:
        run_cli(self.main_wt, "init")
        orphan_wt = Path(self._tmp.name) / "app_core-orphan"
        run_git(self.main_wt, "worktree", "add", "--orphan", "-b", "feat/orphan", str(orphan_wt))
        (orphan_wt / "auth_secret.txt").write_text("token=123\n", encoding="utf-8")
        run_git(orphan_wt, "add", "auth_secret.txt")
        run_git(orphan_wt, "commit", "-m", "orphan secret")

        sub = run_cli(orphan_wt, "submit", "--summary", "orphan branch")
        req = sub["request"]
        self.assertIn("auth_secret.txt", req["changed_files"])
        self.assertIn("auth_secret.txt", req["sensitive_hits"])
        self.assertEqual(req["status"], "BLOCKED_HUMAN")

    def test_submit_blocks_todo_md_and_links_active_todo_task(self) -> None:
        st_init = run_cli(self.main_wt, "init")
        db_path = st_init["db_path"]

        # Modifying TODO.md on dev branch must be blocked on submit (force-add past local exclude)
        (self.agent_a_wt / "TODO.md").write_text("## 待做\n- [ ] bad\n", encoding="utf-8")
        run_git(self.agent_a_wt, "add", "-f", "TODO.md")
        run_git(self.agent_a_wt, "commit", "-m", "bad: touch TODO.md")
        bad = run_cli(self.agent_a_wt, "submit", "--summary", "touch todo", expect_ok=False)
        self.assertFalse(bad["ok"])
        self.assertIn("TODO.md", bad["error"])

        # Reset dev branch and commit a clean code file, seed active todo_task
        run_git(self.agent_a_wt, "reset", "--hard", "HEAD~1")
        (self.agent_a_wt / "clean.cpp").write_text("int clean() { return 7; }\n", encoding="utf-8")
        run_git(self.agent_a_wt, "add", "clean.cpp")
        run_git(self.agent_a_wt, "commit", "-m", "feat: clean task")

        now_ts = int(time.time() * 1000)
        conn = sqlite3.connect(db_path)
        try:
            cur = conn.execute(
                "INSERT INTO todo_tasks(title, body, status, source_column, assigned_branch, assigned_worktree, origin, created_at, updated_at, completed_at) "
                "VALUES(?, ?, 'IN_PROGRESS', 'todo', 'feat/agent-a', ?, 'board', ?, ?, 0)",
                ("实现 clean 函数", "", str(self.agent_a_wt), now_ts, now_ts),
            )
            task_id = int(cur.lastrowid)
            conn.commit()
        finally:
            conn.close()

        sub = run_cli(self.agent_a_wt, "submit", "--summary", "clean impl")
        req = sub["request"]
        self.assertEqual(req["status"], "QUEUED")
        self.assertEqual(req["todo_task_id"], task_id)

        conn = sqlite3.connect(db_path)
        try:
            row = conn.execute("SELECT merge_request_id FROM todo_tasks WHERE id = ?", (task_id,)).fetchone()
            self.assertEqual(row[0], req["id"])
        finally:
            conn.close()

    def test_rework_subcommand_round_melt_boundary(self) -> None:
        run_cli(self.main_wt, "init", "--max-rounds", "3")

        # Round 1 commit & submit
        (self.agent_a_wt / "rw.cpp").write_text("int rw() { return 1; }\n", encoding="utf-8")
        run_git(self.agent_a_wt, "add", "rw.cpp")
        run_git(self.agent_a_wt, "commit", "-m", "r1")
        run_cli(self.agent_a_wt, "submit", "--summary", "r1")

        # Main issues rework on R1 -> stays CHANGES_REQUESTED (round 1)
        rw1 = run_cli(self.main_wt, "rework", "--branch", "feat/agent-a", "--feedback", "fix r1")
        self.assertEqual(rw1["request"]["status"], "CHANGES_REQUESTED")
        self.assertEqual(rw1["request"]["round"], 1)

        # Dev makes R2 commit, main issues rework directly -> round increments 1->2, stays CHANGES_REQUESTED
        (self.agent_a_wt / "rw.cpp").write_text("int rw() { return 2; }\n", encoding="utf-8")
        run_git(self.agent_a_wt, "add", "rw.cpp")
        run_git(self.agent_a_wt, "commit", "-m", "r2")
        rw2 = run_cli(self.main_wt, "rework", "--branch", "feat/agent-a", "--feedback", "fix r2")
        self.assertEqual(rw2["request"]["status"], "CHANGES_REQUESTED")
        self.assertEqual(rw2["request"]["round"], 2)

        # Dev makes R3 commit, main issues rework -> round increments 2->3 (== max_rounds), MUST stay CHANGES_REQUESTED
        (self.agent_a_wt / "rw.cpp").write_text("int rw() { return 3; }\n", encoding="utf-8")
        run_git(self.agent_a_wt, "add", "rw.cpp")
        run_git(self.agent_a_wt, "commit", "-m", "r3")
        rw3 = run_cli(self.main_wt, "rework", "--branch", "feat/agent-a", "--feedback", "fix r3")
        self.assertEqual(rw3["request"]["status"], "CHANGES_REQUESTED")
        self.assertEqual(rw3["request"]["round"], 3)

        # Dev makes R4 commit, main issues rework -> round increments 3->4 (> max_rounds), enters BLOCKED_HUMAN
        (self.agent_a_wt / "rw.cpp").write_text("int rw() { return 4; }\n", encoding="utf-8")
        run_git(self.agent_a_wt, "add", "rw.cpp")
        run_git(self.agent_a_wt, "commit", "-m", "r4")
        rw4 = run_cli(self.main_wt, "rework", "--branch", "feat/agent-a", "--feedback", "fix r4")
        self.assertEqual(rw4["request"]["status"], "BLOCKED_HUMAN")
        self.assertEqual(rw4["request"]["round"], 4)

    def test_schema_v1_migrates_idempotently_to_v2(self) -> None:
        import merge_queue_cli as mq

        db_file = Path(self._tmp.name) / "legacy_v1.sqlite"
        conn = sqlite3.connect(str(db_file))
        try:
            conn.executescript(
                """
                CREATE TABLE queue_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
                INSERT INTO queue_meta(key, value) VALUES('schema_version', '1'), ('target_branch', 'main');
                CREATE TABLE merge_requests (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    source_branch TEXT NOT NULL,
                    source_worktree TEXT NOT NULL,
                    target_branch TEXT NOT NULL,
                    head_sha TEXT NOT NULL,
                    base_sha TEXT NOT NULL DEFAULT '',
                    status TEXT NOT NULL,
                    round INTEGER NOT NULL DEFAULT 1,
                    max_rounds INTEGER NOT NULL DEFAULT 3,
                    summary TEXT NOT NULL DEFAULT '',
                    test_notes TEXT NOT NULL DEFAULT '',
                    changed_files_json TEXT NOT NULL DEFAULT '[]',
                    sensitive_hits_json TEXT NOT NULL DEFAULT '[]',
                    conflict_status TEXT NOT NULL DEFAULT 'unknown',
                    review_feedback TEXT NOT NULL DEFAULT '',
                    verify_log TEXT NOT NULL DEFAULT '',
                    pre_merge_main_sha TEXT NOT NULL DEFAULT '',
                    merged_sha TEXT NOT NULL DEFAULT '',
                    human_override INTEGER NOT NULL DEFAULT 0,
                    claimed_by_pid INTEGER,
                    created_at INTEGER NOT NULL,
                    updated_at INTEGER NOT NULL
                );
                """
            )
            conn.commit()
        finally:
            conn.close()

        # First open migrates v1 -> v2
        c1 = mq.open_db(str(db_file), create=True)
        try:
            meta1 = mq.get_meta(c1)
            self.assertEqual(meta1["schema_version"], "2")
            cols = {r[1] for r in c1.execute("PRAGMA table_info(merge_requests)").fetchall()}
            self.assertIn("todo_task_id", cols)
            tbl = c1.execute(
                "SELECT name FROM sqlite_master WHERE type='table' AND name='todo_tasks'"
            ).fetchone()
            self.assertIsNotNone(tbl)
            todo_cols = {r[1]: r[2].upper() for r in c1.execute("PRAGMA table_info(todo_tasks)").fetchall()}
            self.assertEqual(todo_cols["created_at"], "INTEGER")
            self.assertEqual(todo_cols["updated_at"], "INTEGER")
            self.assertEqual(todo_cols["completed_at"], "INTEGER")
        finally:
            c1.close()

        # Second open (create=False) is idempotent
        c2 = mq.open_db(str(db_file), create=False)
        try:
            meta2 = mq.get_meta(c2)
            self.assertEqual(meta2["schema_version"], "2")
            self.assertEqual(meta2["stale_lock_ttl_sec"], 1800)
            self.assertEqual(meta2["todo_cooldown_sec"], 20)
            self.assertEqual(meta2["todo_file"], "TODO.md")
            self.assertFalse(meta2["todo_auto_dispatch"])
        finally:
            c2.close()


if __name__ == "__main__":
    unittest.main()
