from __future__ import annotations

import json
import os
import shutil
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
        self.addCleanup(self._tmp.cleanup)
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

    def test_uninitialized_status_does_not_create_db(self) -> None:
        st = run_cli(self.main_wt, "status")
        self.assertFalse(st["initialized"])
        self.assertTrue(st["has_multiple_worktrees"])
        self.assertEqual(len(st["worktrees"]), 3)
        self.assertFalse(Path(st["db_path"]).exists())

    def test_v2_legacy_peer_requires_explicit_join_and_keeps_one_owner(self) -> None:
        state = run_cli(self.main_wt, "init")
        pid = str(os.getpid())
        beat = ("heartbeat", "--pid", pid, "--session-id", "legacy")
        conn = sqlite3.connect(state["db_path"])
        self.addCleanup(conn.close)
        with conn:
            conn.execute("DROP TABLE session_bindings")
            conn.execute("UPDATE peers SET session_id = 'legacy', omp_pid = ? WHERE branch = 'main'", (os.getpid(),))
        self.assertFalse(run_cli(self.main_wt, *beat)["updated"])
        snapshot = run_cli(self.agent_a_wt, "status", "--readonly")
        peer = next(p for p in snapshot["peers"] if p["branch"] == "main")
        self.assertIsNone(peer["session_id"])
        self.assertFalse(peer["online"])
        self.assertIsNone(conn.execute("SELECT 1 FROM sqlite_master WHERE name = 'session_bindings'").fetchone())
        migrated = run_cli(self.main_wt, "status")
        self.assertEqual(migrated["meta"]["schema_version"], "2")
        self.assertIsNone(conn.execute("SELECT 1 FROM session_bindings").fetchone())
        self.assertFalse(run_cli(self.main_wt, *beat)["updated"])
        run_cli(self.main_wt, *beat, "--join")
        self.assertFalse(run_cli(self.agent_a_wt, *beat, "--join", expect_ok=False)["ok"])

        # Both a different session on the current PID and a second live PID must remain observers.
        original = conn.execute("SELECT * FROM peers WHERE branch = 'main'").fetchone()
        for sid, other_pid in (("other", pid), ("legacy", str(os.getppid()))):
            other = ("heartbeat", "--pid", other_pid, "--session-id", sid)
            self.assertFalse(run_cli(self.main_wt, *other, "--state=working")["updated"])
            self.assertFalse(run_cli(self.main_wt, *other, "--state=offline")["updated"])
            self.assertFalse(run_cli(self.main_wt, *other, "--join", expect_ok=False)["ok"])
        self.assertFalse(run_cli(self.main_wt, "heartbeat", "--session-id=legacy", "--state=offline")["updated"])
        self.assertEqual(conn.execute("SELECT * FROM peers WHERE branch = 'main'").fetchone(), original)
        run_cli(self.main_wt, *beat, "--state=offline")
        self.assertFalse(run_cli(self.main_wt, "heartbeat", "--join", "--pid", pid, "--session-id=other", expect_ok=False)["ok"])
        self.assertTrue(run_cli(self.main_wt, *beat)["updated"])
        with conn:
            conn.execute("UPDATE peers SET omp_pid = 99999999 WHERE branch = 'main'")
        self.assertTrue(run_cli(self.main_wt, *beat)["updated"])
        self.assertFalse(run_cli(self.main_wt, "heartbeat", "--pid=99999999", "--session-id=legacy", "--state=offline")["updated"])
        restored = next(p for p in run_cli(self.main_wt, "status")["peers"] if p["branch"] == "main")
        self.assertEqual(restored["omp_pid"], os.getpid())
        self.assertEqual(restored["session_id"], "legacy")

    def test_reserve_resume_requires_exact_offline_binding_and_throttles(self) -> None:
        init = run_cli(self.main_wt, "init")
        sid = "5029233c-50be-49ba-8774-24524923a124"
        reserve = ("reserve-resume", "--branch=main", "--session-id", sid)
        beat = ("heartbeat", "--pid", str(os.getpid()), "--session-id", sid)
        self.assertFalse(run_cli(self.main_wt, *reserve, expect_ok=False)["ok"])
        run_cli(self.main_wt, *beat, "--join")
        self.assertFalse(run_cli(self.agent_b_wt, *reserve, expect_ok=False)["ok"])
        run_cli(self.main_wt, *beat, "--state=offline")
        self.assertFalse(run_cli(self.main_wt, *reserve, "--worktree-path", str(self.agent_b_wt), expect_ok=False)["ok"])
        self.assertFalse(run_cli(self.main_wt, *reserve[:-1], sid[:-1] + "5", expect_ok=False)["ok"])
        run_cli(self.agent_a_wt, "heartbeat", "--pid", str(os.getpid()), "--session-id=invalid", "--join")
        run_cli(self.agent_a_wt, "heartbeat", "--pid", str(os.getpid()), "--session-id=invalid", "--state=offline")
        invalid = run_cli(self.main_wt, "reserve-resume", "--branch=feat/agent-a", "--session-id=invalid", expect_ok=False)
        self.assertFalse(invalid["ok"])
        result = run_cli(self.agent_a_wt, *reserve, "--worktree-path", str(self.main_wt))
        self.assertEqual(Path(result["worktree_path"]), self.main_wt)
        self.assertEqual(result["session_id"], sid)
        self.assertFalse(run_cli(self.main_wt, *reserve, expect_ok=False)["ok"])
        conn = sqlite3.connect(init["db_path"])
        self.addCleanup(conn.close)
        with conn:
            conn.execute("UPDATE queue_events SET created_at = 0 WHERE action = 'start_member:main'")
        self.assertEqual(run_cli(self.main_wt, *reserve)["session_id"], sid)

    def test_status_reads_last_committed_review_during_another_writer(self) -> None:
        state = run_cli(self.main_wt, "init")
        (self.agent_a_wt / "file").write_text("new", encoding="utf-8")
        run_git(self.agent_a_wt, "add", "file")
        run_git(self.agent_a_wt, "commit", "-m", "new")
        run_cli(self.agent_a_wt, "submit", "--summary", "new")
        run_cli(self.main_wt, "claim", "--pid", str(os.getpid()))
        writer = sqlite3.connect(state["db_path"])
        try:
            writer.execute("UPDATE merge_requests SET status='APPROVED'")
            self.assertEqual(run_cli(self.main_wt, "status")["requests"][0]["status"], "REVIEWING")
            peers = run_cli(self.main_wt, "todo", "status")["peers"]
            self.assertIn("feat/agent-a", {p["branch"] for p in peers})
        finally:
            writer.close()

    def test_claim_rechecks_pause_triggered_by_concurrent_writer_during_git_preflight(self) -> None:
        state = run_cli(self.main_wt, "init")
        for wt, text in [(self.main_wt, "main"), (self.agent_a_wt, "feature")]:
            (wt / "app.cpp").write_text(text, encoding="utf-8")
            run_git(wt, "commit", "-am", text)
        run_cli(self.agent_a_wt, "submit", "--summary", "candidate")
        # A real merge driver runs inside merge-tree; no sleeps or timing assumptions.
        driver = f'"{Path(sys.executable).as_posix()}" -B -E "{CLI_PATH.as_posix()}" pause --reason race'
        run_git(self.main_wt, "config", "merge.default", "freeze")
        run_git(self.main_wt, "config", "merge.freeze.driver", driver)
        claim = run_cli(self.main_wt, "claim")
        self.assertFalse(claim["claimed"])
        self.assertEqual(claim["reason"], "paused")
        after = run_cli(self.main_wt, "status")
        self.assertEqual(after["requests"][0]["status"], "QUEUED")
        self.assertEqual(after["meta"]["pause_reason"], "race")
        db = sqlite3.connect(state["db_path"])
        try:
            self.assertIsNone(db.execute("SELECT consumed_at FROM wake_signals WHERE target_role='main'").fetchone()[0])
        finally:
            db.close()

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

        ident = ("--pid", str(os.getpid()), "--session-id", "a")
        run_cli(self.agent_a_wt, "heartbeat", "--join", *ident)
        run_cli(self.main_wt, "heartbeat", "--join", "--pid", str(os.getpid()), "--session-id", "main")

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
        self.assertEqual(sub1["main_omp_pid"], os.getpid())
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

        self.assertEqual(verd1["dev_omp_pid"], os.getpid())
        consume = ("consume-wakes", "--role=dev", "--branch=feat/agent-a")
        for invalid in ((), (*ident[:-1], "not-a"), ("--pid", str(os.getppid()), "--session-id=a")):
            self.assertEqual(run_cli(self.agent_a_wt, *consume, *invalid)["signals"], [])
        wakes = run_cli(self.agent_a_wt, *consume, *ident)
        self.assertEqual(len(wakes["signals"]), 1)
        self.assertIn("缺少空指针保护", wakes["signals"][0]["message"])

        # Developer fixes in Round 2 -> supersedes Round 1 and increments round to 2
        (self.agent_a_wt / "feature.cpp").write_text("int feat() { return 2; }\n", encoding="utf-8")
        run_git(self.agent_a_wt, "add", "feature.cpp")
        run_git(self.agent_a_wt, "commit", "-m", "fix: null guard")
        sha2 = run_git(self.agent_a_wt, "rev-parse", "HEAD")

        # A live PID in a stale heartbeat is not the bound main session.
        conn = sqlite3.connect(st["db_path"])
        try:
            with conn:
                conn.execute("UPDATE peers SET session_id = 'other' WHERE branch = 'main'")
        finally:
            conn.close()
        sub2 = run_cli(self.agent_a_wt, "submit", "--summary", "补充空指针保护")
        self.assertIsNone(sub2["main_omp_pid"])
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
        beat = ("heartbeat", "--pid", str(os.getpid()), "--session-id=a")
        run_cli(self.agent_a_wt, *beat, "--join")
        st_online = run_cli(self.main_wt, "status")
        peer_a = next(p for p in st_online["peers"] if p["branch"] == "feat/agent-a")
        self.assertEqual(peer_a["omp_pid"], os.getpid())
        self.assertTrue(peer_a["online"])

        run_cli(self.agent_a_wt, *beat, "--state", "offline")
        st_offline = run_cli(self.main_wt, "status")
        peer_a_off = next(p for p in st_offline["peers"] if p["branch"] == "feat/agent-a")
        self.assertIsNone(peer_a_off["omp_pid"])
        self.assertFalse(peer_a_off["online"])
        self.assertEqual(peer_a_off["session_id"], "a")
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

        run_cli(self.agent_a_wt, "todo", "status", "--readonly")
        readonly = run_cli(self.agent_a_wt, "status", "--readonly")
        self.assertEqual(readonly["requests"][0]["status"], "REVIEWING")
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

        bad_rework = run_cli(self.main_wt, "rework", "--branch=feat/agent-a", "--feedback=check", expect_ok=False)
        self.assertFalse(bad_rework["ok"])
        self.assertIn("TODO.md", bad_rework["error"])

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

    def test_direct_merge_rechecks_configured_board_before_touching_main(self) -> None:
        run_cli(self.main_wt, "init")
        before = run_git(self.main_wt, "rev-parse", "HEAD")
        (self.agent_a_wt / "board.md").write_text("branch content", encoding="utf-8")
        run_git(self.agent_a_wt, "add", "board.md")
        run_git(self.agent_a_wt, "commit", "-m", "branch board")
        rid = str(run_cli(self.agent_a_wt, "submit")["request"]["id"])
        run_cli(self.main_wt, "approve", "--id", rid, "--direct-merge")
        run_cli(self.main_wt, "config", "--todo-file=board.md")
        local = self.main_wt / "board.md"
        local.write_text("local notes", encoding="utf-8")
        denied = run_cli(self.main_wt, "begin-merge", "--id", rid, expect_ok=False)
        self.assertFalse(denied["ok"])
        self.assertIn("board.md", denied["error"])
        self.assertEqual(local.read_text(encoding="utf-8"), "local notes")
        self.assertEqual(run_git(self.main_wt, "rev-parse", "HEAD"), before)

    def test_human_gate_rejects_stale_head_and_foreign_repository(self) -> None:
        common = run_cli(self.main_wt, "init")["common_dir"]
        protected = self.agent_a_wt / "security.txt"
        protected.write_text("v1", encoding="utf-8")
        run_git(self.agent_a_wt, "add", "security.txt")
        run_git(self.agent_a_wt, "commit", "-m", "first")
        old = run_cli(self.agent_a_wt, "submit")["request"]
        rid = str(old["id"])
        run_cli(self.main_wt, "approve", "--id", rid, "--expected-head", old["head_sha"])
        protected.write_text("v2", encoding="utf-8")
        run_git(self.agent_a_wt, "commit", "-am", "second")
        new = run_cli(self.main_wt, "rework", "--branch=feat/agent-a", "--feedback=review")["request"]
        self.assertEqual(new["id"], old["id"])
        self.assertFalse(new["human_override"])
        self.assertEqual(new["status"], "BLOCKED_HUMAN")
        for action in ("approve", "reject", "requeue"):
            flags = ["--direct-merge"] if action == "approve" else []
            stale = run_cli(self.main_wt, action, "--id", rid, "--expected-head", old["head_sha"], *flags, expect_ok=False)
            self.assertFalse(stale["ok"])
            self.assertIn("提交已变化", stale["error"])
        wrong = run_cli(self.main_wt, "--expected-common-dir", common + "-other", "pause", expect_ok=False)
        self.assertFalse(wrong["ok"])
        snapshot = run_cli(self.main_wt, "status")
        self.assertFalse(snapshot["meta"]["paused"])
        self.assertEqual(snapshot["requests"][0]["status"], "BLOCKED_HUMAN")
        approved = run_cli(self.main_wt, "--expected-common-dir", common, "approve", "--id", rid,
                           "--expected-head", new["head_sha"], "--direct-merge")
        self.assertEqual(approved["request"]["status"], "APPROVED")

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

    def test_unsafe_rollback_blocks_reset_and_pauses_queue(self) -> None:
        st_init = run_cli(self.main_wt, "init", "--verify-cmd", "echo verify")
        db_path = st_init["db_path"]

        # Scenario 1: dirty tracked change in main worktree during VERIFYING
        (self.agent_a_wt / "dirty_rb.cpp").write_text("int d() { return 1; }\n", encoding="utf-8")
        run_git(self.agent_a_wt, "add", "dirty_rb.cpp")
        run_git(self.agent_a_wt, "commit", "-m", "feat: dirty rollback")

        now_ts = int(time.time() * 1000)
        conn = sqlite3.connect(db_path)
        try:
            cur = conn.execute(
                "INSERT INTO todo_tasks(title, body, status, source_column, assigned_branch, assigned_worktree, origin, created_at, updated_at, completed_at) "
                "VALUES('dirty rollback task', '', 'IN_PROGRESS', 'todo', 'feat/agent-a', ?, 'board', ?, ?, 0)",
                (str(self.agent_a_wt), now_ts, now_ts),
            )
            task1_id = int(cur.lastrowid)
            conn.commit()
        finally:
            conn.close()

        sub1 = run_cli(self.agent_a_wt, "submit", "--summary", "dirty rollback test")
        mr1 = sub1["request"]["id"]
        run_cli(self.main_wt, "claim")
        run_cli(self.main_wt, "verdict", "--id", str(mr1), "--verdict", "approved")
        run_cli(self.main_wt, "begin-merge", "--id", str(mr1))
        merged_head_1 = run_git(self.main_wt, "rev-parse", "HEAD")

        # Introduce dirty tracked edit on main worktree during verification
        (self.main_wt / "app.cpp").write_text("int main() { return 99; }\n", encoding="utf-8")

        fv1 = run_cli(self.main_wt, "finish-verify", "--id", str(mr1), "--passed", "0", "--log", "build fail dirty")
        self.assertEqual(fv1["request"]["status"], "BLOCKED_HUMAN")
        self.assertIn("未执行自动 reset", fv1["rollback_note"])
        # Main HEAD must NOT be reset and dirty edit must remain intact
        self.assertEqual(run_git(self.main_wt, "rev-parse", "HEAD"), merged_head_1)
        self.assertIn("return 99;", (self.main_wt / "app.cpp").read_text(encoding="utf-8"))

        st1 = run_cli(self.main_wt, "status")
        self.assertTrue(st1["meta"]["paused"])
        self.assertIn(f"#{mr1}", st1["meta"]["pause_reason"])
        conn = sqlite3.connect(db_path)
        try:
            t1_status = conn.execute("SELECT status FROM todo_tasks WHERE id = ?", (task1_id,)).fetchone()[0]
            self.assertEqual(t1_status, "BLOCKED")
        finally:
            conn.close()

        # Clean main worktree & resume queue for Scenario 2
        run_git(self.main_wt, "checkout", "--", "app.cpp")
        run_cli(self.main_wt, "resume")

        # Scenario 2: extra commit on main worktree during VERIFYING
        (self.agent_b_wt / "extra_commit_rb.cpp").write_text("int e() { return 2; }\n", encoding="utf-8")
        run_git(self.agent_b_wt, "add", "extra_commit_rb.cpp")
        run_git(self.agent_b_wt, "commit", "-m", "feat: extra commit rollback")

        conn = sqlite3.connect(db_path)
        try:
            cur = conn.execute(
                "INSERT INTO todo_tasks(title, body, status, source_column, assigned_branch, assigned_worktree, origin, created_at, updated_at, completed_at) "
                "VALUES('extra commit task', '', 'IN_PROGRESS', 'todo', 'feat/agent-b', ?, 'board', ?, ?, 0)",
                (str(self.agent_b_wt), now_ts, now_ts),
            )
            task2_id = int(cur.lastrowid)
            conn.commit()
        finally:
            conn.close()

        sub2 = run_cli(self.agent_b_wt, "submit", "--summary", "extra commit test")
        mr2 = sub2["request"]["id"]
        run_cli(self.main_wt, "claim")
        run_cli(self.main_wt, "verdict", "--id", str(mr2), "--verdict", "approved")
        run_cli(self.main_wt, "begin-merge", "--id", str(mr2))

        # Add an extra commit on main during verification
        (self.main_wt / "manual_hotfix.cpp").write_text("int hotfix() { return 1; }\n", encoding="utf-8")
        run_git(self.main_wt, "add", "manual_hotfix.cpp")
        run_git(self.main_wt, "commit", "-m", "manual hotfix during verify")
        extra_head_2 = run_git(self.main_wt, "rev-parse", "HEAD")

        wrong_head = run_cli(self.main_wt, "finish-verify", "--id", str(mr2), "--passed", "1", expect_ok=False)
        self.assertFalse(wrong_head["ok"])
        self.assertIn("HEAD", wrong_head["error"])
        fv2 = run_cli(self.main_wt, "finish-verify", "--id", str(mr2), "--passed", "0", "--log", "build fail extra commit")
        self.assertEqual(fv2["request"]["status"], "BLOCKED_HUMAN")
        self.assertIn("未执行自动 reset", fv2["rollback_note"])
        self.assertEqual(run_git(self.main_wt, "rev-parse", "HEAD"), extra_head_2)

        st2 = run_cli(self.main_wt, "status")
        self.assertTrue(st2["meta"]["paused"])
        self.assertIn(f"#{mr2}", st2["meta"]["pause_reason"])
        conn = sqlite3.connect(db_path)
        try:
            t2_status = conn.execute("SELECT status FROM todo_tasks WHERE id = ?", (task2_id,)).fetchone()[0]
            self.assertEqual(t2_status, "BLOCKED")
        finally:
            conn.close()

    def test_merge_strategies_ff_only_no_ff_conflict_abort_and_no_verify(self) -> None:
        run_cli(self.main_wt, "init", "--verify-cmd", "", "--merge-strategy", "ff-only")

        # Advance main so feat/agent-a cannot fast-forward
        (self.main_wt / "main_only.cpp").write_text("int m() { return 1; }\n", encoding="utf-8")
        run_git(self.main_wt, "add", "main_only.cpp")
        run_git(self.main_wt, "commit", "-m", "main diverge")
        main_sha_before = run_git(self.main_wt, "rev-parse", "HEAD")

        (self.agent_a_wt / "a_feat.cpp").write_text("int a() { return 1; }\n", encoding="utf-8")
        run_git(self.agent_a_wt, "add", "a_feat.cpp")
        run_git(self.agent_a_wt, "commit", "-m", "feat: a")
        mr1 = run_cli(self.agent_a_wt, "submit", "--summary", "non-ff")["request"]["id"]
        run_cli(self.main_wt, "claim")
        run_cli(self.main_wt, "verdict", "--id", str(mr1), "--verdict", "approved")

        # 1) ff-only non-fast-forward fails cleanly without damaging main worktree
        bm1 = run_cli(self.main_wt, "begin-merge", "--id", str(mr1), expect_ok=False)
        self.assertFalse(bm1["ok"])
        self.assertEqual(bm1["request"]["status"], "CHANGES_REQUESTED")
        self.assertEqual(run_git(self.main_wt, "rev-parse", "HEAD"), main_sha_before)
        self.assertEqual(run_git(self.main_wt, "status", "--porcelain"), "")

        # 2) Switch to no-ff + --finalize-if-no-verify -> two-parent merge commit straight to MERGED
        run_cli(self.main_wt, "config", "--merge-strategy", "no-ff")
        run_cli(self.main_wt, "requeue", "--id", str(mr1))
        run_cli(self.main_wt, "claim")
        run_cli(self.main_wt, "verdict", "--id", str(mr1), "--verdict", "approved")
        bm2 = run_cli(self.main_wt, "begin-merge", "--id", str(mr1), "--finalize-if-no-verify")
        self.assertTrue(bm2["ok"])
        self.assertEqual(bm2["request"]["status"], "MERGED")
        parents_line = run_git(self.main_wt, "rev-list", "--parents", "-n", "1", "HEAD")
        self.assertEqual(len(parents_line.split()), 3)  # commit + 2 parents

        # 3) Local merge conflict during begin-merge triggers git merge --abort and leaves main clean
        (self.agent_b_wt / "app.cpp").write_text("int main() { return 42; }\n", encoding="utf-8")
        run_git(self.agent_b_wt, "add", "app.cpp")
        run_git(self.agent_b_wt, "commit", "-m", "feat: agent b edit app.cpp")
        mr2 = run_cli(self.agent_b_wt, "submit", "--summary", "edit app.cpp")["request"]["id"]
        run_cli(self.main_wt, "claim")
        run_cli(self.main_wt, "verdict", "--id", str(mr2), "--verdict", "approved")

        # Create conflicting commit on main AFTER claim/verdict so conflict happens during begin-merge
        (self.main_wt / "app.cpp").write_text("int main() { return 777; }\n", encoding="utf-8")
        run_git(self.main_wt, "add", "app.cpp")
        run_git(self.main_wt, "commit", "-m", "main conflicting edit")
        main_sha_conflict = run_git(self.main_wt, "rev-parse", "HEAD")

        bm3 = run_cli(self.main_wt, "begin-merge", "--id", str(mr2), expect_ok=False)
        self.assertFalse(bm3["ok"])
        self.assertEqual(bm3["request"]["status"], "CHANGES_REQUESTED")
        self.assertEqual(run_git(self.main_wt, "rev-parse", "HEAD"), main_sha_conflict)
        self.assertEqual(run_git(self.main_wt, "status", "--porcelain"), "")
        self.assertFalse((self.main_wt / ".git" / "MERGE_HEAD").exists())

    def test_reconcile_merging_and_verifying_stale_locks_sync_todo_blocked(self) -> None:
        import merge_queue_cli as mq

        st_init = run_cli(self.main_wt, "init")
        db_path = st_init["db_path"]

        dead_pid = 99999999
        self.assertFalse(mq.is_pid_alive(dead_pid))

        now_ts = int(time.time() * 1000)
        expired_ts = now_ts - 1810 * 1000
        sha_main = run_git(self.main_wt, "rev-parse", "HEAD")

        cases = [
            ("MERGING", dead_pid, now_ts, "feat/m-dead"),
            ("MERGING", None, expired_ts, "feat/m-ttl"),
            ("VERIFYING", dead_pid, now_ts, "feat/v-dead"),
            ("VERIFYING", None, expired_ts, "feat/v-ttl"),
        ]

        mr_ids: list[int] = []
        task_ids: list[int] = []
        conn = sqlite3.connect(db_path)
        try:
            for st_name, pid_val, upd_ts, br in cases:
                cur_t = conn.execute(
                    "INSERT INTO todo_tasks(title, body, status, source_column, assigned_branch, assigned_worktree, origin, board_dirty, created_at, updated_at, completed_at) "
                    "VALUES(?, '', 'IN_REVIEW', 'todo', ?, ?, 'board', 0, ?, ?, 0)",
                    (f"task {br}", br, str(self.agent_a_wt), now_ts, now_ts),
                )
                tid = int(cur_t.lastrowid)
                cur_m = conn.execute(
                    "INSERT INTO merge_requests(source_branch, source_worktree, target_branch, head_sha, base_sha, status, round, max_rounds, todo_task_id, claimed_by_pid, created_at, updated_at) "
                    "VALUES(?, ?, 'main', ?, ?, ?, 1, 3, ?, ?, ?, ?)",
                    (br, str(self.agent_a_wt), sha_main, sha_main, st_name, tid, pid_val, upd_ts, upd_ts),
                )
                mid = int(cur_m.lastrowid)
                conn.execute("UPDATE todo_tasks SET merge_request_id = ? WHERE id = ?", (mid, tid))
                mr_ids.append(mid)
                task_ids.append(tid)
            conn.commit()
        finally:
            conn.close()

        # Trigger reconcile_stale_locks via status
        st = run_cli(self.main_wt, "status")
        by_id = {r["id"]: r for r in st["requests"]}
        for mid in mr_ids:
            self.assertEqual(by_id[mid]["status"], "BLOCKED_HUMAN")
            self.assertIsNone(by_id[mid]["claimed_by_pid"])

        conn = sqlite3.connect(db_path)
        try:
            for tid in task_ids:
                row = conn.execute("SELECT status, board_dirty FROM todo_tasks WHERE id = ?", (tid,)).fetchone()
                self.assertEqual(row, ("BLOCKED", 1))
        finally:
            conn.close()

    def test_alignment_guards_rework_detached_claim_wakes_offline_pid_config_and_non_git_status(self) -> None:
        st_init = run_cli(self.main_wt, "init")
        db_path = st_init["db_path"]

        # 1) Non-git directory status returns ok=False, is_git=False
        non_git_dir = Path(self._tmp.name) / "plain_folder"
        non_git_dir.mkdir()
        ng = run_cli(non_git_dir, "status", expect_ok=False)
        self.assertFalse(ng["ok"])
        self.assertFalse(ng["is_git"])
        self.assertFalse(ng["initialized"])

        # 2) cmd_rework rejects "(detached)" branch
        det_wt = Path(self._tmp.name) / "app_core-detached"
        run_git(self.main_wt, "worktree", "add", "--detach", str(det_wt), "main")
        bad_rw = run_cli(self.main_wt, "rework", "--branch", "(detached)", "--feedback", "fix it", expect_ok=False)
        self.assertFalse(bad_rw["ok"])
        self.assertIn("游离", bad_rw["error"])

        # 3) cmd_claim clears unconsumed main wake_signals on successful claim
        (self.agent_a_wt / "wake_test.cpp").write_text("int w() { return 1; }\n", encoding="utf-8")
        run_git(self.agent_a_wt, "add", "wake_test.cpp")
        run_git(self.agent_a_wt, "commit", "-m", "feat: wake test")
        run_cli(self.agent_a_wt, "submit", "--summary", "wake check")

        conn = sqlite3.connect(db_path)
        try:
            before_wakes = conn.execute(
                "SELECT COUNT(*) FROM wake_signals WHERE target_role = 'main' AND consumed_at IS NULL"
            ).fetchone()[0]
            self.assertGreaterEqual(before_wakes, 1)
        finally:
            conn.close()

        cl = run_cli(self.main_wt, "claim")
        self.assertTrue(cl["claimed"])
        conn = sqlite3.connect(db_path)
        try:
            after_wakes = conn.execute(
                "SELECT COUNT(*) FROM wake_signals WHERE target_role = 'main' AND consumed_at IS NULL"
            ).fetchone()[0]
            self.assertEqual(after_wakes, 0)
        finally:
            conn.close()

        # 4) cmd_heartbeat --state offline with mismatched --pid does NOT clear active omp_pid
        my_pid = os.getpid()
        other_pid = my_pid + 12345
        run_cli(self.agent_a_wt, "heartbeat", "--join", "--session-id=a", "--pid", str(my_pid))
        run_cli(self.agent_a_wt, "heartbeat", "--session-id=a", "--pid", str(other_pid), "--state", "offline")
        st_still_on = run_cli(self.main_wt, "status")
        peer_a = next(p for p in st_still_on["peers"] if p["branch"] == "feat/agent-a")
        self.assertEqual(peer_a["omp_pid"], my_pid)
        self.assertTrue(peer_a["online"])
        self.assertEqual(peer_a["agent_state"], "idle")

        # Matching --pid clears omp_pid
        run_cli(self.agent_a_wt, "heartbeat", "--session-id=a", "--pid", str(my_pid), "--state", "offline")
        st_off = run_cli(self.main_wt, "status")
        peer_a2 = next(p for p in st_off["peers"] if p["branch"] == "feat/agent-a")
        self.assertIsNone(peer_a2["omp_pid"])
        self.assertEqual(peer_a2["agent_state"], "offline")

        # 5) cmd_config supports --todo-auto, --todo-cooldown, --todo-file, --stale-lock-ttl, and refreshes peers.role
        run_cli(self.main_wt, "heartbeat", "--join", "--session-id=main", "--pid", str(my_pid))
        run_cli(self.agent_b_wt, "heartbeat", "--join", "--session-id=b", "--pid", str(my_pid))

        # Reject empty or path-traversal --todo-file
        for bad_tf in ("", "   ", "../evil.md", "sub/../../evil.md", "/abs.md"):
            bad_cfg = run_cli(self.main_wt, "config", f"--todo-file={bad_tf}", expect_ok=False)
            self.assertFalse(bad_cfg["ok"])

        # Changing target_branch is a weakening/high-impact change requiring explicit confirmation
        cfg_needs_confirm = run_cli(
            self.main_wt,
            "config",
            "--todo-auto",
            "on",
            "--todo-cooldown",
            "45",
            "--todo-file",
            "docs/BOARD.md",
            "--stale-lock-ttl",
            "600",
            "--target-branch",
            "feat/agent-b",
            expect_ok=False,
        )
        self.assertFalse(cfg_needs_confirm["ok"])
        self.assertEqual(cfg_needs_confirm.get("code"), "weakening_confirmation_required")

        cfg_ok = run_cli(
            self.main_wt,
            "config",
            "--todo-auto",
            "on",
            "--todo-cooldown",
            "45",
            "--todo-file",
            "docs/BOARD.md",
            "--stale-lock-ttl",
            "600",
            "--target-branch",
            "feat/agent-b",
            "--confirm-weakening",
        )
        meta = cfg_ok["meta"]
        self.assertTrue(meta["todo_auto_dispatch"])
        self.assertEqual(meta["todo_cooldown_sec"], 45)
        self.assertEqual(meta["todo_file"], "docs/BOARD.md")
        self.assertEqual(meta["stale_lock_ttl_sec"], 600)
        self.assertEqual(meta["target_branch"], "feat/agent-b")

        conn = sqlite3.connect(db_path)
        try:
            roles = {
                r[0]: r[1]
                for r in conn.execute("SELECT branch, role FROM peers WHERE branch IN ('main', 'feat/agent-b')").fetchall()
            }
            self.assertEqual(roles["main"], "dev")
            self.assertEqual(roles["feat/agent-b"], "main")
        finally:
            conn.close()

    def test_diff_subcommand_range_dirty_tree_orphan_unicode_sensitive_and_truncation(self) -> None:
        # Prepare commits on feat/agent-a: regular file, Chinese path, sensitive file, binary file
        (self.agent_a_wt / "src").mkdir(parents=True, exist_ok=True)
        (self.agent_a_wt / "src" / "normal.ts").write_text("export const a = 1;\nexport const b = 2;\n", encoding="utf-8")
        (self.agent_a_wt / "目录").mkdir(parents=True, exist_ok=True)
        (self.agent_a_wt / "目录" / "中文模块.cpp").write_text(
            "// 第一行中文注释用于测试截断边界\n"
            "int 计算核心数值() {\n"
            "    // 第二行中文说明：确保按 UTF-8 字节安全截断不出现乱码\n"
            "    return 1024;\n"
            "}\n",
            encoding="utf-8",
        )
        (self.agent_a_wt / "core").mkdir(parents=True, exist_ok=True)
        (self.agent_a_wt / "core" / "auth_guard.cpp").write_text("bool verify_auth() { return true; }\n", encoding="utf-8")
        (self.agent_a_wt / "assets").mkdir(parents=True, exist_ok=True)
        (self.agent_a_wt / "assets" / "blob.bin").write_bytes(b"\x00\x01\x02\x03\xff\xfe\xfd\x00PNG")
        run_git(self.agent_a_wt, "add", "-A")
        run_git(self.agent_a_wt, "commit", "-m", "feat: add multi-type files")

        (self.agent_a_wt / "src" / "normal.ts").write_text(
            "export const a = 1;\nexport const b = 2;\nexport const c = 3;\n",
            encoding="utf-8",
        )
        run_git(self.agent_a_wt, "add", "src/normal.ts")
        run_git(self.agent_a_wt, "commit", "-m", "feat: update normal.ts")
        agent_head = run_git(self.agent_a_wt, "rev-parse", "HEAD")

        # Advance main independently to verify three-dot (<base>...<head>) excludes main-only changes
        (self.main_wt / "main_only.txt").write_text("only on main\n", encoding="utf-8")
        run_git(self.main_wt, "add", "main_only.txt")
        run_git(self.main_wt, "commit", "-m", "chore: advance main")
        main_head = run_git(self.main_wt, "rev-parse", "HEAD")

        # Make working trees dirty (staged + unstaged + untracked) — diff must ignore all of them!
        (self.main_wt / "app.cpp").write_text("int main() { return 999; }\n", encoding="utf-8")
        (self.main_wt / "dirty_staged.txt").write_text("staged dirty\n", encoding="utf-8")
        run_git(self.main_wt, "add", "dirty_staged.txt")
        (self.main_wt / "dirty_untracked.txt").write_text("untracked dirty\n", encoding="utf-8")
        (self.agent_a_wt / "agent_dirty.txt").write_text("dirty on dev\n", encoding="utf-8")

        # 1) Uninitialized queue uses DEFAULT_BLOCKED_GLOBS, ignores dirty working tree, returns locked JSON schema
        d1 = run_cli(self.main_wt, "diff", f"--base={main_head}", f"--head={agent_head}")
        self.assertTrue(d1["ok"])
        self.assertEqual(d1["base_sha"], main_head)
        self.assertEqual(d1["head_sha"], agent_head)
        self.assertEqual(d1["short_range"], f"{main_head[:7]}...{agent_head[:7]}")
        self.assertEqual(d1["total_files"], 4)
        self.assertEqual(len(d1["commits"]), 2)
        self.assertEqual(d1["commits"][0]["subject"], "feat: update normal.ts")
        self.assertEqual(d1["commits"][0]["short_sha"], agent_head[:7])

        paths_returned = [f["path"] for f in d1["files"]]
        self.assertEqual(paths_returned, sorted(paths_returned))
        self.assertEqual(
            paths_returned,
            sorted(["assets/blob.bin", "core/auth_guard.cpp", "src/normal.ts", "目录/中文模块.cpp"]),
        )
        for dirty_name in ("app.cpp", "dirty_staged.txt", "dirty_untracked.txt", "agent_dirty.txt", "main_only.txt"):
            self.assertNotIn(dirty_name, paths_returned)

        by_path = {f["path"]: f for f in d1["files"]}
        self.assertTrue(by_path["core/auth_guard.cpp"]["sensitive"])
        self.assertFalse(by_path["src/normal.ts"]["sensitive"])
        self.assertTrue(by_path["assets/blob.bin"]["binary"])
        self.assertEqual(by_path["assets/blob.bin"]["added"], 0)
        self.assertEqual(by_path["assets/blob.bin"]["deleted"], 0)
        self.assertEqual(by_path["src/normal.ts"]["status"], "A")
        self.assertEqual(by_path["src/normal.ts"]["added"], 3)
        self.assertEqual(by_path["src/normal.ts"]["deleted"], 0)
        self.assertEqual(d1["selected_file"], paths_returned[0])
        self.assertFalse(d1["truncated"])

        # 2) Explicit Chinese --file selection + UTF-8 safe truncation via --max-bytes
        d_cn = run_cli(
            self.main_wt,
            "diff",
            f"--base={main_head}",
            f"--head={agent_head}",
            "--file=目录/中文模块.cpp",
            "--context=1",
        )
        self.assertEqual(d_cn["selected_file"], "目录/中文模块.cpp")
        self.assertFalse(d_cn["truncated"])
        self.assertIn("计算核心数值", d_cn["patch"])
        self.assertIn("diff --git", d_cn["patch"])

        d_trunc = run_cli(
            self.main_wt,
            "diff",
            f"--base={main_head}",
            f"--head={agent_head}",
            "--file=目录/中文模块.cpp",
            "--max-bytes=115",
        )
        self.assertTrue(d_trunc["truncated"])
        self.assertLessEqual(len(d_trunc["patch"].encode("utf-8")), 115)
        self.assertNotIn("\ufffd", d_trunc["patch"])
        self.assertTrue(d_trunc["patch"].startswith("diff --git"))

        # 3) Initialized queue honors custom meta.blocked_globs
        run_cli(self.main_wt, "init", "--blocked-globs=*normal*")
        d_cfg = run_cli(self.main_wt, "diff", f"--base={main_head}", f"--head={agent_head}")
        by_path_cfg = {f["path"]: f for f in d_cfg["files"]}
        self.assertTrue(by_path_cfg["src/normal.ts"]["sensitive"])
        self.assertFalse(by_path_cfg["core/auth_guard.cpp"]["sensitive"])

        # 4) Orphan branch (--base="") uses EMPTY_TREE_OID; disjoint base+head falls back to two-dot
        orphan_wt = Path(self._tmp.name) / "app_core-orphan"
        run_git(self.main_wt, "worktree", "add", "--orphan", "-b", "orphan/demo", str(orphan_wt))
        (orphan_wt / "orphan_file.txt").write_text("hello orphan\nline2\n", encoding="utf-8")
        run_git(orphan_wt, "add", "orphan_file.txt")
        run_git(orphan_wt, "commit", "-m", "init orphan root")
        orphan_head = run_git(orphan_wt, "rev-parse", "HEAD")

        d_orphan = run_cli(self.main_wt, "diff", "--base=", f"--head={orphan_head}")
        self.assertTrue(d_orphan["ok"])
        self.assertEqual(d_orphan["base_sha"], "")
        self.assertEqual(d_orphan["head_sha"], orphan_head)
        self.assertEqual(d_orphan["short_range"], orphan_head[:7])
        self.assertEqual(d_orphan["total_files"], 1)
        self.assertEqual(d_orphan["selected_file"], "orphan_file.txt")
        self.assertIn("+hello orphan", d_orphan["patch"])
        self.assertEqual(len(d_orphan["commits"]), 1)
        self.assertEqual(d_orphan["commits"][0]["subject"], "init orphan root")

        # Disjoint histories (main_head vs orphan_head): three-dot fails -> fallback to two-dot
        d_disjoint = run_cli(self.main_wt, "diff", f"--base={main_head}", f"--head={orphan_head}")
        self.assertTrue(d_disjoint["ok"])
        self.assertEqual(d_disjoint["short_range"], f"{main_head[:7]}..{orphan_head[:7]}")
        self.assertGreaterEqual(d_disjoint["total_files"], 1)

        # Clean up dirty files on main so tearDown stays tidy
        run_git(self.main_wt, "reset", "--hard", "HEAD")

    def test_config_thresholds_legacy_upgrade_concurrency_permissions_and_isolation(self) -> None:
        # 1) Legacy DB without judge_*_pct, sensitive_rules, review_detail_json upgrades losslessly
        st = run_cli(self.main_wt, "init", "--verify-cmd", "echo ok")
        db_path = Path(st["db_path"])
        run_cli(self.main_wt, "heartbeat", "--join", "--pid", str(os.getpid()), "--session-id", "main-s")
        (self.agent_a_wt / "legacy.txt").write_text("legacy\n", encoding="utf-8")
        run_git(self.agent_a_wt, "add", "legacy.txt")
        run_git(self.agent_a_wt, "commit", "-m", "legacy commit")
        legacy_sub = run_cli(self.agent_a_wt, "submit", "--summary", "legacy mr")
        req_id = legacy_sub["request"]["id"]

        # Simulate pre-upgrade DB: remove new meta keys & set custom blocked_globs string array
        conn = sqlite3.connect(db_path)
        try:
            with conn:
                conn.execute(
                    "DELETE FROM queue_meta WHERE key IN ('judge_review_pct','judge_tests_pct','judge_sensitive_pct','config_version','sensitive_rules','judge_policy')"
                )
                conn.execute(
                    "INSERT OR REPLACE INTO queue_meta(key, value) VALUES ('blocked_globs', ?)",
                    (json.dumps(["*security*", "custom/pay/**"]),),
                )
        finally:
            conn.close()

        upgraded = run_cli(self.main_wt, "status")
        meta = upgraded["meta"]
        self.assertEqual(meta["judge_policy"], "strict")
        self.assertEqual(meta["effective_judge_thresholds"], {"review_pct": 95, "tests_pct": 95, "sensitive_pct": 95})
        self.assertEqual(meta["judge_review_pct"], 85)
        self.assertEqual(meta["judge_tests_pct"], 80)
        self.assertEqual(meta["judge_sensitive_pct"], 85)
        self.assertEqual(meta["config_version"], 1)
        # Legacy MR and peer preserved, review_detail is None (never fabricated)
        mr_row = next(r for r in upgraded["requests"] if r["id"] == req_id)
        self.assertIsNone(mr_row["review_detail"])
        self.assertTrue(any(p["session_id"] == "main-s" for p in upgraded["peers"]))
        # Legacy blocked_globs mapped to structured sensitive_rules (default vs custom)
        rules_by_pat = {r["pattern"]: r for r in meta["sensitive_rules"]}
        self.assertEqual(rules_by_pat["*security*"]["source"], "default")
        self.assertEqual(rules_by_pat["custom/pay/**"]["source"], "custom")
        self.assertEqual(rules_by_pat["custom/pay/**"]["name"], "")
        self.assertEqual(rules_by_pat["custom/pay/**"]["description"], "")

        # 2) Strict mode rejects custom threshold changes without switching to tiered
        strict_err = run_cli(self.main_wt, "config", "--judge-review-pct=90", expect_ok=False)
        self.assertFalse(strict_err["ok"])
        self.assertIn("strict", strict_err["error"])

        # 3) Switching strict -> tiered requires weakening confirm; tiered defaults to 85/80/85
        no_conf = run_cli(self.main_wt, "config", "--judge-policy=tiered", expect_ok=False)
        self.assertFalse(no_conf["ok"])
        self.assertEqual(no_conf.get("code"), "weakening_confirmation_required")

        tiered_res = run_cli(
            self.main_wt,
            "config",
            "--judge-policy=tiered",
            "--confirm-weakening",
            "--expected-config-version=1",
            "--actor-type=operator_ui",
            "--reason=enable tiered",
        )
        self.assertEqual(tiered_res["meta"]["judge_policy"], "tiered")
        self.assertEqual(
            tiered_res["meta"]["effective_judge_thresholds"],
            {"review_pct": 85, "tests_pct": 80, "sensitive_pct": 85},
        )
        self.assertEqual(tiered_res["config_version"], 2)

        # 4) Raising thresholds does not require weakening; lowering does; invalid values rejected cleanly
        raised = run_cli(
            self.main_wt,
            "config",
            "--judge-review-pct=90",
            "--judge-tests-pct=88",
            "--judge-sensitive-pct=92",
            "--expected-config-version=2",
        )
        self.assertEqual(raised["config_version"], 3)
        self.assertEqual(
            raised["meta"]["effective_judge_thresholds"],
            {"review_pct": 90, "tests_pct": 88, "sensitive_pct": 92},
        )

        for bad_val in ("0", "-5", "101", "85.5", "NaN", "", "abc"):
            bad = run_cli(self.main_wt, "config", f"--judge-review-pct={bad_val}", expect_ok=False)
            self.assertFalse(bad["ok"], f"should reject bad threshold {bad_val!r}")
        # Original config remains unpolluted
        after_bad = run_cli(self.main_wt, "config-get")
        self.assertEqual(after_bad["meta"]["judge_review_pct"], 90)
        self.assertEqual(after_bad["config_version"], 3)

        # 5) tiered -> strict -> tiered preserves custom thresholds (90/88/92) while strict enforces 95/95/95
        to_strict = run_cli(self.main_wt, "config", "--judge-policy=strict", "--expected-config-version=3")
        self.assertEqual(
            to_strict["meta"]["effective_judge_thresholds"],
            {"review_pct": 95, "tests_pct": 95, "sensitive_pct": 95},
        )
        self.assertEqual(to_strict["meta"]["judge_review_pct"], 90)
        back_tiered = run_cli(
            self.main_wt,
            "config",
            "--judge-policy=tiered",
            "--expected-config-version=4",
            "--confirm-weakening",
        )
        self.assertEqual(
            back_tiered["meta"]["effective_judge_thresholds"],
            {"review_pct": 90, "tests_pct": 88, "sensitive_pct": 92},
        )
        self.assertEqual(back_tiered["config_version"], 5)

        # 6) Stale expected_config_version rejected with config_version_conflict
        stale = run_cli(self.main_wt, "config", "--max-rounds=4", "--expected-config-version=3", expect_ok=False)
        self.assertFalse(stale["ok"])
        self.assertEqual(stale.get("code"), "config_version_conflict")

        # 7) Dev branch can read config-get & match-sensitive, but CANNOT modify config
        dev_get = run_cli(self.agent_a_wt, "config-get")
        self.assertTrue(dev_get["ok"])
        self.assertFalse(dev_get["can_write"])
        self.assertEqual(dev_get["meta"]["judge_review_pct"], 90)  # shared across worktrees
        dev_write = run_cli(self.agent_a_wt, "config", "--max-rounds=4", expect_ok=False)
        self.assertFalse(dev_write["ok"])

        # 8) Structured audit events recorded in queue_events without credentials
        st_after = run_cli(self.main_wt, "status")
        self.assertGreaterEqual(len(st_after["config_events"]), 3)
        latest_ev = st_after["config_events"][0]
        self.assertEqual(latest_ev["action"], "config:update")
        detail_obj = json.loads(latest_ev["detail"])
        self.assertIn("actor_type", detail_obj)
        self.assertIn("changes", detail_obj)
        self.assertIn("config_version", detail_obj)
        self.assertIn("user_authorized", detail_obj)

        # 9) Separate repository is strictly isolated
        other_repo = Path(self._tmp.name) / "isolated_other_repo"
        other_repo.mkdir()
        run_git(other_repo, "init", "-b", "main")
        run_git(other_repo, "config", "user.name", "Test Engineer")
        run_git(other_repo, "config", "user.email", "engineer@example.com")
        (other_repo / "readme.txt").write_text("other\n", encoding="utf-8")
        run_git(other_repo, "add", "readme.txt")
        run_git(other_repo, "commit", "-m", "init other")
        run_cli(other_repo, "init")
        other_cfg = run_cli(other_repo, "config-get")
        self.assertEqual(other_cfg["meta"]["judge_policy"], "strict")
        self.assertEqual(other_cfg["meta"]["judge_review_pct"], 85)
        self.assertEqual(other_cfg["config_version"], 1)

    def test_sensitive_rules_conflicts_rename_matching_claim_guidance_and_pre_merge_recheck(self) -> None:
        st = run_cli(self.main_wt, "init", "--verify-cmd", "echo ok")
        policy_path = Path(st["db_path"]).parent / "policy.json"

        # 1) Add structured sensitive rules with name & description; verify 1:1 sync with blocked_globs & policy.json
        rules_add = [
            {
                "pattern": "core/payment/**",
                "name": "Payment Kernel",
                "description": "Verify idempotency and rollback on payment failure",
                "source": "custom",
            },
            {
                "pattern": "*billing*",
                "name": "Billing Guard",
                "description": "Verify ledger totals",
                "source": "custom",
            },
        ]
        add_res = run_cli(
            self.main_wt,
            "config",
            f"--sensitive-rules-add={json.dumps(rules_add)}",
        )
        self.assertIn("core/payment/**", add_res["meta"]["blocked_globs"])
        self.assertEqual(
            [r["pattern"] for r in add_res["meta"]["sensitive_rules"]],
            add_res["meta"]["blocked_globs"],
        )
        pol = json.loads(policy_path.read_text(encoding="utf-8"))
        self.assertEqual([r["pattern"] for r in pol["sensitive_rules"]], pol["blocked_globs"])

        # 2) Legacy blocked_globs_add preserves existing name/description; duplicate ignored; broad pattern warns
        bga_res = run_cli(self.main_wt, "config", "--blocked-globs-add=core/payment/**,src/extra/*,*")
        by_pat = {r["pattern"]: r for r in bga_res["meta"]["sensitive_rules"]}
        self.assertEqual(by_pat["core/payment/**"]["name"], "Payment Kernel")
        self.assertEqual(by_pat["core/payment/**"]["description"], "Verify idempotency and rollback on payment failure")
        self.assertTrue(any("覆盖范围过大" in w for w in bga_res["warnings"]))

        # Remove overly broad '*' requires weakening confirm
        rm_fail = run_cli(self.main_wt, "config", "--blocked-globs-remove=*", expect_ok=False)
        self.assertEqual(rm_fail.get("code"), "weakening_confirmation_required")
        rm_ok = run_cli(self.main_wt, "config", "--blocked-globs-remove=*", "--confirm-weakening")
        self.assertNotIn("*", rm_ok["meta"]["blocked_globs"])

        # 3) Conflict on same pattern with different non-empty description does NOT silently overwrite
        conflict_rule = [
            {
                "pattern": "core/payment/**",
                "name": "Payment Override",
                "description": "New description",
                "source": "imported",
            }
        ]
        keep_res = run_cli(self.main_wt, "config", f"--sensitive-rules-add={json.dumps(conflict_rule)}")
        self.assertEqual(len(keep_res["conflicts"]), 1)
        kept = next(r for r in keep_res["meta"]["sensitive_rules"] if r["pattern"] == "core/payment/**")
        self.assertEqual(kept["name"], "Payment Kernel")
        self.assertEqual(kept["description"], "Verify idempotency and rollback on payment failure")

        # Explicit conflict_resolution=incoming triggers weakening confirmation before overwriting description
        inc_dry = run_cli(
            self.main_wt,
            "config",
            f"--sensitive-rules-add={json.dumps(conflict_rule)}",
            "--conflict-resolution=incoming",
            "--dry-run",
        )
        self.assertTrue(inc_dry["weakening"])
        inc_ok = run_cli(
            self.main_wt,
            "config",
            f"--sensitive-rules-add={json.dumps(conflict_rule)}",
            "--conflict-resolution=incoming",
            "--confirm-weakening",
        )
        updated_rule = next(r for r in inc_ok["meta"]["sensitive_rules"] if r["pattern"] == "core/payment/**")
        self.assertEqual(updated_rule["name"], "Payment Override")

        # 4) match-sensitive handles backslash, forward slash, leading ./, case-insensitivity, multi-rule hits
        ms = run_cli(
            self.main_wt,
            "match-sensitive",
            f"--paths-json={json.dumps([r'./CORE\Payment\Billing_Auth.ts', 'docs/readme.md'])}",
        )
        self.assertEqual(ms["hit_count"], 1)
        m0 = ms["matches"][0]
        self.assertEqual(m0["file"], "CORE/Payment/Billing_Auth.ts")
        self.assertIn("core/payment/**", m0["rules"])
        self.assertIn("*billing*", m0["rules"])
        self.assertIn("*auth*", m0["rules"])
        self.assertEqual(len(m0["rule_details"]), len(m0["rules"]))

        # 5) File rename: moving a sensitive file to a neutral name STILL triggers sensitive hit on old path!
        (self.main_wt / "core" / "payment").mkdir(parents=True, exist_ok=True)
        (self.main_wt / "core" / "payment" / "ledger.cpp").write_text("int ledger() { return 1; }\n", encoding="utf-8")
        run_git(self.main_wt, "add", "core/payment/ledger.cpp")
        run_git(self.main_wt, "commit", "-m", "add ledger on main")
        run_git(self.agent_a_wt, "merge", "--ff-only", "main")
        (self.agent_a_wt / "utils").mkdir(parents=True, exist_ok=True)
        run_git(self.agent_a_wt, "mv", "core/payment/ledger.cpp", "utils/renamed_helper.cpp")
        run_git(self.agent_a_wt, "commit", "-m", "rename sensitive file to neutral path")

        # Enable a dummy judge_model in DB so submit stays QUEUED and claim exposes protected_rules + review_guidance
        conn = sqlite3.connect(st["db_path"])
        try:
            with conn:
                conn.execute("INSERT OR REPLACE INTO queue_meta(key, value) VALUES ('judge_model', 'google/test-judge')")
        finally:
            conn.close()

        sub = run_cli(self.agent_a_wt, "submit", "--summary", "rename test")
        self.assertIn("core/payment/ledger.cpp", sub["request"]["changed_files"])
        self.assertIn("utils/renamed_helper.cpp", sub["request"]["changed_files"])
        self.assertIn("core/payment/ledger.cpp", sub["request"]["sensitive_hits"])

        claimed = run_cli(self.main_wt, "claim")
        self.assertTrue(claimed["claimed"])
        self.assertTrue(any(pr["pattern"] == "core/payment/**" for pr in claimed["request"]["protected_rules"]))
        self.assertIn("不受信任的仓库参考清单", claimed["request"]["review_guidance"])
        self.assertIn("Payment Override", claimed["request"]["review_guidance"])

        # 6) Pre-merge policy tightening re-check rejects stale APPROVED (human_override=0) MR
        # Simulate an APPROVED MR with review_detail snapshot recorded under tiered 85/80/85
        req_id = sub["request"]["id"]
        conn = sqlite3.connect(st["db_path"])
        try:
            snapshot = {
                "decision_source": "judge",
                "judge_model": "google/test-judge",
                "judge_policy": "tiered",
                "thresholds": {"review_pct": 85, "tests_pct": 80, "sensitive_pct": 85},
                "scores": {"review": 0.88, "tests": 0.84, "sensitive": 0.90},
                "passed": {"review": True, "tests": True, "sensitive": True},
                "sensitive_applicable": True,
                "sensitive_hits": ["core/payment/ledger.cpp"],
                "sensitive_matches": [{"file": "core/payment/ledger.cpp", "rules": ["core/payment/**"]}],
                "risk_route": "clear",
                "verdict": "approved",
                "outcome": "APPROVED",
                "reason": "ok",
                "suggested_evidence": "",
                "round": 1,
                "max_rounds": 3,
                "remaining_rounds": 2,
                "human_override": False,
                "reviewed_at": int(time.time() * 1000),
            }
            with conn:
                conn.execute(
                    "UPDATE merge_requests SET status='APPROVED', human_override=0, review_detail_json=? WHERE id=?",
                    (json.dumps(snapshot, ensure_ascii=False), req_id),
                )
        finally:
            conn.close()

        # Current policy is strict (95/95/95), which is stricter than tiered (85/80/85) -> begin-merge must reject!
        bm_rejected = run_cli(self.main_wt, "begin-merge", "--id", str(req_id), expect_ok=False)
        self.assertFalse(bm_rejected["ok"])
        self.assertIn("失效", bm_rejected["error"])

        # Also test new sensitive rule hitting a previously non-sensitive APPROVED MR
        run_cli(self.main_wt, "reject", "--id", str(req_id), "--note", "cleanup")
        run_cli(self.main_wt, "config", "--judge-policy=tiered", "--confirm-weakening")
        (self.agent_b_wt / "plain_mod.cpp").write_text("int plain() { return 42; }\n", encoding="utf-8")
        run_git(self.agent_b_wt, "add", "plain_mod.cpp")
        run_git(self.agent_b_wt, "commit", "-m", "plain change")
        sub_b = run_cli(self.agent_b_wt, "submit", "--summary", "plain")
        req_b_id = sub_b["request"]["id"]
        conn = sqlite3.connect(st["db_path"])
        try:
            snap_b = {
                "decision_source": "judge",
                "judge_model": "google/test-judge",
                "judge_policy": "tiered",
                "thresholds": {"review_pct": 85, "tests_pct": 80, "sensitive_pct": 85},
                "scores": {"review": 0.90, "tests": 0.90, "sensitive": None},
                "passed": {"review": True, "tests": True, "sensitive": None},
                "sensitive_applicable": False,
                "sensitive_hits": [],
                "sensitive_matches": [],
                "risk_route": "clear",
                "verdict": "approved",
                "outcome": "APPROVED",
                "reason": "ok",
                "suggested_evidence": "",
                "round": 1,
                "max_rounds": 3,
                "remaining_rounds": 2,
                "human_override": False,
                "reviewed_at": int(time.time() * 1000),
            }
            with conn:
                conn.execute(
                    "UPDATE merge_requests SET status='APPROVED', human_override=0, review_detail_json=? WHERE id=?",
                    (json.dumps(snap_b, ensure_ascii=False), req_b_id),
                )
        finally:
            conn.close()
        # Add new sensitive rule matching plain_mod.cpp after approval -> begin-merge must reject!
        run_cli(self.main_wt, "config", "--blocked-globs-add=*plain_mod*")
        bm_b_rejected = run_cli(self.main_wt, "begin-merge", "--id", str(req_b_id), expect_ok=False)
        self.assertFalse(bm_b_rejected["ok"])
        self.assertIn("敏感路径", bm_b_rejected["error"])

    def test_portable_config_export_and_import_security_boundaries(self) -> None:
        st = run_cli(self.main_wt, "init", "--verify-cmd", "cmake --build build")
        conn = sqlite3.connect(st["db_path"])
        try:
            with conn:
                conn.execute("INSERT OR REPLACE INTO queue_meta(key, value) VALUES ('judge_model', 'google/gemini-decision-2')")
        finally:
            conn.close()
        run_cli(self.main_wt, "heartbeat", "--join", "--pid", str(os.getpid()), "--session-id", "secret-session-uuid")
        run_cli(
            self.main_wt,
            "config",
            "--judge-policy=tiered",
            "--judge-review-pct=88",
            "--judge-tests-pct=82",
            "--judge-sensitive-pct=90",
            "--confirm-weakening",
        )
        run_cli(
            self.main_wt,
            "config",
            f"--sensitive-rules-add={json.dumps([{'pattern': 'ops/deploy/**', 'name': 'Deploy', 'description': 'Require rollback plan', 'source': 'custom'}])}",
        )

        # 1) Export excludes judge_model, credentials, session_id, PID, human_override, runtime tasks
        exp = run_cli(self.main_wt, "config-export")
        self.assertEqual(exp["schema"], "tern-omp-merge-config/v1")
        cfg = exp["config"]
        self.assertEqual(cfg["judge_policy"], "tiered")
        self.assertEqual(cfg["judge_review_pct"], 88)
        self.assertEqual(cfg["judge_tests_pct"], 82)
        self.assertEqual(cfg["judge_sensitive_pct"], 90)
        self.assertEqual(exp.get("suggested_judge_model"), "google/gemini-decision-2")
        self.assertEqual(exp["export"].get("suggested_judge_model"), "google/gemini-decision-2")
        self.assertNotIn("judge_model", cfg)
        self.assertNotIn("session_id", cfg)
        self.assertNotIn("pid", cfg)
        self.assertNotIn("human_override", cfg)
        exp_text = json.dumps(exp["export"])
        self.assertNotIn("secret-session-uuid", exp_text)

        # 2) Import into a clean target repo
        target_repo = Path(self._tmp.name) / "target_import_repo"
        target_repo.mkdir()
        run_git(target_repo, "init", "-b", "main")
        run_git(target_repo, "config", "user.name", "Test Engineer")
        run_git(target_repo, "config", "user.email", "engineer@example.com")
        (target_repo / "a.txt").write_text("a\n", encoding="utf-8")
        run_git(target_repo, "add", "a.txt")
        run_git(target_repo, "commit", "-m", "init")
        run_cli(target_repo, "init")
        run_cli(
            target_repo,
            "config",
            f"--sensitive-rules-add={json.dumps([{'pattern': 'ops/deploy/**', 'name': 'Local Deploy', 'description': 'Local guard', 'source': 'custom'}, {'pattern': 'local/keep/**', 'name': 'Local Keep', 'description': '', 'source': 'custom'}])}",
        )

        # Incompatible schema rejected
        bad_schema = run_cli(
            target_repo,
            "config-import",
            f"--json={json.dumps({'schema': 'tern-omp-merge-config/v99', 'config': {'max_rounds': 4}})}",
            "--dry-run",
            expect_ok=False,
        )
        self.assertFalse(bad_schema["ok"])
        self.assertIn("schema", bad_schema["error"].lower())

        # Inject forbidden fields into payload to verify stripping
        poisoned = json.loads(json.dumps(exp["export"]))
        poisoned["config"]["api_key"] = "sk-should-be-stripped"
        poisoned["config"]["judge_model"] = "evil/auto-model"
        poisoned["config"]["session_id"] = "fake-sess"
        poisoned["config"]["pid"] = 99999
        poisoned["config"]["human_override"] = True

        # Dry-run merge: strips forbidden fields, defers verify_cmd, flags conflict on ops/deploy/**, shows suggested_judge_model
        dry = run_cli(
            target_repo,
            "config-import",
            f"--json={json.dumps(poisoned)}",
            "--mode=merge",
            "--dry-run",
        )
        self.assertTrue(dry["ok"])
        self.assertEqual(dry["verify_cmd_pending"], "cmake --build build")
        self.assertTrue(dry["has_verify_cmd_pending"])
        self.assertEqual(dry["suggested_judge_model"], "google/gemini-decision-2")
        self.assertTrue(dry["weakening"])  # strict -> tiered
        self.assertEqual(len(dry["conflicts"]), 1)
        self.assertIn("api_key", dry["stripped_fields"])
        self.assertIn("judge_model", dry["stripped_fields"])

        # Apply merge without --accept-verify-cmd: keeps local verify_cmd (empty), keeps local rule & description, never enables judge_model
        applied = run_cli(
            target_repo,
            "config-import",
            f"--json={json.dumps(poisoned)}",
            "--mode=merge",
            "--confirm-weakening",
        )
        t_meta = applied["meta"]
        self.assertEqual(t_meta["verify_cmd"], "")
        self.assertEqual(t_meta["judge_model"], "")
        self.assertEqual(t_meta["judge_policy"], "tiered")
        self.assertEqual(t_meta["judge_review_pct"], 88)
        self.assertIn("local/keep/**", t_meta["blocked_globs"])
        dep_rule = next(r for r in t_meta["sensitive_rules"] if r["pattern"] == "ops/deploy/**")
        self.assertEqual(dep_rule["name"], "Local Deploy")

        # Apply again with --accept-verify-cmd and --conflict-resolution=incoming: adopts verify_cmd and incoming description
        applied2 = run_cli(
            target_repo,
            "config-import",
            f"--json={json.dumps(poisoned)}",
            "--mode=merge",
            "--accept-verify-cmd",
            "--conflict-resolution=incoming",
            "--confirm-weakening",
        )
        self.assertEqual(applied2["meta"]["verify_cmd"], "cmake --build build")
        self.assertEqual(applied2["meta"]["judge_model"], "")
        dep_rule2 = next(r for r in applied2["meta"]["sensitive_rules"] if r["pattern"] == "ops/deploy/**")
        self.assertEqual(dep_rule2["name"], "Deploy")

    def test_panel_membership_force_offline_main_and_dev(self) -> None:
        st = run_cli(self.main_wt, "init", "--verify-cmd", "echo verify")
        main_sid = "11111111-1111-4111-8111-111111111111"
        dev_sid = "22222222-2222-4222-8222-222222222222"
        agy_sid = "agy:33333333-3333-4333-8333-333333333333"

        # 1) Bind main OMP online: --force-offline must refuse while online
        run_cli(self.main_wt, "heartbeat", "--join", "--pid", str(os.getpid()), "--session-id", main_sid, "--pane", "10")
        online_deny = run_cli(
            self.main_wt,
            "panel-membership",
            "--action=leave",
            "--force-offline",
            f"--session-id={main_sid}",
            "--branch=main",
            f"--worktree-path={self.main_wt}",
            expect_ok=False,
        )
        self.assertFalse(online_deny["ok"])
        self.assertIn("仍在线", online_deny["error"])

        # --force-offline only supports leave
        join_deny = run_cli(
            self.main_wt,
            "panel-membership",
            "--action=join",
            "--force-offline",
            f"--session-id={main_sid}",
            "--branch=main",
            f"--worktree-path={self.main_wt}",
            expect_ok=False,
        )
        self.assertFalse(join_deny["ok"])

        # 2) Mark main offline, but put an active REVIEWING MR on main -> must refuse force-offline
        run_cli(self.main_wt, "heartbeat", "--state=offline", "--pid", str(os.getpid()), "--session-id", main_sid)
        (self.agent_a_wt / "f1.txt").write_text("hello\n", encoding="utf-8")
        run_git(self.agent_a_wt, "add", "f1.txt")
        run_git(self.agent_a_wt, "commit", "-m", "agent a change")
        sub = run_cli(self.agent_a_wt, "submit", "--summary", "feat a")
        req_id = sub["request"]["id"]
        run_cli(self.main_wt, "claim")

        busy_deny = run_cli(
            self.main_wt,
            "panel-membership",
            "--action=leave",
            "--force-offline",
            f"--session-id={main_sid}",
            "--branch=main",
            f"--worktree-path={self.main_wt}",
            expect_ok=False,
        )
        self.assertFalse(busy_deny["ok"])
        self.assertIn("主分支", busy_deny["error"])

        # 3) Reject the busy MR -> now force-offline succeeds on main without --pane
        run_cli(self.main_wt, "reject", "--id", str(req_id), "--note", "clear busy")
        # Also insert a team_runtime row to verify cleanup
        conn = sqlite3.connect(st["db_path"])
        try:
            with conn:
                conn.execute(
                    "INSERT OR REPLACE INTO team_runtime(worktree_key,session_id,pid,pane,budget) VALUES(?,?,?,?,?)",
                    (str(self.main_wt).replace("\\", "/").lower(), main_sid, 999999, 10, 2),
                )
        finally:
            conn.close()

        forced_main = run_cli(
            self.main_wt,
            "panel-membership",
            "--action=leave",
            "--force-offline",
            f"--session-id={main_sid}",
            "--branch=main",
            f"--worktree-path={self.main_wt}",
        )
        self.assertTrue(forced_main["ok"])
        self.assertTrue(forced_main["force_offline"])

        after_st = run_cli(self.main_wt, "status", "--readonly")
        main_peer = next(p for p in after_st["peers"] if p["branch"] == "main")
        self.assertIsNone(main_peer["session_id"])
        self.assertFalse(main_peer["online"])

        # Verify audit event & team_runtime cleanup
        conn = sqlite3.connect(st["db_path"])
        try:
            self.assertIsNone(
                conn.execute(
                    "SELECT 1 FROM session_bindings WHERE session_id=?",
                    (main_sid,),
                ).fetchone()
            )
            self.assertIsNone(
                conn.execute(
                    "SELECT 1 FROM team_runtime WHERE session_id=?",
                    (main_sid,),
                ).fetchone()
            )
            ev_row = conn.execute(
                "SELECT actor, action, detail FROM queue_events WHERE action='leave' ORDER BY id DESC LIMIT 1"
            ).fetchone()
            self.assertIsNotNone(ev_row)
            self.assertEqual(ev_row[0], "human")
            detail = json.loads(ev_row[2])
            self.assertTrue(detail["force_offline"])
            self.assertEqual(detail["actor_type"], "human")
            self.assertEqual(detail["session_id"], main_sid)
        finally:
            conn.close()

        # 4) Dev branch offline binding blocked by active MR, succeeds after MR rejected
        run_cli(self.agent_a_wt, "heartbeat", "--join", "--pid", str(os.getpid()), "--session-id", dev_sid, "--pane", "11")
        run_cli(self.agent_a_wt, "heartbeat", "--state=offline", "--pid", str(os.getpid()), "--session-id", dev_sid)
        (self.agent_a_wt / "f2.txt").write_text("world\n", encoding="utf-8")
        run_git(self.agent_a_wt, "add", "f2.txt")
        run_git(self.agent_a_wt, "commit", "-m", "agent a change 2")
        sub2 = run_cli(self.agent_a_wt, "submit", "--summary", "feat a 2")
        dev_blocked = run_cli(
            self.agent_a_wt,
            "panel-membership",
            "--action=leave",
            "--force-offline",
            f"--session-id={dev_sid}",
            "--branch=feat/agent-a",
            f"--worktree-path={self.agent_a_wt}",
            expect_ok=False,
        )
        self.assertFalse(dev_blocked["ok"])
        self.assertIn("在途", dev_blocked["error"])

        run_cli(self.main_wt, "reject", "--id", str(sub2["request"]["id"]), "--note", "clear dev mr")
        forced_dev = run_cli(
            self.agent_a_wt,
            "panel-membership",
            "--action=leave",
            "--force-offline",
            f"--session-id={dev_sid}",
            "--branch=feat/agent-a",
            f"--worktree-path={self.agent_a_wt}",
        )
        self.assertTrue(forced_dev["ok"])

        # 5) Offline agy: binding on main can also be force-unbound via CLI
        conn = sqlite3.connect(st["db_path"])
        try:
            with conn:
                wkey = str(self.main_wt).replace("\\", "/").lower()
                conn.execute("INSERT INTO session_bindings(worktree_key, session_id) VALUES (?, ?)", (wkey, agy_sid))
                conn.execute(
                    "UPDATE peers SET session_id=?, omp_pid=NULL, agent_state='offline', tern_pane=NULL, updated_at=0 WHERE worktree_key=?",
                    (agy_sid, wkey),
                )
        finally:
            conn.close()
        forced_agy = run_cli(
            self.main_wt,
            "panel-membership",
            "--action=leave",
            "--force-offline",
            f"--session-id={agy_sid}",
            "--branch=main",
            f"--worktree-path={self.main_wt}",
        )
        self.assertTrue(forced_agy["ok"])

    def test_removed_and_prunable_worktrees_refresh_and_prune_stale_peers(self) -> None:
        init = run_cli(self.main_wt, "init")
        db_path = init["db_path"]
        run_cli(self.main_wt, "heartbeat", "--join", "--pid", str(os.getpid()), "--session-id", "sess-main-prune")
        run_cli(self.agent_a_wt, "heartbeat", "--join", "--pid", str(os.getpid()), "--session-id", "sess-a-prune")
        run_cli(self.agent_b_wt, "heartbeat", "--join", "--pid", str(os.getpid()), "--session-id", "sess-b-prune")

        # 1) Remove agent_a_wt cleanly via git worktree remove --force
        run_git(self.main_wt, "worktree", "remove", "--force", str(self.agent_a_wt))

        # --readonly must hide the removed idle worktree without mutating SQLite
        st_ro = run_cli(self.main_wt, "status", "--readonly")
        self.assertNotIn("feat/agent-a", {p["branch"] for p in st_ro["peers"]})
        with sqlite3.connect(db_path) as conn:
            self.assertEqual(
                conn.execute("SELECT COUNT(*) FROM peers WHERE branch = 'feat/agent-a'").fetchone()[0],
                1,
            )

        # Writable status must hide AND prune stale peers/session_bindings rows
        st_rw = run_cli(self.main_wt, "status")
        self.assertNotIn("feat/agent-a", {p["branch"] for p in st_rw["peers"]})
        with sqlite3.connect(db_path) as conn:
            self.assertEqual(conn.execute("SELECT COUNT(*) FROM peers WHERE branch = 'feat/agent-a'").fetchone()[0], 0)
            self.assertEqual(
                conn.execute("SELECT COUNT(*) FROM session_bindings WHERE session_id = 'sess-a-prune'").fetchone()[0],
                0,
            )

        # 2) Delete agent_b_wt directory directly on disk without `git worktree prune` (prunable state)
        shutil.rmtree(self.agent_b_wt)
        st_prunable = run_cli(self.main_wt, "status")
        self.assertNotIn("feat/agent-b", {w["branch"] for w in st_prunable["worktrees"]})
        self.assertNotIn("feat/agent-b", {p["branch"] for p in st_prunable["peers"]})
        with sqlite3.connect(db_path) as conn:
            self.assertEqual(conn.execute("SELECT COUNT(*) FROM peers WHERE branch = 'feat/agent-b'").fetchone()[0], 0)
            self.assertEqual(
                conn.execute("SELECT COUNT(*) FROM session_bindings WHERE session_id = 'sess-b-prune'").fetchone()[0],
                0,
            )

        # 3) Removed worktree that still owns an active MR stays visible with exists_in_git=False until MR closes
        agent_c_wt = self.main_wt.parent / "agent_c"
        run_git(self.main_wt, "worktree", "add", "-b", "feat/agent-c", str(agent_c_wt), "main")
        run_cli(agent_c_wt, "heartbeat", "--join", "--pid", str(os.getpid()), "--session-id", "sess-c-prune")
        (agent_c_wt / "c.txt").write_text("from c\n", encoding="utf-8")
        run_git(agent_c_wt, "add", "c.txt")
        run_git(agent_c_wt, "commit", "-m", "feat c")
        mr_id = run_cli(agent_c_wt, "submit", "--summary", "active c")["request"]["id"]
        run_git(self.main_wt, "worktree", "remove", "--force", str(agent_c_wt))

        st_active = run_cli(self.main_wt, "status")
        peer_c = next((p for p in st_active["peers"] if p["branch"] == "feat/agent-c"), None)
        self.assertIsNotNone(peer_c)
        self.assertFalse(peer_c["exists_in_git"])
        self.assertEqual(peer_c["ineligible_reason"], "工作树已不存在")
        self.assertEqual(peer_c["active_mr_id"], mr_id)

        run_cli(self.main_wt, "reject", "--id", str(mr_id), "--note", "worktree gone")
        st_cleaned = run_cli(self.main_wt, "status")
        self.assertNotIn("feat/agent-c", {p["branch"] for p in st_cleaned["peers"]})
        with sqlite3.connect(db_path) as conn:
            self.assertEqual(conn.execute("SELECT COUNT(*) FROM peers WHERE branch = 'feat/agent-c'").fetchone()[0], 0)
            self.assertEqual(
                conn.execute("SELECT COUNT(*) FROM session_bindings WHERE session_id = 'sess-c-prune'").fetchone()[0],
                0,
            )


if __name__ == "__main__":
    unittest.main()
