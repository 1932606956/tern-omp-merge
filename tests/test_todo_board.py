from __future__ import annotations

import json
import os
import sqlite3
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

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


def run_cli(cwd: Path, *args: str, expect_ok: bool = True, cwd_after: bool = False) -> dict:
    if cwd_after:
        cmd = [sys.executable, "-B", "-E", str(CLI_PATH), *args, "--cwd", str(cwd), "--json"]
    else:
        cmd = [sys.executable, "-B", "-E", str(CLI_PATH), "--cwd", str(cwd), "--json", *args]
    res = subprocess.run(
        cmd,
        capture_output=True,
        text=True,
        encoding="utf-8",
        env={**os.environ, "OMP_MERGE_CONFIG": "off"},
    )
    payload = json.loads(res.stdout)
    if expect_ok:
        assert res.returncode == 0, f"CLI failed: {payload} stderr={res.stderr}"
        assert payload["ok"] is True, f"CLI not ok: {payload}"
    return payload


class TodoBoardTests(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory(ignore_cleanup_errors=True)
        tmp_path = Path(self._tmp.name)
        self.main_wt = tmp_path / "repo_main"
        self.agent_a_wt = tmp_path / "repo_agent_a"
        self.agent_b_wt = tmp_path / "repo_agent_b"

        self.main_wt.mkdir()
        run_git(self.main_wt, "init", "-b", "main")
        run_git(self.main_wt, "config", "user.name", "Test Engineer")
        run_git(self.main_wt, "config", "user.email", "engineer@example.com")
        run_git(self.main_wt, "config", "core.autocrlf", "false")

        (self.main_wt / "app.cpp").write_text("int main() { return 0; }\n", encoding="utf-8")
        run_git(self.main_wt, "add", "app.cpp")
        run_git(self.main_wt, "commit", "-m", "initial main")

        run_git(self.main_wt, "worktree", "add", "-b", "feat/a", str(self.agent_a_wt), "main")
        run_git(self.main_wt, "worktree", "add", "-b", "feat/b", str(self.agent_b_wt), "main")

        self.init_res = run_cli(self.main_wt, "init")
        self.db_path = self.init_res["db_path"]
        self.common_dir = Path(self.init_res["common_dir"])
        self.todo_path = self.main_wt / "TODO.md"

    def tearDown(self) -> None:
        self._tmp.cleanup()

    def _register_online_idle(self, wt: Path) -> None:
        run_cli(wt, "heartbeat", "--join", "--session-id", wt.name, "--pid", str(os.getpid()))

    def test_exclude_and_tracked_file_fail_closed(self) -> None:
        exclude_file = self.common_dir / "info" / "exclude"
        self.assertTrue(exclude_file.exists())
        text1 = exclude_file.read_text(encoding="utf-8")
        lines1 = [ln.strip() for ln in text1.splitlines() if ln.strip() == "TODO.md"]
        self.assertEqual(len(lines1), 1)

        # Idempotent on repeated init / sync
        run_cli(self.main_wt, "todo", "sync", "--init-board")
        text2 = exclude_file.read_text(encoding="utf-8")
        lines2 = [ln.strip() for ln in text2.splitlines() if ln.strip() == "TODO.md"]
        self.assertEqual(len(lines2), 1)
        self.assertTrue(self.todo_path.exists())

        # If TODO.md becomes git-tracked, writes must Fail-Closed and not modify file
        original_content = "# Tracked board\n\n## 待做\n- [ ] tracked item\n"
        self.todo_path.write_text(original_content, encoding="utf-8")
        run_git(self.main_wt, "add", "-f", "TODO.md")
        run_git(self.main_wt, "commit", "-m", "accidentally track TODO.md")

        bad_add = run_cli(self.main_wt, "todo", "add", "--title", "new card", expect_ok=False)
        self.assertFalse(bad_add["ok"])
        self.assertIn("git rm --cached", bad_add["error"])
        self.assertEqual(self.todo_path.read_text(encoding="utf-8"), original_content)

        bad_sync = run_cli(self.main_wt, "todo", "sync", expect_ok=False)
        self.assertFalse(bad_sync["ok"])
        self.assertIn("git rm --cached", bad_sync["error"])

        # Status should still succeed read-only and expose tracked_warning
        st = run_cli(self.main_wt, "status")
        self.assertTrue(st["todo"]["tracked_warning"])

    def test_parse_and_lossless_lifecycle_roundtrip(self) -> None:
        self._register_online_idle(self.agent_a_wt)
        initial_md = (
            "# 项目看板\n\n"
            "## Backlog\n"
            "- [ ] 长期规划条目\n"
            "  - 保持原样不丢失\n\n"
            "## 待做\n"
            "- [ ] 手填待做卡\n"
            "  - 子项 1：核对边界\n"
            "  - 子项 2：补充单测\n\n"
            "## 进行中\n\n"
            "## 审校中\n\n"
            "## 已完成\n"
        )
        self.todo_path.write_text(initial_md, encoding="utf-8")

        # 1. todo add appends card with [T1] and keeps indented body & Backlog intact
        added = run_cli(
            self.main_wt,
            "todo",
            "add",
            "--title",
            "修复登录空指针",
            "--body",
            "  - 检查空 token\n  - 增加单元测试",
        )
        t1_id = added["task"]["id"]
        self.assertEqual(added["task"]["status"], "PENDING")
        md_after_add = self.todo_path.read_text(encoding="utf-8")
        self.assertIn(f"- [ ] 修复登录空指针 [T{t1_id}]", md_after_add)
        self.assertIn("  - 检查空 token", md_after_add)
        self.assertIn("## Backlog\n- [ ] 长期规划条目\n  - 保持原样不丢失", md_after_add)

        # 2. todo assign moves card to 进行中, tags [T1 @feat/a], enqueues task_assigned wake, returns dev_omp_pid
        assigned = run_cli(self.main_wt, "todo", "assign", "--id", str(t1_id), "--branch", "feat/a")
        self.assertEqual(assigned["task"]["status"], "IN_PROGRESS")
        self.assertEqual(assigned["task"]["assigned_branch"], "feat/a")
        self.assertEqual(assigned["dev_omp_pid"], os.getpid())

        md_after_assign = self.todo_path.read_text(encoding="utf-8")
        self.assertIn(f"- [ ] 修复登录空指针 [T{t1_id} @feat/a]", md_after_assign)
        self.assertIn("  - 检查空 token", md_after_assign)
        self.assertIn("  - 增加单元测试", md_after_assign)
        # Card must be under 进行中, not 待做
        idx_todo = md_after_assign.index("## 待做")
        idx_prog = md_after_assign.index("## 进行中")
        idx_rev = md_after_assign.index("## 审校中")
        idx_card = md_after_assign.index(f"修复登录空指针 [T{t1_id} @feat/a]")
        self.assertTrue(idx_prog < idx_card < idx_rev)
        self.assertNotIn("修复登录空指针", md_after_assign[idx_todo:idx_prog])

        wakes = run_cli(self.agent_a_wt, "consume-wakes", "--role", "dev", "--branch", "feat/a",
                        "--pid", str(os.getpid()), "--session-id", self.agent_a_wt.name)
        self.assertEqual(len(wakes["signals"]), 1)
        sig = wakes["signals"][0]
        self.assertEqual(sig["kind"], "task_assigned")
        self.assertIn(f"[T{t1_id}]", sig["message"])
        self.assertIn("TODO.md", sig["message"])
        self.assertIn("main", sig["message"])
        self.assertIn("merge_submit", sig["message"])

        # 3. feat/a commits & submits -> binds todo_task_id, NEVER touches TODO.md
        mtime_before_submit = self.todo_path.stat().st_mtime_ns
        md_before_submit = self.todo_path.read_text(encoding="utf-8")
        (self.agent_a_wt / "login.cpp").write_text("int login() { return 1; }\n", encoding="utf-8")
        run_git(self.agent_a_wt, "add", "login.cpp")
        run_git(self.agent_a_wt, "commit", "-m", "fix: null check r1")
        sub1 = run_cli(self.agent_a_wt, "submit", "--summary", "修复登录空指针")
        mr1 = sub1["request"]
        self.assertEqual(mr1["todo_task_id"], t1_id)
        self.assertEqual(self.todo_path.read_text(encoding="utf-8"), md_before_submit)
        self.assertEqual(self.todo_path.stat().st_mtime_ns, mtime_before_submit)

        # 4. main claims -> inline flushes TODO.md to 审校中 with · 审校中
        run_cli(self.main_wt, "claim")
        md_after_claim = self.todo_path.read_text(encoding="utf-8")
        self.assertIn(f"- [ ] 修复登录空指针 [T{t1_id} @feat/a #MR{mr1['id']} · 审校中]", md_after_claim)
        idx_rev2 = md_after_claim.index("## 审校中")
        idx_done2 = md_after_claim.index("## 已完成")
        idx_card2 = md_after_claim.index(f"修复登录空指针 [T{t1_id} @feat/a #MR{mr1['id']} · 审校中]")
        self.assertTrue(idx_rev2 < idx_card2 < idx_done2)

        # 5. main requests changes -> moves back to 进行中 with · 返工R1
        run_cli(
            self.main_wt,
            "verdict",
            "--id",
            str(mr1["id"]),
            "--verdict",
            "changes_requested",
            "--feedback",
            "补边界检查",
        )
        md_after_rework = self.todo_path.read_text(encoding="utf-8")
        self.assertIn(f"- [ ] 修复登录空指针 [T{t1_id} @feat/a #MR{mr1['id']} · 返工R1]", md_after_rework)
        idx_prog3 = md_after_rework.index("## 进行中")
        idx_rev3 = md_after_rework.index("## 审校中")
        idx_card3 = md_after_rework.index(f"修复登录空指针 [T{t1_id} @feat/a #MR{mr1['id']} · 返工R1]")
        self.assertTrue(idx_prog3 < idx_card3 < idx_rev3)

        # 6. feat/a fixes and resubmits -> main claims, approves, merges -> [x] in 已完成
        (self.agent_a_wt / "login.cpp").write_text("int login() { return 2; }\n", encoding="utf-8")
        run_git(self.agent_a_wt, "add", "login.cpp")
        run_git(self.agent_a_wt, "commit", "-m", "fix: null check r2")
        sub2 = run_cli(self.agent_a_wt, "submit", "--summary", "补齐边界检查")
        mr2 = sub2["request"]
        self.assertEqual(mr2["todo_task_id"], t1_id)

        run_cli(self.main_wt, "claim")
        run_cli(self.main_wt, "verdict", "--id", str(mr2["id"]), "--verdict", "approved")
        run_cli(self.main_wt, "begin-merge", "--id", str(mr2["id"]), "--finalize-if-no-verify")

        md_after_merge = self.todo_path.read_text(encoding="utf-8")
        self.assertIn(f"- [x] 修复登录空指针 [T{t1_id} @feat/a #MR{mr2['id']}]", md_after_merge)
        self.assertIn("  - 检查空 token", md_after_merge)
        self.assertIn("## Backlog\n- [ ] 长期规划条目\n  - 保持原样不丢失", md_after_merge)
        idx_done4 = md_after_merge.index("## 已完成")
        idx_card4 = md_after_merge.index(f"- [x] 修复登录空指针 [T{t1_id} @feat/a #MR{mr2['id']}]")
        self.assertGreater(idx_card4, idx_done4)

    def test_progress_mixed_board_is_read_only_until_sync(self) -> None:
        tid = run_cli(self.main_wt, "todo", "add", "--title", "托管")["task"]["id"]
        conn = sqlite3.connect(self.db_path)
        try:
            conn.execute(
                "UPDATE queue_meta SET value = ? WHERE key = 'todo_columns_json'",
                (json.dumps({"in_progress": ["实施"]}),),
            )
            conn.commit()
        finally:
            conn.close()
        board = (
            "## 待做\n"
            f"- [x] 托管 [T{tid}]\n"
            "- [ ] 可派\n"
            "- [X] 就地完成\n"
            "## 实施（2）\n"
            "- [ ] 手填进行中\n"
            "  - [x] 子项\n"
            "- [x] 已实施\n"
            "## Review (1)\n"
            "- [ ] 待审查\n"
            "## 已完成\n"
            "- [ ] 已移入\n"
            "- [x] 未知标签 [T9999]\n"
            "## 备忘\n"
            "- [ ] 忽略\n"
            "- [x] 仍忽略\n"
        ).encode("utf-8")
        self.todo_path.write_bytes(board)

        status = run_cli(self.agent_a_wt, "todo", "status")
        self.assertEqual([(c["line_no"], c["title"]) for c in status["untracked_cards"]], [(3, "可派")])
        self.assertEqual(
            [(c["title"], c["column"]) for c in status["manual_cards"]],
            [("就地完成", "done"), ("手填进行中", "in_progress"), ("已实施", "done"),
             ("待审查", "in_review"), ("已移入", "done")],
        )
        ongoing = status["manual_cards"][1]
        self.assertEqual((ongoing["line_no"], ongoing["body"]), (6, "  - [x] 子项"))
        self.assertTrue(ongoing["fingerprint"])
        self.assertEqual(status["counts"], {
            "pending": 1, "in_progress": 0, "in_review": 0, "blocked": 0, "done": 0, "untracked": 1,
        })
        expected = {"pending": 2, "in_progress": 1, "in_review": 1, "blocked": 0, "done": 3}
        self.assertEqual(status["progress"], expected)
        queue = run_cli(self.main_wt, "status")["todo"]
        self.assertEqual(queue["progress"], expected)
        self.assertEqual(queue["manual_cards"], status["manual_cards"])
        self.assertEqual(self.todo_path.read_bytes(), board)
        self.assertFalse((self.agent_a_wt / "TODO.md").exists())

        synced = run_cli(self.main_wt, "todo", "sync")
        self.assertEqual(synced["sync"]["human_done"], [tid])
        self.assertEqual(synced["progress"], {**expected, "pending": 1, "done": 4})

    def test_progress_includes_all_active_tasks_and_older_completions(self) -> None:
        active = ["ASSIGNED", "IN_PROGRESS", "IN_REVIEW", "BLOCKED"] + ["PENDING"] * 101
        history = ["DONE"] * 110 + ["CANCELLED", "REJECTED"]
        conn = sqlite3.connect(self.db_path)
        try:
            conn.executemany(
                "INSERT INTO todo_tasks (title, status, created_at, updated_at) VALUES (?, ?, 1, 1)",
                ((f"任务{i}", status) for i, status in enumerate(active + history)),
            )
            conn.commit()
        finally:
            conn.close()

        board = run_cli(self.main_wt, "status")["todo"]
        self.assertFalse(self.todo_path.exists())
        self.assertEqual([t["status"] for t in board["tasks"]], active[::-1] + history[-100:][::-1])
        expected = {"pending": 101, "in_progress": 2, "in_review": 1, "blocked": 1, "done": 110}
        self.assertEqual(board["progress"], expected)
        self.assertEqual(board["counts"], {**expected, "untracked": 0})

    def test_progress_without_queue_does_not_initialize_it(self) -> None:
        repo = self.main_wt.parent / "uninitialized"
        repo.mkdir()
        run_git(repo, "init", "-b", "main")
        (repo / "TODO.md").write_text("## 待做\n- [ ] A\n## 进行中\n- [x] B\n", encoding="utf-8")
        status = run_cli(repo, "todo", "status")
        self.assertFalse(status["initialized"])
        self.assertEqual(status["progress"], {
            "pending": 1, "in_progress": 0, "in_review": 0, "blocked": 0, "done": 1,
        })
        self.assertFalse((repo / ".git" / "omp-merge-queue").exists())

    def test_three_column_and_counted_heading_mapping(self) -> None:
        self._register_online_idle(self.agent_a_wt)
        three_col = (
            "## 待做 (2)\n"
            "- [ ] 优化导出耗时\n"
            "  - 减少重复拷贝\n"
            "- [ ] 另一张待做卡\n\n"
            "## 进行中 (0)\n\n"
            "## 已完成 (0)\n"
        )
        self.todo_path.write_text(three_col, encoding="utf-8")

        # Assign hand-written card by line_no (line 2)
        ts = run_cli(self.main_wt, "todo", "status")
        self.assertEqual(len(ts["untracked_cards"]), 2)
        first_card = ts["untracked_cards"][0]
        self.assertEqual(first_card["title"], "优化导出耗时")

        assigned = run_cli(
            self.main_wt,
            "todo",
            "assign",
            "--card-line",
            str(first_card["line_no"]),
            "--card-fingerprint", first_card["fingerprint"],
            "--branch",
            "feat/a",
        )
        tid = assigned["task"]["id"]

        (self.agent_a_wt / "export.cpp").write_text("void fast_export() {}\n", encoding="utf-8")
        run_git(self.agent_a_wt, "add", "export.cpp")
        run_git(self.agent_a_wt, "commit", "-m", "perf: export")
        sub = run_cli(self.agent_a_wt, "submit", "--summary", "优化导出耗时")
        mr_id = sub["request"]["id"]

        run_cli(self.main_wt, "claim")
        md = self.todo_path.read_text(encoding="utf-8")
        # Must NOT create a duplicate ## 审校中 column
        self.assertNotIn("## 审校中", md)
        self.assertIn(f"- [ ] 优化导出耗时 [T{tid} @feat/a #MR{mr_id} · 审校中]", md)
        idx_prog = md.index("## 进行中 (0)")
        idx_done = md.index("## 已完成 (0)")
        idx_card = md.index(f"优化导出耗时 [T{tid} @feat/a #MR{mr_id} · 审校中]")
        self.assertTrue(idx_prog < idx_card < idx_done)

    def test_blocked_and_rejected_stay_in_place_and_free_worktree_on_reject(self) -> None:
        self._register_online_idle(self.agent_a_wt)
        run_cli(self.main_wt, "todo", "sync", "--init-board")
        added = run_cli(
            self.main_wt,
            "todo",
            "add",
            "--title",
            "调整安全联锁",
            "--branch",
            "feat/a",
            "--assign",
        )
        tid = added["task"]["id"]

        (self.agent_a_wt / "security_gate.cpp").write_text("void gate() {}\n", encoding="utf-8")
        run_git(self.agent_a_wt, "add", "security_gate.cpp")
        run_git(self.agent_a_wt, "commit", "-m", "feat: security gate")
        sub = run_cli(self.agent_a_wt, "submit", "--summary", "调整安全联锁")
        mr = sub["request"]
        self.assertEqual(mr["status"], "BLOCKED_HUMAN")

        # Main syncs dirty blocked task -> stays in 进行中 (not moved back to 待做), tagged ⚠ 待人工裁决
        run_cli(self.main_wt, "todo", "sync")
        md_blocked = self.todo_path.read_text(encoding="utf-8")
        self.assertIn(f"- [ ] 调整安全联锁 [T{tid} @feat/a #MR{mr['id']} ⚠ 待人工裁决]", md_blocked)
        idx_prog = md_blocked.index("## 进行中")
        idx_rev = md_blocked.index("## 审校中")
        self.assertTrue(idx_prog < md_blocked.index("调整安全联锁") < idx_rev)

        # While blocked, feat/a must NOT be dispatchable
        st_blocked = run_cli(self.main_wt, "todo", "status")
        peer_a = next(p for p in st_blocked["peers"] if p["branch"] == "feat/a")
        self.assertFalse(peer_a["dispatchable"])

        # Human rejects MR -> stays in place with ✕ 已驳回, does NOT move back to 待做, frees worktree!
        run_cli(self.main_wt, "reject", "--id", str(mr["id"]), "--note", "方案取消")
        md_rejected = self.todo_path.read_text(encoding="utf-8")
        self.assertIn(f"- [ ] 调整安全联锁 [T{tid} @feat/a #MR{mr['id']} ✕ 已驳回]", md_rejected)
        idx_todo_r = md_rejected.index("## 待做")
        idx_prog_r = md_rejected.index("## 进行中")
        self.assertNotIn("调整安全联锁", md_rejected[idx_todo_r:idx_prog_r])

        st_after_rej = run_cli(self.main_wt, "todo", "status")
        peer_a_after = next(p for p in st_after_rej["peers"] if p["branch"] == "feat/a")
        self.assertTrue(peer_a_after["dispatchable"])
        self.assertEqual(peer_a_after["ineligible_reason"], "")

    def test_human_drag_to_done_and_delete_card_detaches_without_recreating(self) -> None:
        self._register_online_idle(self.agent_a_wt)
        self._register_online_idle(self.agent_b_wt)
        run_cli(self.main_wt, "todo", "sync", "--init-board")

        t1 = run_cli(self.main_wt, "todo", "add", "--title", "任务一", "--branch", "feat/a", "--assign")["task"]["id"]
        t2 = run_cli(self.main_wt, "todo", "add", "--title", "任务二", "--branch", "feat/b", "--assign")["task"]["id"]

        # Human manually moves T1 to 已完成 with [x] and deletes T2 completely
        manual_md = (
            "# TODO\n\n"
            "## 待做\n\n"
            "## 进行中\n\n"
            "## 审校中\n\n"
            "## 已完成\n"
            f"- [x] 任务一 [T{t1} @feat/a]\n"
        )
        self.todo_path.write_text(manual_md, encoding="utf-8")

        run_cli(self.main_wt, "todo", "sync")
        st = run_cli(self.main_wt, "todo", "status")
        tasks_by_id = {t["id"]: t for t in st["tasks"]}
        self.assertEqual(tasks_by_id[t1]["status"], "DONE")
        self.assertEqual(tasks_by_id[t2]["status"], "CANCELLED")

        # Deleted card T2 must NEVER be recreated
        md_after = self.todo_path.read_text(encoding="utf-8")
        self.assertNotIn("任务二", md_after)
        self.assertIn(f"- [x] 任务一 [T{t1} @feat/a]", md_after)

        # Both worktrees should now be freed and dispatchable
        peers = {p["branch"]: p for p in st["peers"]}
        self.assertTrue(peers["feat/a"]["dispatchable"])
        self.assertTrue(peers["feat/b"]["dispatchable"])

    def test_dispatch_requires_bound_heartbeat_and_tracks_original_worktree(self) -> None:
        beat = ("heartbeat", "--pid", str(os.getpid()), "--session-id", self.agent_a_wt.name)
        dispatch = ("todo", "add", "--title=保留原任务", "--assign", "--branch=feat/a")
        self.assertFalse(run_cli(self.agent_a_wt, *beat)["updated"])
        self.assertFalse(run_cli(self.main_wt, *dispatch, expect_ok=False)["ok"])
        self._register_online_idle(self.agent_a_wt)
        conn = sqlite3.connect(self.db_path)
        try:
            with conn:
                conn.execute("UPDATE peers SET session_id = 'stale' WHERE branch = 'feat/a'")
        finally:
            conn.close()
        self.assertFalse(run_cli(self.main_wt, *dispatch, expect_ok=False)["ok"])
        self.assertFalse(self.todo_path.exists())
        for command in (("status",), ("todo", "status")):
            st = run_cli(self.agent_b_wt, *command, "--readonly")
            peer = next(p for p in st["peers"] if p["branch"] == "feat/a")
            self.assertEqual(peer["session_id"], self.agent_a_wt.name)
            self.assertFalse(peer["dispatchable"])
            self.assertFalse(peer["online"])
            self.assertIsNone(peer["omp_pid"])
            self.assertEqual(peer["agent_state"], "offline")
        run_cli(self.agent_a_wt, *beat)
        task = run_cli(self.main_wt, *dispatch)["task"]
        run_cli(self.agent_a_wt, *beat, "--state=offline")
        rework = run_cli(self.main_wt, "rework", "--branch=feat/a", "--feedback=返工")
        self.assertIsNone(rework["dev_omp_pid"])
        mr_id = rework["request"]["id"]
        for command in (("status",), ("todo", "status")):
            st = run_cli(self.agent_b_wt, *command, "--readonly")
            peer = next(p for p in st["peers"] if p["branch"] == "feat/a")
            self.assertEqual(peer["session_id"], self.agent_a_wt.name)
            self.assertIn("离线", peer["ineligible_reason"])
            self.assertEqual(peer["active_task_id"], task["id"])
            self.assertEqual(peer["active_task_title"], task["title"])
            self.assertEqual(peer["active_mr_id"], mr_id)
        run_git(self.agent_a_wt, "switch", "-c", "feat/another")
        run_git(self.agent_b_wt, "switch", "feat/a")
        run_cli(self.agent_a_wt, *beat)
        self._register_online_idle(self.agent_b_wt)
        peers = {p["branch"]: p for p in run_cli(self.main_wt, "todo", "status")["peers"]}
        self.assertEqual(peers["feat/another"]["active_task_id"], task["id"])
        self.assertEqual(peers["feat/another"]["active_mr_id"], mr_id)
        self.assertFalse(peers["feat/another"]["dispatchable"])
        self.assertNotIn("active_task_id", peers["feat/a"])
        self.assertNotIn("active_mr_id", peers["feat/a"])
        self.assertFalse(peers["feat/a"]["dispatchable"])
        self.assertEqual(run_cli(self.agent_b_wt, "consume-wakes", "--role=dev", "--branch=feat/a",
                                 "--pid", str(os.getpid()), "--session-id", self.agent_b_wt.name)["signals"], [])

    def test_eligibility_blocks_untracked_files_and_pending_mr(self) -> None:
        run_cli(self.main_wt, "todo", "sync", "--init-board")
        t1 = run_cli(self.main_wt, "todo", "add", "--title", "测试准入")["task"]["id"]

        # Initially both dev worktrees are offline -> ineligible
        st0 = run_cli(self.main_wt, "todo", "status")
        peers0 = {p["branch"]: p for p in st0["peers"]}
        self.assertFalse(peers0["main"]["dispatchable"])
        self.assertFalse(peers0["feat/a"]["dispatchable"])
        self.assertIn("未绑定", peers0["feat/a"]["ineligible_reason"])

        # Working state -> ineligible
        run_cli(self.agent_a_wt, "heartbeat", "--join", "--session-id", self.agent_a_wt.name,
                "--pid", str(os.getpid()), "--state", "working")
        st1 = run_cli(self.main_wt, "todo", "status")
        peers1 = {p["branch"]: p for p in st1["peers"]}
        self.assertFalse(peers1["feat/a"]["dispatchable"])
        self.assertIn("忙碌", peers1["feat/a"]["ineligible_reason"])

        # Idle + untracked file -> MUST be ineligible!
        self._register_online_idle(self.agent_a_wt)
        untracked = self.agent_a_wt / "draft_scratch.txt"
        untracked.write_text("wip\n", encoding="utf-8")
        st2 = run_cli(self.main_wt, "todo", "status")
        peers2 = {p["branch"]: p for p in st2["peers"]}
        self.assertFalse(peers2["feat/a"]["dispatchable"])
        self.assertTrue(peers2["feat/a"]["ineligible_reason"])

        bad_assign = run_cli(
            self.main_wt, "todo", "assign", "--id", str(t1), "--branch", "feat/a", expect_ok=False
        )
        self.assertFalse(bad_assign["ok"])

        # Remove untracked file -> clean & idle -> dispatchable!
        untracked.unlink()
        st3 = run_cli(self.main_wt, "todo", "status")
        peers3 = {p["branch"]: p for p in st3["peers"]}
        self.assertTrue(peers3["feat/a"]["dispatchable"])
        self.assertEqual(peers3["feat/a"]["ineligible_reason"], "")

        # Pending MR (QUEUED) on feat/b -> ineligible even when clean & idle
        self._register_online_idle(self.agent_b_wt)
        (self.agent_b_wt / "b.cpp").write_text("int b() { return 1; }\n", encoding="utf-8")
        run_git(self.agent_b_wt, "add", "b.cpp")
        run_git(self.agent_b_wt, "commit", "-m", "feat: b")
        run_cli(self.agent_b_wt, "submit", "--summary", "pending mr")

        st4 = run_cli(self.main_wt, "todo", "status")
        peers4 = {p["branch"]: p for p in st4["peers"]}
        self.assertFalse(peers4["feat/b"]["dispatchable"])
        self.assertIn("MR", peers4["feat/b"]["ineligible_reason"])

        # Single-writer enforcement: dev branch cannot execute todo write commands
        for bad_args in (
            ("todo", "add", "--title", "illegal"),
            ("todo", "assign", "--id", str(t1), "--branch", "feat/a"),
            ("todo", "unbind", "--id", str(t1)),
            ("todo", "auto", "--on"),
            ("todo", "sync"),
        ):
            res = run_cli(self.agent_a_wt, *bad_args, expect_ok=False)
            self.assertFalse(res["ok"], f"dev branch should fail for {bad_args}")

        # Read-only todo status works from dev branch
        dev_st = run_cli(self.agent_a_wt, "todo", "status", cwd_after=True)
        self.assertTrue(dev_st["ok"])
        self.assertTrue(dev_st["exists"])

    def test_concurrent_edit_retry_and_crlf_preservation(self) -> None:
        import todo_board

        crlf_content = "# TODO\r\n\r\n## 待做\r\n- [ ] 已有任务\r\n  - 缩进子项\r\n\r\n## 进行中\r\n\r\n## 已完成\r\n"
        self.todo_path.write_bytes(crlf_content.encode("utf-8"))

        # 1. Single concurrent external edit before replace -> retry once, merge both, preserve CRLF
        edited_once = {"done": False}

        def edit_once_hook(path: Path) -> None:
            if not edited_once["done"]:
                edited_once["done"] = True
                cur = path.read_bytes().decode("utf-8")
                updated = cur.replace("- [ ] 已有任务\r\n", "- [ ] 已有任务\r\n- [ ] 人工并发新增\r\n")
                path.write_bytes(updated.encode("utf-8"))

        with mock.patch.object(todo_board, "_pre_replace_hook", side_effect=edit_once_hook):
            res = todo_board.cmd_todo_add(str(self.main_wt), "系统新增任务", body="  - 系统子项")
            self.assertTrue(res["ok"])

        raw_after = self.todo_path.read_bytes()
        self.assertIn(b"\r\n", raw_after)
        self.assertNotIn(b"\n\n", raw_after.replace(b"\r\n", b""))
        decoded = raw_after.decode("utf-8")
        self.assertIn("人工并发新增", decoded)
        self.assertIn("系统新增任务", decoded)
        self.assertIn("  - 系统子项", decoded)

        # 2. Continuous concurrent edits (exhausts retry) -> safe error, human edit preserved
        counter = {"n": 0}

        def edit_every_time_hook(path: Path) -> None:
            counter["n"] += 1
            cur = path.read_bytes().decode("utf-8")
            updated = cur + f"- [ ] 人类编辑{counter['n']}\r\n"
            path.write_bytes(updated.encode("utf-8"))

        with mock.patch.object(todo_board, "_pre_replace_hook", side_effect=edit_every_time_hook):
            with self.assertRaises(RuntimeError) as ctx:
                todo_board.cmd_todo_add(str(self.main_wt), "冲突任务")
            self.assertIn("并发", str(ctx.exception))

        final_text = self.todo_path.read_bytes().decode("utf-8")
        self.assertIn("人类编辑2", final_text)
        self.assertNotIn("冲突任务", final_text)

    def test_todo_unbind_requeue_and_status_payload(self) -> None:
        self._register_online_idle(self.agent_a_wt)
        run_cli(self.main_wt, "todo", "sync", "--init-board")

        added = run_cli(
            self.main_wt,
            "todo",
            "add",
            "--title",
            "可解绑任务",
            "--branch",
            "feat/a",
            "--assign",
        )
        tid = added["task"]["id"]

        # Unbind with --requeue-board -> moves back to 待做 with [T<id>] and clears @feat/a
        ub = run_cli(
            self.main_wt,
            "todo",
            "unbind",
            "--id",
            str(tid),
            "--requeue-board",
            "--note",
            "改派其他分支",
            cwd_after=True,
        )
        self.assertEqual(ub["task"]["status"], "PENDING")
        self.assertEqual(ub["task"]["assigned_branch"], "")
        md = self.todo_path.read_text(encoding="utf-8")
        self.assertIn(f"- [ ] 可解绑任务 [T{tid}]", md)
        self.assertNotIn("@feat/a", md)
        self.assertTrue(md.index("## 待做") < md.index("可解绑任务") < md.index("## 进行中"))

        # Toggle auto dispatch with cooldown
        auto_on = run_cli(self.main_wt, "todo", "auto", "--on", "--cooldown", "15", cwd_after=True)
        self.assertTrue(auto_on["auto_dispatch"])
        self.assertEqual(auto_on["cooldown_sec"], 15)

        # Verify locked cross-layer status JSON contract
        st = run_cli(self.main_wt, "status")
        self.assertIn("todo", st)
        todo = st["todo"]
        for key in (
            "exists",
            "todo_file",
            "tracked_warning",
            "auto_dispatch",
            "cooldown_sec",
            "counts",
            "tasks",
            "untracked_cards",
            "eligible_worktrees",
        ):
            self.assertIn(key, todo)
        self.assertTrue(todo["exists"])
        self.assertEqual(todo["todo_file"], "TODO.md")
        self.assertTrue(todo["auto_dispatch"])
        self.assertEqual(todo["cooldown_sec"], 15)
        for ck in ("pending", "in_progress", "in_review", "blocked", "done", "untracked"):
            self.assertIn(ck, todo["counts"])
        self.assertEqual(todo["counts"]["pending"], 1)
        self.assertEqual(len(todo["eligible_worktrees"]), 1)
        ew = todo["eligible_worktrees"][0]
        for ek in ("worktree_key", "worktree_path", "branch", "omp_pid", "head_sha", "short_sha"):
            self.assertIn(ek, ew)
        self.assertEqual(ew["branch"], "feat/a")

        for peer in st["peers"]:
            self.assertIn("dispatchable", peer)
            self.assertIn("ineligible_reason", peer)
            if peer["dispatchable"]:
                self.assertEqual(peer["ineligible_reason"], "")

        # Verify unbind without --requeue-board detaches card in place
        run_cli(self.main_wt, "todo", "assign", "--id", str(tid), "--branch", "feat/a")
        ub2 = run_cli(self.main_wt, "todo", "unbind", "--id", str(tid))
        self.assertEqual(ub2["task"]["status"], "CANCELLED")
        md2 = self.todo_path.read_text(encoding="utf-8")
        self.assertIn("- [ ] 可解绑任务", md2)
        self.assertNotIn(f"[T{tid}", md2)

    def test_nonfatal_flush_failure_preserves_merged_and_recovers_on_sync(self) -> None:
        self._register_online_idle(self.agent_a_wt)
        run_cli(self.main_wt, "todo", "sync", "--init-board")
        t1 = run_cli(
            self.main_wt,
            "todo",
            "add",
            "--title",
            "非致命刷盘测试",
            "--branch",
            "feat/a",
            "--assign",
        )["task"]["id"]

        (self.agent_a_wt / "nf.cpp").write_text("int nf() { return 1; }\n", encoding="utf-8")
        run_git(self.agent_a_wt, "add", "nf.cpp")
        run_git(self.agent_a_wt, "commit", "-m", "feat: nf")
        sub = run_cli(self.agent_a_wt, "submit", "--summary", "nf")
        mr_id = sub["request"]["id"]

        run_cli(self.main_wt, "claim")
        run_cli(self.main_wt, "verdict", "--id", str(mr_id), "--verdict", "approved")
        run_cli(self.main_wt, "begin-merge", "--id", str(mr_id))

        # Stage the board to block the flush without advancing the commit being verified.
        merged_head = run_git(self.main_wt, "rev-parse", "HEAD")
        run_git(self.main_wt, "add", "-f", "TODO.md")

        fv = run_cli(self.main_wt, "finish-verify", "--id", str(mr_id), "--passed", "1", "--log", "ok")
        self.assertTrue(fv["ok"])
        self.assertEqual(fv["request"]["status"], "MERGED")
        self.assertEqual(fv["request"]["merged_sha"], merged_head)
        self.assertIn("todo_sync_warning", fv)
        self.assertTrue(fv["todo_sync_warning"])

        # board_dirty must remain 1
        conn = sqlite3.connect(self.db_path)
        try:
            dirty = conn.execute("SELECT board_dirty, status FROM todo_tasks WHERE id = ?", (t1,)).fetchone()
            self.assertEqual(dirty, (1, "DONE"))
        finally:
            conn.close()

        # Untrack TODO.md and sync -> recovers cleanly and clears board_dirty
        run_git(self.main_wt, "rm", "--cached", "TODO.md")
        run_cli(self.main_wt, "todo", "sync")
        self.assertIn(f"- [x] 非致命刷盘测试 [T{t1} @feat/a #MR{mr_id}]", self.todo_path.read_text(encoding="utf-8"))
        conn = sqlite3.connect(self.db_path)
        try:
            dirty2 = conn.execute("SELECT board_dirty FROM todo_tasks WHERE id = ?", (t1,)).fetchone()
            self.assertEqual(dirty2[0], 0)
        finally:
            conn.close()

    def test_bug_regressions_superseded_rejected_same_sha_leading_dash_and_unicode_spaces(self) -> None:
        self._register_online_idle(self.agent_a_wt)
        self._register_online_idle(self.agent_b_wt)
        run_cli(self.main_wt, "todo", "sync", "--init-board")

        # 1) --title=--leading-dash and --body=-fix via --opt=val syntax
        dash_task = run_cli(
            self.main_wt,
            "todo",
            "add",
            "--title=--leading-dash",
            "--body=-fix",
        )
        self.assertEqual(dash_task["task"]["title"], "--leading-dash")
        self.assertEqual(dash_task["task"]["body"], "-fix")
        md_dash = self.todo_path.read_text(encoding="utf-8")
        self.assertIn(f"- [ ] --leading-dash [T{dash_task['task']['id']}]", md_dash)
        self.assertIn("  -fix", md_dash)

        # 2) Assign a task to feat/a -> submit -> changes_requested -> same SHA duplicate=True -> rework resubmit sets board_dirty=1 + SUPERSEDED guard
        task_a = run_cli(
            self.main_wt,
            "todo",
            "add",
            "--title=回归验证任务A",
            "--branch=feat/a",
            "--assign",
        )["task"]
        tid_a = task_a["id"]

        (self.agent_a_wt / "reg_a.cpp").write_text("int a() { return 1; }\n", encoding="utf-8")
        run_git(self.agent_a_wt, "add", "reg_a.cpp")
        run_git(self.agent_a_wt, "commit", "-m", "feat: reg a r1")
        sub1 = run_cli(self.agent_a_wt, "submit", "--summary", "r1")
        mr1 = sub1["request"]["id"]
        self.assertFalse(sub1["duplicate"])

        run_cli(self.main_wt, "claim")
        run_cli(self.main_wt, "verdict", "--id", str(mr1), "--verdict", "changes_requested", "--feedback", "need fix")
        # Flush board on main so board_dirty resets to 0
        run_cli(self.main_wt, "todo", "sync")
        todo_before_resubmit = self.todo_path.read_text(encoding="utf-8")

        # Same SHA resubmit while CHANGES_REQUESTED must return duplicate=True and not increment round
        dup = run_cli(self.agent_a_wt, "submit", "--summary", "same sha retry")
        self.assertTrue(dup["duplicate"])
        self.assertEqual(dup["request"]["id"], mr1)
        self.assertEqual(dup["request"]["round"], 1)

        # New commit on feat/a -> supersedes mr1, links mr2, sets board_dirty=1 WITHOUT touching TODO.md
        (self.agent_a_wt / "reg_a.cpp").write_text("int a() { return 2; }\n", encoding="utf-8")
        run_git(self.agent_a_wt, "add", "reg_a.cpp")
        run_git(self.agent_a_wt, "commit", "-m", "feat: reg a r2")
        sub2 = run_cli(self.agent_a_wt, "submit", "--summary", "r2")
        mr2 = sub2["request"]["id"]
        self.assertFalse(sub2["duplicate"])
        self.assertEqual(sub2["request"]["round"], 2)
        self.assertEqual(self.todo_path.read_text(encoding="utf-8"), todo_before_resubmit)

        conn = sqlite3.connect(self.db_path)
        try:
            row_a = conn.execute(
                "SELECT merge_request_id, board_dirty FROM todo_tasks WHERE id = ?",
                (tid_a,),
            ).fetchone()
            self.assertEqual(row_a, (mr2, 1))
            mr1_st = conn.execute("SELECT status FROM merge_requests WHERE id = ?", (mr1,)).fetchone()[0]
            self.assertEqual(mr1_st, "SUPERSEDED")
        finally:
            conn.close()

        # SUPERSEDED must block both reject and requeue
        rej_sup = run_cli(self.main_wt, "reject", "--id", str(mr1), expect_ok=False)
        self.assertFalse(rej_sup["ok"])
        self.assertIn("SUPERSEDED", rej_sup["error"])

        req_sup = run_cli(self.main_wt, "requeue", "--id", str(mr1), expect_ok=False)
        self.assertFalse(req_sup["ok"])
        self.assertIn("SUPERSEDED", req_sup["error"])

        # Ensure mr1 stayed SUPERSEDED and task_a was untouched
        conn = sqlite3.connect(self.db_path)
        try:
            self.assertEqual(conn.execute("SELECT status FROM merge_requests WHERE id = ?", (mr1,)).fetchone()[0], "SUPERSEDED")
            self.assertEqual(conn.execute("SELECT status FROM todo_tasks WHERE id = ?", (tid_a,)).fetchone()[0], "IN_PROGRESS")
        finally:
            conn.close()

        # 3) REJECTED todo_task must NOT be resurrected when its MR is requeued
        task_b = run_cli(
            self.main_wt,
            "todo",
            "add",
            "--title=驳回防复活任务B",
            "--branch=feat/b",
            "--assign",
        )["task"]
        tid_b = task_b["id"]

        (self.agent_b_wt / "reg_b.cpp").write_text("int b() { return 1; }\n", encoding="utf-8")
        run_git(self.agent_b_wt, "add", "reg_b.cpp")
        run_git(self.agent_b_wt, "commit", "-m", "feat: reg b")
        mr_b = run_cli(self.agent_b_wt, "submit", "--summary", "b1")["request"]["id"]

        # Task A must still open the exact resubmitted range when only B fits on the MR page.
        limited = run_cli(self.main_wt, "status", "--limit=1")
        self.assertEqual([r["id"] for r in limited["requests"]], [mr_b])
        linked = next(t for t in limited["todo"]["tasks"] if t["id"] == tid_a)["merge_request"]
        self.assertEqual(linked["id"], mr2)
        self.assertEqual(linked["source_worktree"], sub2["request"]["source_worktree"])
        diff = run_cli(self.main_wt, "diff", f"--base={linked['base_sha']}", f"--head={linked['head_sha']}")
        self.assertEqual(diff["selected_file"], "reg_a.cpp")
        self.assertIn("+int a() { return 2; }", diff["patch"])

        run_cli(self.main_wt, "reject", "--id", str(mr_b), "--note", "方案废弃")
        conn = sqlite3.connect(self.db_path)
        try:
            self.assertEqual(conn.execute("SELECT status FROM todo_tasks WHERE id = ?", (tid_b,)).fetchone()[0], "REJECTED")
        finally:
            conn.close()

        # Requeue the rejected MR -> MR becomes QUEUED, but REJECTED task MUST stay REJECTED
        run_cli(self.main_wt, "requeue", "--id", str(mr_b), "--note", "仅重审代码")
        conn = sqlite3.connect(self.db_path)
        try:
            self.assertEqual(conn.execute("SELECT status FROM todo_tasks WHERE id = ?", (tid_b,)).fetchone()[0], "REJECTED")
        finally:
            conn.close()

        # 4) Worktrees with spaces + Chinese directory names pass full todo CLI flow
        uni_root = Path(self._tmp.name) / "中文 空间 仓库"
        uni_main = uni_root / "主分支 工作树"
        uni_dev = uni_root / "开发 工作树 一号"
        uni_main.mkdir(parents=True)
        run_git(uni_main, "init", "-b", "main")
        run_git(uni_main, "config", "user.name", "Test Engineer")
        run_git(uni_main, "config", "user.email", "engineer@example.com")
        run_git(uni_main, "config", "core.autocrlf", "false")
        (uni_main / "main.cpp").write_text("int main() { return 0; }\n", encoding="utf-8")
        run_git(uni_main, "add", "main.cpp")
        run_git(uni_main, "commit", "-m", "init unicode repo")
        run_git(uni_main, "worktree", "add", "-b", "feat/中文分支", str(uni_dev), "main")

        run_cli(uni_main, "init")
        self._register_online_idle(uni_dev)
        run_cli(uni_main, "todo", "sync", "--init-board")
        u_add = run_cli(
            uni_main,
            "todo",
            "add",
            "--title=中文目录任务",
            "--body=支持空格与中文路径",
            "--branch=feat/中文分支",
            "--assign",
        )
        u_tid = u_add["task"]["id"]
        self.assertEqual(u_add["task"]["status"], "IN_PROGRESS")

        u_st = run_cli(uni_main, "todo", "status")
        self.assertTrue(u_st["ok"])
        self.assertEqual(u_st["counts"]["in_progress"], 1)

        (uni_dev / "模块.cpp").write_text("int mod() { return 1; }\n", encoding="utf-8")
        run_git(uni_dev, "add", "模块.cpp")
        run_git(uni_dev, "commit", "-m", "feat: unicode path module")
        u_mr = run_cli(uni_dev, "submit", "--summary=中文提交")["request"]["id"]

        run_cli(uni_main, "claim")
        run_cli(uni_main, "verdict", "--id", str(u_mr), "--verdict", "approved")
        u_bm = run_cli(uni_main, "begin-merge", "--id", str(u_mr), "--finalize-if-no-verify")
        self.assertEqual(u_bm["request"]["status"], "MERGED")
        uni_md = (uni_main / "TODO.md").read_text(encoding="utf-8")
        self.assertIn(f"- [x] 中文目录任务 [T{u_tid} @feat/中文分支 #MR{u_mr}]", uni_md)

    def test_stale_card_line_cannot_assign_a_different_task(self) -> None:
        self._register_online_idle(self.agent_a_wt)
        self._register_online_idle(self.agent_b_wt)
        self.todo_path.write_text("## Todo\n- [ ] A\n- [ ] B\n- [ ] C\n\n## Doing\n", encoding="utf-8")
        a, b, _ = run_cli(self.main_wt, "todo", "status")["untracked_cards"]
        run_cli(self.main_wt, "todo", "assign", "--branch=feat/a", "--card-line", str(a["line_no"]),
                "--card-fingerprint", a["fingerprint"])
        before = self.todo_path.read_bytes()
        for extra in ([], ["--card-fingerprint", b["fingerprint"]]):
            result = run_cli(self.main_wt, "todo", "assign", "--branch=feat/b", "--card-line", str(b["line_no"]),
                             *extra, expect_ok=False)
            self.assertFalse(result["ok"])
            self.assertIn("指纹", result["error"])
            self.assertEqual(self.todo_path.read_bytes(), before)
        self.assertEqual(run_cli(self.agent_b_wt, "consume-wakes", "--role=dev", "--branch=feat/b",
                                 "--pid", str(os.getpid()), "--session-id", self.agent_b_wt.name)["signals"], [])
        current = run_cli(self.main_wt, "todo", "status")["untracked_cards"][0]
        assigned = run_cli(self.main_wt, "todo", "assign", "--branch=feat/b", "--card-line", str(current["line_no"]),
                           "--card-fingerprint", current["fingerprint"])
        self.assertEqual(assigned["task"]["title"], "B")

    def test_unbind_revokes_wake_and_old_mr_cannot_reject_reassigned_task(self) -> None:
        self._register_online_idle(self.agent_a_wt)
        self._register_online_idle(self.agent_b_wt)
        tid = str(run_cli(self.main_wt, "todo", "add", "--title=change", "--branch=feat/a", "--assign")["task"]["id"])
        run_cli(self.main_wt, "todo", "unbind", "--id", tid, "--requeue-board")
        self.assertEqual(run_cli(self.agent_a_wt, "consume-wakes", "--role=dev", "--branch=feat/a",
                                 "--pid", str(os.getpid()), "--session-id", self.agent_a_wt.name)["signals"], [])
        run_cli(self.main_wt, "todo", "assign", "--id", tid, "--branch=feat/a")
        mr = run_cli(self.main_wt, "rework", "--branch=feat/a", "--feedback=review")["request"]
        self.assertEqual(mr["todo_task_id"], int(tid))
        run_cli(self.main_wt, "todo", "unbind", "--id", tid, "--requeue-board")
        run_cli(self.main_wt, "todo", "assign", "--id", tid, "--branch=feat/b")
        old = run_cli(self.main_wt, "reject", "--id", str(mr["id"]))["request"]
        self.assertIsNone(old["todo_task_id"])
        task = run_cli(self.main_wt, "todo", "status")["tasks"][0]
        self.assertEqual((task["status"], task["assigned_branch"], task["merge_request_id"]), ("IN_PROGRESS", "feat/b", None))

    def test_manual_completion_wins_over_pending_mr_flush(self) -> None:
        self._register_online_idle(self.agent_a_wt)
        tid = run_cli(self.main_wt, "todo", "add", "--title=done", "--branch=feat/a", "--assign")["task"]["id"]
        run_git(self.agent_a_wt, "commit", "--allow-empty", "-m", "task ready")
        run_cli(self.agent_a_wt, "submit")
        checked = self.todo_path.read_bytes().replace(b"[ ]", b"[x]")
        self.todo_path.write_bytes(checked)
        result = run_cli(self.main_wt, "todo", "sync")
        self.assertEqual(result["sync"]["human_done"], [tid])
        self.assertEqual(result["tasks"][0]["status"], "DONE")
        self.assertFalse(result["tasks"][0]["board_dirty"])
        self.assertEqual(self.todo_path.read_bytes(), checked)

    def test_assign_defensive_id_and_card_line_combinations(self) -> None:
        self._register_online_idle(self.agent_a_wt)
        self._register_online_idle(self.agent_b_wt)
        run_cli(self.main_wt, "todo", "sync", "--init-board")

        # Create two PENDING tracked tasks + two untracked hand-written cards
        t1 = run_cli(self.main_wt, "todo", "add", "--title=已入库任务一")["task"]["id"]
        t2 = run_cli(self.main_wt, "todo", "add", "--title=已入库任务二")["task"]["id"]
        board_text = self.todo_path.read_text(encoding="utf-8")
        board_text = board_text.replace(
            "## 待做\n",
            "## 待做\n- [ ] 手填卡片甲\n- [ ] 手填卡片乙\n",
            1,
        )
        self.todo_path.write_text(board_text, encoding="utf-8")

        def line_of(substr: str) -> int:
            for idx, ln in enumerate(self.todo_path.read_text(encoding="utf-8").splitlines(), start=1):
                if substr in ln:
                    return idx
            raise AssertionError(f"missing {substr}")

        # 1) task_id=0 + card_line=N -> ignores task_id=0 and assigns untracked hand-written card
        ln_a = line_of("手填卡片甲")
        card_a = run_cli(self.main_wt, "todo", "status")["untracked_cards"][0]
        res_zero_id = run_cli(
            self.main_wt,
            "todo",
            "assign",
            "--id=0",
            f"--card-line={ln_a}",
            "--card-fingerprint", card_a["fingerprint"],
            "--branch=feat/a",
        )
        self.assertTrue(res_zero_id["ok"])
        self.assertEqual(res_zero_id["task"]["title"], "手填卡片甲")
        self.assertEqual(res_zero_id["task"]["assigned_branch"], "feat/a")
        run_cli(self.main_wt, "todo", "unbind", f"--id={res_zero_id['task']['id']}", "--note=release")

        # 2) task_id=t1 + card_line=0 -> ignores card_line=0 and assigns tracked task t1
        res_zero_line = run_cli(
            self.main_wt,
            "todo",
            "assign",
            f"--id={t1}",
            "--card-line=0",
            "--branch=feat/a",
        )
        self.assertTrue(res_zero_line["ok"])
        self.assertEqual(res_zero_line["task"]["id"], t1)
        run_cli(self.main_wt, "todo", "unbind", f"--id={t1}", "--requeue-board", "--note=requeue")

        # 3) Both positive pointing to SAME card (id=t1, card_line=line_of([T1])) -> succeeds seamlessly
        ln_t1 = line_of(f"[T{t1}]")
        res_same = run_cli(
            self.main_wt,
            "todo",
            "assign",
            f"--id={t1}",
            f"--card-line={ln_t1}",
            "--branch=feat/a",
        )
        self.assertTrue(res_same["ok"])
        self.assertEqual(res_same["task"]["id"], t1)

        # 4) Both positive pointing to CONFLICTING cards -> fails with clear error
        ln_t2 = line_of(f"[T{t2}]")
        ln_b = line_of("手填卡片乙")
        bad_mismatch_id = run_cli(
            self.main_wt,
            "todo",
            "assign",
            f"--id={t1}",
            f"--card-line={ln_t2}",
            "--branch=feat/b",
            expect_ok=False,
        )
        self.assertFalse(bad_mismatch_id["ok"])
        self.assertIn("不一致", bad_mismatch_id["error"])

        bad_mismatch_untracked = run_cli(
            self.main_wt,
            "todo",
            "assign",
            f"--id={t2}",
            f"--card-line={ln_b}",
            "--branch=feat/b",
            expect_ok=False,
        )
        self.assertFalse(bad_mismatch_untracked["ok"])
        self.assertIn("不一致", bad_mismatch_untracked["error"])

        # 5) Both empty or both <= 0 -> fails with clear error
        bad_both_zero = run_cli(
            self.main_wt,
            "todo",
            "assign",
            "--id=0",
            "--card-line=0",
            "--branch=feat/b",
            expect_ok=False,
        )
        self.assertFalse(bad_both_zero["ok"])
        self.assertIn("正整数", bad_both_zero["error"])

        bad_both_none = run_cli(
            self.main_wt,
            "todo",
            "assign",
            "--branch=feat/b",
            expect_ok=False,
        )
        self.assertFalse(bad_both_none["ok"])
        self.assertIn("正整数", bad_both_none["error"])


if __name__ == "__main__":
    unittest.main()
