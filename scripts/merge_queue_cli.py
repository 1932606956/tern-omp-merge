#!/usr/bin/env python3
"""
OMP + Tern 多 Worktree 串行审校与合入队列引擎 (SQLite WAL, Schema v2).

零第三方依赖（仅使用 Python 3.10+ 标准库），与 omp-extension/store.ts 共享完全一致的
<git-common-dir>/omp-merge-queue/queue.sqlite 表结构与事务协议。
"""

from __future__ import annotations

import argparse
import ctypes
import fnmatch
import json
import os
import sqlite3
import subprocess
import sys
import time
from pathlib import Path
from typing import Any
from uuid import UUID, uuid4

_NO_WINDOW = subprocess.CREATE_NO_WINDOW if os.name == "nt" else 0
_SCRIPT_DIR = os.path.dirname(os.path.abspath(__file__))
if _SCRIPT_DIR not in sys.path:
    sys.path.insert(0, _SCRIPT_DIR)
if __name__ == "__main__":
    sys.modules.setdefault("merge_queue_cli", sys.modules[__name__])


def _load_todo_board():
    import todo_board

    return todo_board


def _attach_nonfatal_todo_flush(cwd: str, result: dict[str, Any]) -> dict[str, Any]:
    warning = _load_todo_board().try_flush_board_nonfatal(cwd)
    if warning:
        result["todo_sync_warning"] = warning
    return result

SCHEMA_VERSION = "2"
EMPTY_TREE_OID = "4b825dc642cb6eb9a060e54bf8d69288fbee4904"
DEFAULT_TODO_FILE = "TODO.md"
DEFAULT_TODO_COOLDOWN_SEC = 20
DEFAULT_STALE_LOCK_TTL_SEC = 1800
DEFAULT_BLOCKED_GLOBS = [
    "*security*",
    "*secrets*",
    "*auth*",
    "*safety*",
    "*interlock*",
]
ACTIVE_STATUSES = (
    "QUEUED",
    "REVIEWING",
    "CHANGES_REQUESTED",
    "BLOCKED_HUMAN",
    "APPROVED",
    "MERGING",
    "VERIFYING",
)
TERMINAL_STATUSES = ("MERGED", "SUPERSEDED", "REJECTED")
BUSY_SQL = "SELECT id, status FROM merge_requests WHERE status IN ('REVIEWING','MERGING','VERIFYING') LIMIT 1"
NEXT_SQL = (
    "SELECT * FROM merge_requests WHERE status IN ('APPROVED', 'QUEUED') "
    "ORDER BY CASE WHEN status = 'APPROVED' THEN 0 ELSE 1 END, created_at ASC, id ASC LIMIT 1"
)


def _norm_rel_path(p: str) -> str:
    raw = str(p).strip().replace("\\", "/")
    while raw.startswith("./"):
        raw = raw[2:]
    while raw.startswith("/"):
        raw = raw[1:]
    return raw


def _parse_int_meta(raw_val: str | None, default: int, min_val: int = 0) -> int:
    if raw_val is None or str(raw_val).strip() == "":
        return default
    try:
        return max(min_val, int(str(raw_val).strip()))
    except ValueError:
        return default


def now_ms() -> int:
    return int(time.time() * 1000)


def norm_path(p: str | Path) -> str:
    raw = str(p).strip().replace("\\", "/")
    while len(raw) > 1 and raw.endswith("/"):
        raw = raw[:-1]
    if len(raw) >= 2 and raw[1] == ":":
        raw = raw[0].upper() + raw[1:]
    return raw


def worktree_key(p: str | Path) -> str:
    return norm_path(p).lower()


def is_pid_alive(pid: int | None) -> bool:
    if not pid or pid <= 0:
        return False
    if os.name == "nt":
        PROCESS_QUERY_LIMITED_INFORMATION = 0x1000
        STILL_ACTIVE = 259
        kernel32 = ctypes.windll.kernel32
        handle = kernel32.OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, False, int(pid))
        if not handle:
            err = ctypes.GetLastError()
            # ERROR_ACCESS_DENIED (5) means process exists under higher privilege
            return err == 5
        try:
            exit_code = ctypes.c_ulong(0)
            ok = kernel32.GetExitCodeProcess(handle, ctypes.byref(exit_code))
            return bool(ok and exit_code.value == STILL_ACTIVE)
        finally:
            kernel32.CloseHandle(handle)
    else:
        try:
            os.kill(int(pid), 0)
            return True
        except PermissionError:
            return True
        except OSError:
            return False


def run_git(cwd: str, args: list[str], timeout: float = 15.0) -> subprocess.CompletedProcess[str]:
    env = os.environ.copy()
    env["GIT_OPTIONAL_LOCKS"] = "0"
    return subprocess.run(
        ["git", "-c", "core.quotepath=false", "-C", cwd, *args],
        creationflags=_NO_WINDOW,
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        timeout=timeout,
        env=env,
    )


def resolve_repo_paths(cwd: str) -> dict[str, Any]:
    res = run_git(
        cwd,
        ["rev-parse", "--path-format=absolute", "--show-toplevel", "--git-common-dir"],
    )
    if res.returncode != 0:
        raise RuntimeError(res.stderr.strip() or f"目录不是有效的 Git 工作树: {cwd}")
    lines = [ln.strip() for ln in res.stdout.splitlines() if ln.strip()]
    if len(lines) < 2:
        raise RuntimeError(f"无法解析 Git 路径: {cwd}")
    toplevel = norm_path(lines[0])
    common_dir = norm_path(lines[1])
    queue_dir = f"{common_dir}/omp-merge-queue"
    db_path = f"{queue_dir}/queue.sqlite"
    policy_path = f"{queue_dir}/policy.json"
    return {
        "toplevel": toplevel,
        "common_dir": common_dir,
        "queue_dir": queue_dir,
        "db_path": db_path,
        "policy_path": policy_path,
    }


def list_git_worktrees(cwd: str) -> list[dict[str, Any]]:
    res = run_git(cwd, ["worktree", "list", "--porcelain"])
    if res.returncode != 0:
        return []
    items: list[dict[str, Any]] = []
    cur: dict[str, Any] = {}
    for line in res.stdout.splitlines():
        if not line.strip():
            if cur.get("path"):
                items.append(cur)
            cur = {}
            continue
        if line.startswith("worktree "):
            p = norm_path(line[len("worktree ") :])
            cur["path"] = p
            cur["key"] = worktree_key(p)
        elif line.startswith("HEAD "):
            cur["head_sha"] = line[len("HEAD ") :].strip()
        elif line.startswith("branch "):
            ref = line[len("branch ") :].strip()
            if ref.startswith("refs/heads/"):
                cur["branch"] = ref[len("refs/heads/") :]
            else:
                cur["branch"] = ref
        elif line == "detached":
            cur["branch"] = "(detached)"
        elif line == "bare":
            cur["bare"] = True
    if cur.get("path"):
        items.append(cur)
    return [w for w in items if not w.get("bare")]


def _branch_head(cwd: str) -> tuple[str, str]:
    br_res = run_git(cwd, ["symbolic-ref", "--quiet", "--short", "HEAD"])
    branch = br_res.stdout.strip() if br_res.returncode == 0 else "(detached)"
    hd_res = run_git(cwd, ["rev-parse", "--verify", "HEAD"])
    return branch, hd_res.stdout.strip() if hd_res.returncode == 0 else ""


def _assert_unchanged_main(cwd: str, branch: str, head_sha: str) -> None:
    if not head_sha or _branch_head(cwd) != (branch, head_sha):
        raise RuntimeError("预检期间主分支或 HEAD 已变化，请重新核对。")


def current_branch_and_head(cwd: str) -> tuple[str, str, bool]:
    branch, head_sha = _branch_head(cwd)
    st_res = run_git(cwd, ["status", "--porcelain", "--untracked-files=no"])
    dirty = bool(st_res.stdout.strip()) if st_res.returncode == 0 else False
    return branch, head_sha, dirty


def _read_json_file(path: Path, limit: int = 1 << 20) -> Any:
    with open(path, "rb") as fh:
        raw = fh.read(limit + 1)
    if len(raw) > limit:
        raise ValueError("文件过大")
    return json.loads(raw.decode("utf-8-sig"))


def _expand_tilde(value: str, user_home: str) -> str:
    if value == "~":
        return user_home
    if value.startswith("~/") or value.startswith("~\\"):
        return os.path.join(user_home, value[2:])
    return value


def resolve_extension_config(env: Any = None) -> dict[str, Any]:
    """读取用户级可选扩展配置（OMP_MERGE_CONFIG 或 ~/.omp/omp-merge.json）。

    未配置时返回 ok=True 且 review_provider=None（零外部进程开销）。
    配置存在但非法或指定路径缺失时返回 ok=False，供上层 Fail-Closed 阻断。
    """
    env = os.environ if env is None else env
    user_home = (env.get("USERPROFILE") or "").strip() or (env.get("HOME") or "").strip() or str(Path.home())
    raw_cfg = (env.get("OMP_MERGE_CONFIG") or "").strip()
    if raw_cfg.lower() in ("off", "none", "0"):
        return {"ok": True, "review_provider": None, "tern_diff_block": "", "source": None, "reason": "", "message": ""}

    if raw_cfg:
        cfg_path = Path(_expand_tilde(raw_cfg, user_home))
        if not cfg_path.exists():
            return {
                "ok": False,
                "review_provider": None,
                "tern_diff_block": "",
                "source": str(cfg_path),
                "reason": "config_invalid",
                "message": f"OMP_MERGE_CONFIG 指定的配置文件不存在: {cfg_path}",
            }
    else:
        cfg_path = Path(user_home) / ".omp" / "omp-merge.json"
        if not cfg_path.exists():
            return {"ok": True, "review_provider": None, "tern_diff_block": "", "source": None, "reason": "", "message": ""}

    def fail(msg: str) -> dict[str, Any]:
        return {
            "ok": False,
            "review_provider": None,
            "tern_diff_block": "",
            "source": str(cfg_path),
            "reason": "config_invalid",
            "message": msg,
        }

    try:
        doc = _read_json_file(cfg_path)
    except (OSError, ValueError) as exc:
        return fail(f"无法读取配置文件 {cfg_path}: {exc}")
    if not isinstance(doc, dict):
        return fail(f"配置文件 {cfg_path} 顶层必须是 JSON 对象")
    if "schema" in doc and doc["schema"] is not None and doc["schema"] != 1:
        return fail(f"配置文件 {cfg_path} 的 schema 不受支持（仅支持 1）")

    review_provider: list[str] | None = None
    raw_prov = doc.get("review_provider")
    if raw_prov is not None:
        if isinstance(raw_prov, str):
            cmd = raw_prov.strip()
            if not cmd:
                return fail("review_provider 不能为空字符串")
            review_provider = [_expand_tilde(cmd, user_home)]
        elif isinstance(raw_prov, list):
            if not raw_prov:
                return fail("review_provider 数组不能为空")
            normalized: list[str] = []
            for item in raw_prov:
                if not isinstance(item, str) or not item.strip():
                    return fail("review_provider 数组元素必须为非空字符串")
                normalized.append(_expand_tilde(item.strip(), user_home))
            review_provider = normalized
        else:
            return fail("review_provider 必须是字符串或字符串数组")

    tern_diff_block = ""
    raw_block = doc.get("tern_diff_block")
    if raw_block is not None:
        if not isinstance(raw_block, str):
            return fail("tern_diff_block 必须是字符串")
        tern_diff_block = raw_block.strip()

    return {
        "ok": True,
        "review_provider": review_provider,
        "tern_diff_block": tern_diff_block,
        "source": str(cfg_path),
        "reason": "",
        "message": "",
    }


def build_review_plan(cwd: str, base_sha: str, head_sha: str, files: list[str] | None = None) -> dict[str, Any]:
    """生成审查命令。未配置外部审查扩展时直接使用标准 git diff；启用后失败一律 Fail-Closed 阻断。"""
    rev_range = f"{base_sha}...{head_sha}" if base_sha else head_sha
    plain: dict[str, Any] = {
        "mode": "plain",
        "cmd": f"git diff {rev_range}",
        "argv": [],
        "commits": [],
        "provider": None,
        "reason": "",
        "message": "",
    }

    def block(reason: str, message: str) -> dict[str, Any]:
        return {
            "mode": "blocked",
            "cmd": "",
            "argv": [],
            "commits": [],
            "provider": None,
            "reason": reason,
            "message": message,
        }

    cfg = resolve_extension_config(os.environ)
    if not cfg["ok"]:
        return block(
            cfg["reason"],
            f"外部审查扩展配置无效（{cfg['message']}），禁止自动提交 approved；请改用 blocked_human 交人工处理。",
        )
    if not cfg["review_provider"]:
        return plain

    try:
        top = resolve_repo_paths(cwd)["toplevel"]
    except RuntimeError:
        top = cwd

    cmd_argv = [*cfg["review_provider"], "plan", "--cwd", top, "--base", base_sha, "--head", head_sha]
    try:
        res = subprocess.run(
            cmd_argv,
            creationflags=_NO_WINDOW,
            cwd=top,
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=60.0,
        )
    except (OSError, subprocess.SubprocessError) as exc:
        return block("provider_error", f"外部审查扩展启动失败（{exc}），禁止自动提交 approved；请改用 blocked_human 交人工处理。")

    if res.returncode != 0:
        detail = (res.stderr or res.stdout or f"exit {res.returncode}").strip()
        return block("provider_error", f"外部审查扩展返回非零状态（{detail}），禁止自动提交 approved；请改用 blocked_human 交人工处理。")

    try:
        data = json.loads((res.stdout or "").lstrip("\ufeff"))
    except ValueError as exc:
        return block("provider_error", f"外部审查扩展输出无法解析为 JSON（{exc}），禁止自动提交 approved；请改用 blocked_human 交人工处理。")

    if not isinstance(data, dict) or data.get("ok") is not True:
        msg = ""
        if isinstance(data, dict):
            msg = str(data.get("error") or data.get("message") or "").strip()
        return block("provider_error", f"外部审查扩展执行失败（{msg or '未返回 ok=true'}），禁止自动提交 approved；请改用 blocked_human 交人工处理。")

    mode = data.get("mode")
    if mode not in ("plain", "custom", "blocked"):
        return block("provider_error", f"外部审查扩展返回了未知模式（{mode}），禁止自动提交 approved；请改用 blocked_human 交人工处理。")

    reason = data.get("reason") if isinstance(data.get("reason"), str) else ""
    message = data.get("message") if isinstance(data.get("message"), str) else ""
    commits = [c for c in data.get("commits", []) if isinstance(c, str)] if isinstance(data.get("commits"), list) else []
    argv_list = (
        [a for a in data.get("argv", []) if isinstance(a, list) and all(isinstance(x, str) for x in a)]
        if isinstance(data.get("argv"), list)
        else []
    )
    provider = data.get("provider") if isinstance(data.get("provider"), dict) else None
    controlled = (
        [c for c in data.get("controlled", []) if isinstance(c, str)]
        if isinstance(data.get("controlled"), list)
        else None
    )

    if mode == "blocked":
        out = {
            "mode": "blocked",
            "cmd": "",
            "argv": [],
            "commits": commits,
            "provider": provider,
            "reason": reason or "provider_blocked",
            "message": message or "外部审查扩展阻断了自动审查，请改用 blocked_human 交人工处理。",
        }
        if controlled is not None:
            out["controlled"] = controlled
        return out

    cmd_str = data.get("cmd").strip() if isinstance(data.get("cmd"), str) else ""
    if mode == "custom" and not cmd_str:
        return block("provider_error", "外部审查扩展返回 mode=custom 但缺少审查命令，禁止自动提交 approved；请改用 blocked_human 交人工处理。")

    out = {
        "mode": mode,
        "cmd": plain["cmd"] if (mode == "plain" and not cmd_str) else cmd_str,
        "argv": argv_list,
        "commits": commits,
        "provider": provider,
        "reason": reason,
        "message": message,
    }
    if controlled is not None:
        out["controlled"] = controlled
    return out


def _require_readable_review(cwd: str, row: sqlite3.Row) -> None:
    cfg = resolve_extension_config(os.environ)
    if not cfg["ok"]:
        raise RuntimeError(f"外部审查扩展配置无效（{cfg['message']}），禁止 approved；请转 blocked_human。")
    if not cfg["review_provider"]:
        return
    cmd_argv = [
        *cfg["review_provider"],
        "verify",
        "--cwd",
        cwd,
        "--base",
        str(row["base_sha"] or ""),
        "--head",
        str(row["head_sha"] or ""),
    ]
    try:
        output = subprocess.run(
            cmd_argv,
            creationflags=_NO_WINDOW,
            cwd=cwd,
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=120.0,
        )
    except (OSError, subprocess.SubprocessError) as exc:
        raise RuntimeError(f"外部审查扩展校验启动失败（{exc}），禁止 approved；请转 blocked_human。")
    data: Any = None
    try:
        data = json.loads((output.stdout or "").lstrip("\ufeff"))
    except ValueError:
        pass
    if output.returncode != 0 or not isinstance(data, dict) or data.get("ok") is not True:
        err = ""
        if isinstance(data, dict):
            err = str(data.get("error") or data.get("message") or "").strip()
        if not err:
            err = (output.stderr or "").strip()
        raise RuntimeError(err or "外部审查扩展未通过可读性核验，禁止 approved；请转 blocked_human。")


def attach_review_plan(request: dict[str, Any], cwd: str, base_sha: str, files: list[str]) -> dict[str, Any]:
    plan = build_review_plan(cwd, base_sha, request.get("head_sha") or "", files)
    request["diff_cmd"] = plan["cmd"]
    request["diff_review"] = plan
    return request


def check_merge_conflict(cwd: str, target_ref: str, head_sha: str) -> tuple[str, list[str]]:
    """只读内存三方冲突预检（不触碰工作树文件与索引，不触发 IDE 工程重载）。"""
    res = run_git(cwd, ["merge-tree", "--write-tree", "--name-only", target_ref, head_sha])
    if res.returncode == 0:
        return "clean", []
    # git merge-tree --write-tree exits with 1 on conflict; lines after tree OID list conflicted files
    lines = [ln.strip() for ln in res.stdout.splitlines() if ln.strip()]
    conflicted: list[str] = []
    for ln in lines[1:]:
        if not ln.startswith("CONFLICT ") and not ln.startswith("Auto-merging "):
            conflicted.append(ln)
    return "conflict", conflicted


def compute_changed_files(cwd: str, target_ref: str, head_sha: str) -> tuple[str, list[str]]:
    mb_res = run_git(cwd, ["merge-base", target_ref, head_sha])
    if mb_res.returncode not in (0, 1):
        raise RuntimeError(mb_res.stderr.strip() or "无法确定合入基线。")
    base_sha = mb_res.stdout.strip() if mb_res.returncode == 0 else ""
    # Include both ends of a rename; Git's quoted paths are not policy keys.
    diff = run_git(cwd, ["diff", "--name-only", "--no-renames", "-z", base_sha or EMPTY_TREE_OID, head_sha, "--"])
    if diff.returncode != 0:
        raise RuntimeError(diff.stderr.strip() or "无法校验合入文件列表。")
    return base_sha, [p.replace("\\", "/") for p in diff.stdout.split("\0") if p]


def assert_board_untouched(files: list[str], todo_file: str) -> None:
    board = _norm_rel_path(os.path.normpath(todo_file)).lower()
    for file in files:
        name = _norm_rel_path(file).lower()
        if name == board or name.startswith(board + "/") or board.startswith(name + "/"):
            raise RuntimeError(f"开发分支严禁修改或提交看板文件 {todo_file}，请移除该文件改动后重试。")


def assert_main_branch(toplevel: str, meta: dict[str, Any], action_desc: str) -> tuple[str, str, bool]:
    branch, head_sha, dirty = current_branch_and_head(toplevel)
    if branch != meta["target_branch"]:
        raise RuntimeError(f"必须在目标集成分支 {meta['target_branch']} 工作树执行{action_desc}（当前为 {branch}）。")
    return branch, head_sha, dirty


def match_sensitive_files(files: list[str], globs: list[str]) -> list[str]:
    hits: list[str] = []
    lowered_globs = [g.strip().lower() for g in globs if g.strip()]
    for f in files:
        fl = f.lower()
        base = fl.rsplit("/", 1)[-1]
        for pat in lowered_globs:
            if fnmatch.fnmatch(fl, pat) or fnmatch.fnmatch(base, pat):
                hits.append(f)
                break
    return hits


SCHEMA_SQL = """
CREATE TABLE IF NOT EXISTS queue_meta (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS peers (
    worktree_key TEXT PRIMARY KEY,
    worktree_path TEXT NOT NULL,
    branch TEXT NOT NULL,
    role TEXT NOT NULL,
    omp_pid INTEGER,
    session_id TEXT,
    tern_pane INTEGER,
    agent_state TEXT NOT NULL DEFAULT 'idle',
    head_sha TEXT,
    dirty INTEGER NOT NULL DEFAULT 0,
    updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS merge_requests (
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
    todo_task_id INTEGER,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_mr_status_created ON merge_requests(status, created_at);
CREATE INDEX IF NOT EXISTS idx_mr_branch ON merge_requests(source_branch, updated_at);

CREATE TABLE IF NOT EXISTS todo_tasks (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    title TEXT NOT NULL,
    body TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL,
    source_column TEXT NOT NULL DEFAULT 'todo',
    assigned_branch TEXT NOT NULL DEFAULT '',
    assigned_worktree TEXT NOT NULL DEFAULT '',
    merge_request_id INTEGER,
    card_fingerprint TEXT NOT NULL DEFAULT '',
    origin TEXT NOT NULL DEFAULT 'board',
    note TEXT NOT NULL DEFAULT '',
    board_dirty INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    completed_at INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX IF NOT EXISTS idx_todo_status ON todo_tasks(status, created_at);
CREATE INDEX IF NOT EXISTS idx_todo_branch ON todo_tasks(assigned_branch, status);
CREATE INDEX IF NOT EXISTS idx_todo_dirty ON todo_tasks(board_dirty) WHERE board_dirty = 1;

CREATE TABLE IF NOT EXISTS queue_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    request_id INTEGER,
    actor TEXT NOT NULL,
    action TEXT NOT NULL,
    from_status TEXT,
    to_status TEXT,
    detail TEXT NOT NULL DEFAULT '',
    created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_qe_req ON queue_events(request_id, id);

CREATE TABLE IF NOT EXISTS wake_signals (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    target_role TEXT NOT NULL,
    target_branch TEXT NOT NULL DEFAULT '',
    request_id INTEGER,
    kind TEXT NOT NULL,
    message TEXT NOT NULL,
    consumed_at INTEGER,
    created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_ws_unconsumed ON wake_signals(consumed_at, target_role, target_branch);
"""


TODO_SCHEMA_MIGRATION_SQL = """
CREATE TABLE IF NOT EXISTS todo_tasks (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    title TEXT NOT NULL,
    body TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL,
    source_column TEXT NOT NULL DEFAULT 'todo',
    assigned_branch TEXT NOT NULL DEFAULT '',
    assigned_worktree TEXT NOT NULL DEFAULT '',
    merge_request_id INTEGER,
    card_fingerprint TEXT NOT NULL DEFAULT '',
    origin TEXT NOT NULL DEFAULT 'board',
    note TEXT NOT NULL DEFAULT '',
    board_dirty INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    completed_at INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX IF NOT EXISTS idx_todo_status ON todo_tasks(status, created_at);
CREATE INDEX IF NOT EXISTS idx_todo_branch ON todo_tasks(assigned_branch, status);
CREATE INDEX IF NOT EXISTS idx_todo_dirty ON todo_tasks(board_dirty) WHERE board_dirty = 1;
"""


def ensure_schema_migrations(conn: sqlite3.Connection) -> None:
    """幂等升级至 v2，并为已有 v2 队列补充显式 OMP 会话绑定。"""
    tables = {
        r[0]
        for r in conn.execute("SELECT name FROM sqlite_master WHERE type='table'").fetchall()
    }
    if "merge_requests" not in tables:
        return

    if "session_bindings" not in tables:
        # 历史 peers.session_id 只是心跳，不能据此推断用户已加入。
        conn.execute(
            "CREATE TABLE IF NOT EXISTS session_bindings ("
            "worktree_key TEXT PRIMARY KEY, session_id TEXT NOT NULL UNIQUE)"
        )

    if "team_launch" not in tables:
        conn.execute("""CREATE TABLE IF NOT EXISTS team_launch (
    worktree_key TEXT PRIMARY KEY, branch TEXT NOT NULL, directory TEXT NOT NULL, agent TEXT NOT NULL,
    session_id TEXT, resume INTEGER NOT NULL, owner TEXT NOT NULL, owner_pid INTEGER NOT NULL,
    ticket TEXT NOT NULL UNIQUE, expires INTEGER NOT NULL, pane INTEGER, task TEXT
)""")

    if "team_runtime" not in tables:
        conn.execute("""CREATE TABLE IF NOT EXISTS team_runtime (
    worktree_key TEXT PRIMARY KEY, session_id TEXT NOT NULL, pid INTEGER NOT NULL, pane INTEGER NOT NULL,
    budget INTEGER NOT NULL DEFAULT 0, token TEXT, expires INTEGER NOT NULL DEFAULT 0
)""")

    if "panel_membership" not in tables:
        conn.execute(
            "CREATE TABLE IF NOT EXISTS panel_membership ("
            "worktree_key TEXT PRIMARY KEY, request_id TEXT NOT NULL UNIQUE, branch TEXT NOT NULL, "
            "session_id TEXT NOT NULL, pane INTEGER NOT NULL, action TEXT NOT NULL CHECK(action IN ('join','leave')), "
            "expires_at INTEGER NOT NULL, result TEXT)"
        )

    mr_cols = {r[1] for r in conn.execute("PRAGMA table_info(merge_requests)").fetchall()}
    has_todo_table = "todo_tasks" in tables
    has_todo_col = "todo_task_id" in mr_cols
    ver_row = None
    if "queue_meta" in tables:
        ver_row = conn.execute("SELECT value FROM queue_meta WHERE key = 'schema_version'").fetchone()
    cur_ver = str(ver_row[0]) if ver_row else ""

    if has_todo_table and has_todo_col and cur_ver == SCHEMA_VERSION:
        return

    conn.execute("BEGIN IMMEDIATE")
    try:
        if not has_todo_table:
            for stmt in TODO_SCHEMA_MIGRATION_SQL.strip().split(";"):
                s = stmt.strip()
                if s:
                    conn.execute(s)
        else:
            conn.execute("CREATE INDEX IF NOT EXISTS idx_todo_status ON todo_tasks(status, created_at)")
            conn.execute("CREATE INDEX IF NOT EXISTS idx_todo_branch ON todo_tasks(assigned_branch, status)")
            conn.execute("CREATE INDEX IF NOT EXISTS idx_todo_dirty ON todo_tasks(board_dirty) WHERE board_dirty = 1")
        if not has_todo_col:
            conn.execute("ALTER TABLE merge_requests ADD COLUMN todo_task_id INTEGER")
        if "queue_meta" in tables and cur_ver != SCHEMA_VERSION:
            conn.execute(
                "INSERT INTO queue_meta(key, value) VALUES('schema_version', ?) "
                "ON CONFLICT(key) DO UPDATE SET value = excluded.value",
                (SCHEMA_VERSION,),
            )
        conn.execute("COMMIT")
    except Exception:
        conn.execute("ROLLBACK")
        raise


def open_db(db_path: str, create: bool = False, *, readonly: bool = False, migrate: bool = True) -> sqlite3.Connection:
    if readonly:
        conn = sqlite3.connect(Path(db_path).as_uri() + "?mode=ro", uri=True, timeout=3.0, isolation_level=None)
        conn.row_factory = sqlite3.Row
        return conn
    if not create and not os.path.isfile(db_path):
        raise FileNotFoundError(db_path)
    os.makedirs(os.path.dirname(db_path), exist_ok=True)
    conn = sqlite3.connect(db_path, timeout=3.0, isolation_level=None)
    try:
        conn.row_factory = sqlite3.Row
        if not migrate:
            return conn
        conn.execute("PRAGMA journal_mode = WAL;")
        conn.execute("PRAGMA synchronous = NORMAL;")
        conn.execute("PRAGMA foreign_keys = ON;")
        if create:
            conn.executescript(SCHEMA_SQL)
        ensure_schema_migrations(conn)
        return conn
    except sqlite3.Error:
        conn.close()
        raise


def get_meta(conn: sqlite3.Connection) -> dict[str, Any]:
    rows = conn.execute("SELECT key, value FROM queue_meta").fetchall()
    raw = {r["key"]: r["value"] for r in rows}
    try:
        blocked = json.loads(raw.get("blocked_globs", "[]"))
        if not isinstance(blocked, list):
            blocked = list(DEFAULT_BLOCKED_GLOBS)
    except json.JSONDecodeError:
        blocked = list(DEFAULT_BLOCKED_GLOBS)
    todo_columns: dict[str, list[str]] = {}
    try:
        parsed_cols = json.loads(raw.get("todo_columns_json", "{}") or "{}")
        if isinstance(parsed_cols, dict):
            for k, v in parsed_cols.items():
                if isinstance(k, str) and isinstance(v, list):
                    cleaned = [str(x).strip() for x in v if isinstance(x, str) and x.strip()]
                    if cleaned:
                        todo_columns[k.strip()] = cleaned
    except json.JSONDecodeError:
        todo_columns = {}
    return {
        "schema_version": raw.get("schema_version", SCHEMA_VERSION),
        "paused": raw.get("paused", "0") == "1",
        "pause_reason": raw.get("pause_reason", ""),
        "target_branch": raw.get("target_branch", "main"),
        "verify_cmd": raw.get("verify_cmd", ""),
        "max_rounds": _parse_int_meta(raw.get("max_rounds"), 3, 1),
        "blocked_globs": blocked,
        "judge_model": raw.get("judge_model", ""),
        "judge_policy": "tiered" if raw.get("judge_policy") == "tiered" else "strict",
        "member_agent": "agy" if raw.get("member_agent") == "agy" else "omp",
        "member_fast": raw["member_fast"] if raw.get("member_fast") in ("on", "off") else "",
        "merge_strategy": raw.get("merge_strategy", "ff-first"),
        "todo_auto_dispatch": raw.get("todo_auto_dispatch", "0") == "1",
        "todo_cooldown_sec": _parse_int_meta(raw.get("todo_cooldown_sec"), DEFAULT_TODO_COOLDOWN_SEC, 0),
        "todo_file": (raw.get("todo_file") or DEFAULT_TODO_FILE).strip() or DEFAULT_TODO_FILE,
        "todo_columns": todo_columns,
        "stale_lock_ttl_sec": _parse_int_meta(raw.get("stale_lock_ttl_sec"), DEFAULT_STALE_LOCK_TTL_SEC, 1),
        "updated_at": _parse_int_meta(raw.get("updated_at"), 0, 0),
    }


def set_meta(conn: sqlite3.Connection, updates: dict[str, str]) -> None:
    ts = str(now_ms())
    updates = {**updates, "updated_at": ts}
    for k, v in updates.items():
        conn.execute(
            "INSERT INTO queue_meta(key, value) VALUES(?, ?) "
            "ON CONFLICT(key) DO UPDATE SET value = excluded.value",
            (k, str(v)),
        )


def sync_policy_file(policy_path: str, meta: dict[str, Any]) -> None:
    payload = {
        "schema_version": 2,
        "target_branch": meta["target_branch"],
        "verify_cmd": meta["verify_cmd"],
        "max_rounds": meta["max_rounds"],
        "merge_strategy": meta["merge_strategy"],
        "blocked_globs": meta["blocked_globs"],
        "judge_model": meta["judge_model"],
        "judge_policy": meta["judge_policy"],
        "member_agent": meta["member_agent"],
        "member_fast": meta["member_fast"],
        "todo_auto_dispatch": meta["todo_auto_dispatch"],
        "todo_cooldown_sec": meta["todo_cooldown_sec"],
        "todo_file": meta["todo_file"],
        "todo_columns": meta["todo_columns"],
        "stale_lock_ttl_sec": meta["stale_lock_ttl_sec"],
    }
    os.makedirs(os.path.dirname(policy_path), exist_ok=True)
    with open(policy_path, "w", encoding="utf-8") as f:
        json.dump(payload, f, ensure_ascii=False, indent=2)
        f.write("\n")


def log_event(
    conn: sqlite3.Connection,
    request_id: int | None,
    actor: str,
    action: str,
    from_status: str | None,
    to_status: str | None,
    detail: str = "",
) -> None:
    conn.execute(
        "INSERT INTO queue_events(request_id, actor, action, from_status, to_status, detail, created_at) "
        "VALUES(?, ?, ?, ?, ?, ?, ?)",
        (request_id, actor, action, from_status, to_status, detail, now_ms()),
    )


def enqueue_wake(
    conn: sqlite3.Connection,
    target_role: str,
    target_branch: str,
    request_id: int | None,
    kind: str,
    message: str,
) -> None:
    conn.execute(
        "INSERT INTO wake_signals(target_role, target_branch, request_id, kind, message, consumed_at, created_at) "
        "VALUES(?, ?, ?, ?, ?, NULL, ?)",
        (target_role, target_branch, request_id, kind, message, now_ms()),
    )


def row_to_request(row: sqlite3.Row) -> dict[str, Any]:
    d = dict(row)
    for jf, out_key in (("changed_files_json", "changed_files"), ("sensitive_hits_json", "sensitive_hits")):
        try:
            d[out_key] = json.loads(d.pop(jf, "[]"))
        except json.JSONDecodeError:
            d[out_key] = []
    d["human_override"] = bool(d.get("human_override"))
    d["todo_task_id"] = int(d["todo_task_id"]) if d.get("todo_task_id") is not None else None
    d["short_sha"] = (d.get("head_sha") or "")[:7]
    # 审查命令仅在认领时按实际范围生成（attach_review_plan），列表与状态快照不做 Git/摘要探测。
    d["diff_cmd"] = ""
    return d


def sync_todo_task_on_mr_change(
    conn: sqlite3.Connection,
    req_id: int,
    new_status: str,
    round_num: int = 1,
    note: str = "",
) -> int | None:
    """阶段一：在同一个 SQLite 写事务内同步更新关联的 todo_tasks.status 并置 board_dirty=1。"""
    task_row = conn.execute(
        "SELECT t.*, mr.source_worktree FROM merge_requests mr JOIN todo_tasks t ON t.id = mr.todo_task_id "
        "WHERE mr.id = ? AND t.assigned_branch = mr.source_branch "
        "AND (t.merge_request_id = mr.id OR t.merge_request_id IS NULL)",
        (req_id,),
    ).fetchone()
    if task_row is None or worktree_key(task_row["assigned_worktree"]) != worktree_key(task_row["source_worktree"]):
        return None

    cur_task_status = str(task_row["status"])
    if cur_task_status in ("DONE", "CANCELLED", "REJECTED"):
        return None

    status_map = {
        "REVIEWING": "IN_REVIEW",
        "APPROVED": "IN_REVIEW",
        "MERGING": "IN_REVIEW",
        "VERIFYING": "IN_REVIEW",
        "CHANGES_REQUESTED": "IN_PROGRESS",
        "QUEUED": "IN_PROGRESS",
        "BLOCKED_HUMAN": "BLOCKED",
        "REJECTED": "REJECTED",
        "MERGED": "DONE",
    }
    target_task_status = status_map.get(new_status)
    if not target_task_status:
        return None

    ts = now_ms()
    completed_at = ts if target_task_status in ("DONE", "REJECTED") else int(task_row["completed_at"] or 0)
    clean_note = (note or "").strip()
    final_note = clean_note if clean_note else str(task_row["note"] or "")
    conn.execute(
        "UPDATE todo_tasks SET status = ?, merge_request_id = ?, note = ?, board_dirty = 1, "
        "updated_at = ?, completed_at = ? WHERE id = ?",
        (target_task_status, req_id, final_note, ts, completed_at, int(task_row["id"])),
    )
    return int(task_row["id"])


def reconcile_stale_locks(conn: sqlite3.Connection) -> int:
    """回收已退出的 OMP 进程或超时 NULL-PID 租约遗留的锁状态。"""
    meta = get_meta(conn)
    ttl_ms = int(meta["stale_lock_ttl_sec"]) * 1000
    rows = conn.execute(
        "SELECT id, status, claimed_by_pid, source_branch, updated_at, round FROM merge_requests "
        "WHERE status IN ('REVIEWING', 'MERGING', 'VERIFYING')"
    ).fetchall()
    recovered = 0
    ts = now_ms()
    for r in rows:
        pid = r["claimed_by_pid"]
        stale_reason = ""
        event_action = "recover_stale_pid"
        if pid is not None:
            if not is_pid_alive(int(pid)):
                stale_reason = f"原认领进程 PID {pid} 已退出"
        else:
            updated_at = int(r["updated_at"] or 0)
            if ts - updated_at > ttl_ms:
                event_action = "recover_stale_lease"
                stale_reason = f"无 PID 租约超过 {meta['stale_lock_ttl_sec']} 秒未更新"

        if not stale_reason:
            continue
        # Recheck the lease after acquiring the writer; normal status polls stay read-only.
        if not conn.in_transaction:
            with conn:
                conn.execute("BEGIN IMMEDIATE")
                return reconcile_stale_locks(conn)

        old_status = r["status"]
        if old_status == "REVIEWING":
            new_status = "QUEUED"
            note = f"{stale_reason}，自动回退为排队待审"
            conn.execute(
                "UPDATE merge_requests SET status = ?, claimed_by_pid = NULL, updated_at = ? WHERE id = ?",
                (new_status, ts, r["id"]),
            )
            enqueue_wake(
                conn,
                "main",
                "",
                r["id"],
                "review_ready",
                f"[合入队列] 单据 #{r['id']} ({r['source_branch']}) 因{stale_reason}已重新入队。",
            )
        else:
            new_status = "BLOCKED_HUMAN"
            note = f"{stale_reason}（原处于 {old_status} 阶段），转人工核对主树状态"
            conn.execute(
                "UPDATE merge_requests SET status = ?, review_feedback = ?, claimed_by_pid = NULL, updated_at = ? WHERE id = ?",
                (new_status, note, ts, r["id"]),
            )
        sync_todo_task_on_mr_change(conn, int(r["id"]), new_status, int(r["round"] or 1), note)
        log_event(conn, r["id"], "system", event_action, old_status, new_status, note)
        recovered += 1
    return recovered


def cmd_init(args: argparse.Namespace) -> dict[str, Any]:
    paths = resolve_repo_paths(args.cwd)
    worktrees = list_git_worktrees(args.cwd)
    default_target = args.target_branch
    if not default_target:
        # Prefer 'main' or 'master' if present among worktrees, else the primary (first) worktree's branch
        branches = [w.get("branch", "") for w in worktrees]
        if "main" in branches:
            default_target = "main"
        elif "master" in branches:
            default_target = "master"
        elif worktrees and worktrees[0].get("branch") and worktrees[0]["branch"] != "(detached)":
            default_target = worktrees[0]["branch"]
        else:
            default_target = "main"

    blocked_globs = list(DEFAULT_BLOCKED_GLOBS)
    if args.blocked_globs:
        blocked_globs = [g.strip() for g in args.blocked_globs.split(",") if g.strip()]
    elif os.path.isfile(paths["policy_path"]):
        try:
            with open(paths["policy_path"], "r", encoding="utf-8") as f:
                pol = json.load(f)
            if isinstance(pol.get("blocked_globs"), list):
                blocked_globs = pol["blocked_globs"]
        except (OSError, json.JSONDecodeError):
            pass

    conn = open_db(paths["db_path"], create=True)
    try:
        conn.execute("BEGIN IMMEDIATE")
        existing = {
            r["key"]: r["value"]
            for r in conn.execute("SELECT key, value FROM queue_meta").fetchall()
        }
        updates: dict[str, str] = {
            "schema_version": SCHEMA_VERSION,
            "paused": existing.get("paused", "0"),
            "pause_reason": existing.get("pause_reason", ""),
            "target_branch": args.target_branch or existing.get("target_branch") or default_target,
            "verify_cmd": args.verify_cmd if args.verify_cmd is not None else existing.get("verify_cmd", ""),
            "max_rounds": str(args.max_rounds if args.max_rounds is not None else existing.get("max_rounds", "3")),
            "blocked_globs": json.dumps(blocked_globs, ensure_ascii=False),
            "merge_strategy": args.merge_strategy or existing.get("merge_strategy", "ff-first"),
            "todo_auto_dispatch": existing.get("todo_auto_dispatch", "0"),
            "todo_cooldown_sec": existing.get("todo_cooldown_sec", str(DEFAULT_TODO_COOLDOWN_SEC)),
            "todo_file": existing.get("todo_file", DEFAULT_TODO_FILE),
            "todo_columns_json": existing.get("todo_columns_json", "{}"),
            "stale_lock_ttl_sec": existing.get("stale_lock_ttl_sec", str(DEFAULT_STALE_LOCK_TTL_SEC)),
        }
        set_meta(conn, updates)
        meta = get_meta(conn)
        ts = now_ms()
        for wt in worktrees:
            wpath = wt["path"]
            wkey = wt["key"]
            br = wt.get("branch", "(detached)")
            role = "main" if br == meta["target_branch"] else "dev"
            conn.execute(
                "INSERT INTO peers(worktree_key, worktree_path, branch, role, head_sha, updated_at) "
                "VALUES(?, ?, ?, ?, ?, ?) "
                "ON CONFLICT(worktree_key) DO UPDATE SET "
                "worktree_path = excluded.worktree_path, branch = excluded.branch, "
                "role = excluded.role, head_sha = excluded.head_sha",
                (wkey, wpath, br, role, wt.get("head_sha", ""), ts),
            )
        log_event(conn, None, "human", "init", None, None, f"初始化合入队列 (-> {meta['target_branch']})")
        conn.execute("COMMIT")
        sync_policy_file(paths["policy_path"], meta)
        try:
            _load_todo_board().ensure_todo_excluded(paths["common_dir"], meta["todo_file"])
        except Exception:
            pass
    finally:
        conn.close()
    return cmd_status(args)


def cmd_status(args: argparse.Namespace) -> dict[str, Any]:
    cfg = resolve_extension_config(os.environ)
    diff_block = cfg["tern_diff_block"] if cfg["ok"] else ""

    def _cfg_diff_block() -> str:
        return diff_block

    try:
        paths = resolve_repo_paths(args.cwd)
    except RuntimeError as exc:
        return {
            "ok": False,
            "is_git": False,
            "initialized": False,
            "error": str(exc),
        }

    worktrees = list_git_worktrees(args.cwd)
    repo_name = paths["toplevel"].rsplit("/", 1)[-1]
    if worktrees:
        repo_name = worktrees[0]["path"].rsplit("/", 1)[-1]

    tb = _load_todo_board()

    if not os.path.isfile(paths["db_path"]):
        uninit_meta = {
            "paused": False,
            "pause_reason": "",
            "target_branch": "main",
            "verify_cmd": "",
            "judge_policy": "strict",
            "max_rounds": 3,
            "blocked_globs": DEFAULT_BLOCKED_GLOBS,
            "merge_strategy": "ff-first",
            "member_agent": "omp",
            "todo_auto_dispatch": False,
            "todo_cooldown_sec": DEFAULT_TODO_COOLDOWN_SEC,
            "todo_file": DEFAULT_TODO_FILE,
            "todo_columns": {},
            "stale_lock_ttl_sec": DEFAULT_STALE_LOCK_TTL_SEC,
        }
        return {
            "ok": True,
            "is_git": True,
            "initialized": False,
            "repo_name": repo_name,
            "toplevel": paths["toplevel"],
            "common_dir": paths["common_dir"],
            "db_path": paths["db_path"],
            "has_multiple_worktrees": len(worktrees) > 1,
            "worktrees": worktrees,
            "meta": uninit_meta,
            "counts": {
                "queued": 0,
                "running": 0,
                "blocked": 0,
                "rework": 0,
                "merged": 0,
                "active": 0,
                "total": 0,
                "peers_online": 0,
                "worktrees": len(worktrees),
            },
            "peers": [],
            "requests": [],
            "events": [],
            "todo": tb.build_todo_status_block(None, paths, uninit_meta, worktrees, []),
            "diff_block": _cfg_diff_block(),
        }

    readonly = getattr(args, "readonly", False)
    conn = open_db(paths["db_path"], readonly=readonly)
    try:
        if not readonly:
            reconcile_stale_locks(conn)
        conn.execute("BEGIN")
        meta = get_meta(conn)
        merged_peers = tb.evaluate_worktree_eligibility(conn, paths["toplevel"], meta, worktrees)

        if conn.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='team_runtime'").fetchone():
            for peer in merged_peers:
                if peer["role"] == "main" and peer["online"]:
                    runtime = conn.execute("SELECT budget FROM team_runtime WHERE worktree_key=? AND session_id=? AND pid=?",
                                           (peer["worktree_key"], peer["session_id"], peer["pid"])).fetchone()
                    if runtime:
                        peer["member_budget"] = runtime[0]

        limit = int(getattr(args, "limit", 50) or 50)
        req_rows = conn.execute(
            "SELECT * FROM merge_requests ORDER BY "
            "CASE WHEN status IN ('BLOCKED_HUMAN','VERIFYING','MERGING','REVIEWING','APPROVED','QUEUED','CHANGES_REQUESTED') THEN 0 ELSE 1 END, "
            "id DESC LIMIT ?",
            (limit,),
        ).fetchall()
        requests = [row_to_request(r) for r in req_rows]

        # Attach recent audit events per request (latest 20 overall or for selected)
        ev_rows = conn.execute(
            "SELECT * FROM queue_events ORDER BY id DESC LIMIT 40"
        ).fetchall()
        events = [dict(e) for e in ev_rows]

        stat_rows = conn.execute(
            "SELECT status, COUNT(*) AS cnt FROM merge_requests GROUP BY status"
        ).fetchall()
        by_st = {r["status"]: int(r["cnt"]) for r in stat_rows}
        queued_cnt = by_st.get("QUEUED", 0) + by_st.get("APPROVED", 0)
        running_cnt = by_st.get("REVIEWING", 0) + by_st.get("MERGING", 0) + by_st.get("VERIFYING", 0)
        blocked_cnt = by_st.get("BLOCKED_HUMAN", 0)
        rework_cnt = by_st.get("CHANGES_REQUESTED", 0)
        merged_cnt = by_st.get("MERGED", 0)
        active_cnt = queued_cnt + running_cnt + blocked_cnt + rework_cnt
        total_cnt = sum(by_st.values())
        todo_block = tb.build_todo_status_block(conn, paths, meta, worktrees, merged_peers)

        return {
            "ok": True,
            "is_git": True,
            "initialized": True,
            "repo_name": repo_name,
            "toplevel": paths["toplevel"],
            "common_dir": paths["common_dir"],
            "db_path": paths["db_path"],
            "has_multiple_worktrees": len(worktrees) > 1,
            "worktrees": worktrees,
            "meta": meta,
            "counts": {
                "queued": queued_cnt,
                "running": running_cnt,
                "blocked": blocked_cnt,
                "rework": rework_cnt,
                "merged": merged_cnt,
                "active": active_cnt,
                "total": total_cnt,
                "peers_online": sum(1 for p in merged_peers if p.get("online")),
                "worktrees": len(merged_peers),
            },
            "peers": merged_peers,
            "requests": requests,
            "events": events,
            "todo": todo_block,
            "diff_block": _cfg_diff_block(),
        }
    finally:
        conn.close()


def _bound_peer(conn: sqlite3.Connection, wkey: str) -> sqlite3.Row | None:
    return conn.execute(
        "SELECT b.session_id AS bound_session, p.* FROM session_bindings b "
        "LEFT JOIN peers p ON p.worktree_key = b.worktree_key AND p.session_id = b.session_id "
        "WHERE b.worktree_key = ?", (wkey,),
    ).fetchone()


def has_session_bindings(conn: sqlite3.Connection) -> bool:
    return conn.execute(
        "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'session_bindings'"
    ).fetchone() is not None


def cmd_heartbeat(args: argparse.Namespace) -> dict[str, Any]:
    paths = resolve_repo_paths(args.cwd)
    if not os.path.isfile(paths["db_path"]):
        if args.join:
            raise RuntimeError("当前仓库尚未初始化合入队列，请先执行 init。")
        return {"ok": True, "initialized": False, "updated": False}
    session_id = (args.session_id or "").strip()
    offline = args.state == "offline"
    ignored = {"ok": True, "initialized": True, "updated": False}
    if not session_id or session_id.startswith("agy:") or not args.pid or args.pid <= 0 or (not offline and not is_pid_alive(args.pid)):
        if args.join:
            raise RuntimeError("加入团队需要有效的 --session-id 和在线 OMP --pid。")
        return ignored
    if args.join and offline:
        raise RuntimeError("离线通知不能同时加入团队。")

    wkey = worktree_key(paths["toplevel"])
    branch, head_sha, dirty = current_branch_and_head(paths["toplevel"])
    conn = open_db(paths["db_path"], migrate=args.join)
    try:
        if not args.join and not has_session_bindings(conn):
            return ignored
        conn.execute("BEGIN IMMEDIATE")
        binding = _bound_peer(conn, wkey)
        if not binding:
            if not args.join:
                return ignored
            if conn.execute("SELECT 1 FROM session_bindings WHERE session_id = ?", (session_id,)).fetchone():
                raise RuntimeError("此 OMP 会话已绑定其他工作树。")
            conn.execute("INSERT INTO session_bindings(worktree_key, session_id) VALUES (?, ?)", (wkey, session_id))
        elif binding["bound_session"] != session_id:
            if args.join:
                raise RuntimeError("当前工作树已绑定其他 OMP 会话，请恢复原会话。")
            return ignored

        old_pid = binding["omp_pid"] if binding else None
        role = "main" if branch == get_meta(conn)["target_branch"] else "dev"
        if offline:
            if old_pid != args.pid:
                return ignored
            conn.execute(
                "UPDATE peers SET omp_pid = NULL, agent_state = 'offline', updated_at = ? WHERE worktree_key = ?",
                (now_ms(), wkey),
            )
        else:
            if old_pid != args.pid and is_pid_alive(old_pid):
                if args.join:
                    raise RuntimeError("原 OMP 进程仍在线，不能抢占该会话。")
                return ignored
            pane = binding["tern_pane"] if args.pane is None and old_pid == args.pid else args.pane
            conn.execute(
                "INSERT INTO peers(worktree_key, worktree_path, branch, role, omp_pid, session_id, tern_pane, agent_state, head_sha, dirty, updated_at) "
                "VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) "
                "ON CONFLICT(worktree_key) DO UPDATE SET "
                "worktree_path = excluded.worktree_path, branch = excluded.branch, role = excluded.role, "
                "omp_pid = excluded.omp_pid, session_id = excluded.session_id, tern_pane = excluded.tern_pane, "
                "agent_state = excluded.agent_state, head_sha = excluded.head_sha, "
                "dirty = excluded.dirty, updated_at = excluded.updated_at",
                (wkey, paths["toplevel"], branch, role, args.pid, session_id, pane, args.state, head_sha, int(dirty), now_ms()),
            )
        conn.execute("COMMIT")
        return {
            "ok": True,
            "initialized": True,
            "updated": True,
            "branch": branch,
            "role": role,
            "head_sha": head_sha,
            "dirty": dirty,
        }
    finally:
        conn.close()


def _member_target(args: argparse.Namespace) -> tuple[dict[str, Any], dict[str, Any]]:
    paths = resolve_repo_paths(args.cwd)
    session_id = args.session_id.removeprefix("agy:") if getattr(args, "cmd", "") == "reserve-resume" else args.session_id
    try:
        canonical = str(UUID(session_id))
    except ValueError:
        canonical = ""
    if not canonical or canonical != session_id.lower():
        raise RuntimeError("必须提供完整的会话 UUID。")
    branch = args.branch
    matches = [w for w in list_git_worktrees(paths["toplevel"]) if w.get("branch") == branch]
    if not branch or branch == "(detached)" or len(matches) != 1:
        raise RuntimeError("无法确定该分支唯一的 Git 工作树，请刷新队列。")
    wt = matches[0]
    if args.worktree_path is not None and worktree_key(args.worktree_path) != wt["key"]:
        raise RuntimeError("目标工作树已变化，请刷新队列。")
    actual = resolve_repo_paths(wt["path"])
    if (worktree_key(actual["toplevel"]) != wt["key"]
            or os.path.normcase(actual["common_dir"]) != os.path.normcase(paths["common_dir"])
            or _branch_head(actual["toplevel"])[0] != branch):
        raise RuntimeError("目标工作树的仓库或分支已变化，请刷新队列。")
    return paths, wt


def cmd_panel_membership(args: argparse.Namespace) -> dict[str, Any]:
    """Only the selected running OMP can acknowledge and change its membership."""
    paths, wt = _member_target(args)
    if args.pane <= 0:
        raise RuntimeError("无效的 Tern 窗格。")
    conn = open_db(paths["db_path"])
    rid = uuid4().hex
    try:
        conn.execute("BEGIN IMMEDIATE")
        owner = _bound_peer(conn, wt["key"])
        if args.action == "join":
            if owner:
                raise RuntimeError("工作树已有绑定，不能抢占。请刷新面板。")
            if conn.execute("SELECT 1 FROM session_bindings WHERE session_id=?", (args.session_id,)).fetchone():
                raise RuntimeError("该会话已绑定其他工作树。")
        elif (not owner or owner["bound_session"] != args.session_id or owner["tern_pane"] != args.pane
              or not is_pid_alive(owner["omp_pid"])):
            raise RuntimeError("仅允许原在线绑定会话退出团队；离线请先恢复原会话。")
        now = now_ms()
        conn.execute("DELETE FROM panel_membership WHERE expires_at <= ?", (now,))
        if not conn.execute(
            "INSERT OR IGNORE INTO panel_membership(worktree_key,request_id,branch,session_id,pane,action,expires_at) "
            "VALUES(?,?,?,?,?,?,?)", (wt["key"], rid, args.branch, args.session_id, args.pane, args.action, now + 7000),
        ).rowcount:
            raise RuntimeError("该工作树有待确认的绑定操作，请勿重复提交。")
        conn.execute("COMMIT")

        # Wait without a write lock. Consume the result under the same lock as cancellation,
        # so a late acknowledgement cannot succeed after reporting a timeout.
        deadline = time.monotonic() + 7
        while time.monotonic() < deadline:
            row = conn.execute("SELECT result FROM panel_membership WHERE request_id=?", (rid,)).fetchone()
            if not row or row[0] is not None:
                break
            time.sleep(0.15)
        conn.execute("BEGIN IMMEDIATE")
        row = conn.execute("SELECT result FROM panel_membership WHERE request_id=?", (rid,)).fetchone()
        conn.execute("DELETE FROM panel_membership WHERE request_id=?", (rid,))
        conn.execute("COMMIT")
        if not row or row[0] is None:
            raise RuntimeError("目标 OMP 未确认，请在原窗格执行 /reload 后重试。")
        if row[0]:
            raise RuntimeError(row[0])
        return {"ok": True, "session_id": args.session_id, "action": args.action}
    finally:
        conn.close()


def cmd_reserve_resume(args: argparse.Namespace) -> dict[str, Any]:
    paths, wt = _member_target(args)
    branch, session_id = args.branch, args.session_id
    conn = open_db(paths["db_path"])
    try:
        conn.execute("BEGIN IMMEDIATE")
        binding = _bound_peer(conn, wt["key"])
        if not binding or binding["bound_session"] != session_id:
            raise RuntimeError("该工作树未绑定此会话，请刷新队列。")
        if is_pid_alive(binding["omp_pid"]):
            raise RuntimeError("原 进程仍在线，不能重复启动。")
        action = "start_member:" + branch
        if conn.execute(
            "SELECT 1 FROM queue_events WHERE action = ? AND created_at > ? LIMIT 1",
            (action, now_ms() - 30_000),
        ).fetchone():
            raise RuntimeError("30 秒内已请求恢复此会话，请勿重复启动。")
        log_event(conn, None, "human", action, None, None, f"恢复 {branch} 原 会话")
        conn.execute("COMMIT")
        return {"ok": True, "worktree_path": wt["path"], "session_id": session_id}
    finally:
        conn.close()


def online_peer_pid(peer: dict[str, Any] | sqlite3.Row, session_id: str | None, wkey: str, branch: str) -> int | None:
    """只有当前 Git 工作树、分支和持久绑定全部匹配时，心跳才可用于派发。"""
    if (not peer or not session_id or peer["session_id"] != session_id or peer["branch"] != branch
            or worktree_key(peer["worktree_path"]) != wkey or not os.path.isdir(peer["worktree_path"])):
        return None
    if session_id.startswith("agy:") and not 0 <= now_ms() - peer["updated_at"] <= 20_000:
        return None
    pid = peer["omp_pid"]
    return pid if is_pid_alive(pid) else None


def _target_pid(
    conn: sqlite3.Connection, worktrees: list[dict[str, Any]], branch: str, source_worktree: str | None = None,
) -> int | None:
    candidates = (w for w in worktrees if w.get("branch") == branch)
    wt = next(candidates, None)
    if not wt or next(candidates, None) or (source_worktree is not None and wt["key"] != worktree_key(source_worktree)):
        return None
    row = _bound_peer(conn, wt["key"])
    if row and row["bound_session"].startswith("agy:"):
        return None  # Never route OMP IRC messages to an ACP server PID.
    return online_peer_pid(row, row["bound_session"], wt["key"], branch) if row else None


def cmd_submit(args: argparse.Namespace) -> dict[str, Any]:
    paths = resolve_repo_paths(args.cwd)
    if not os.path.isfile(paths["db_path"]):
        cmd_init(
            argparse.Namespace(
                cwd=args.cwd,
                target_branch=None,
                verify_cmd=None,
                max_rounds=None,
                blocked_globs=None,
                merge_strategy=None,
                limit=50,
            )
        )

    branch, head_sha, dirty = current_branch_and_head(paths["toplevel"])
    if branch == "(detached)" or not head_sha:
        raise RuntimeError("当前处于游离 HEAD 状态，无法提单合入。")
    if dirty and not args.allow_dirty:
        raise RuntimeError("当前工作树存在未提交的修改，请先 git commit 后再提交合入单据。")

    conn = open_db(paths["db_path"], create=False)
    try:
        meta = get_meta(conn)
        target_branch = meta["target_branch"]
        if branch == target_branch:
            raise RuntimeError(f"当前已在目标集成分支 {target_branch}，请在开发分支工作树执行提单。")

        ahead_res = run_git(paths["toplevel"], ["rev-list", "--count", f"{target_branch}..{head_sha}"])
        ahead_cnt = int(ahead_res.stdout.strip() or "0") if ahead_res.returncode == 0 else 0
        if ahead_cnt <= 0:
            raise RuntimeError(f"分支 {branch} ({head_sha[:7]}) 相比 {target_branch} 没有新提交。")

        base_sha, changed_files = compute_changed_files(paths["toplevel"], target_branch, head_sha)
        assert_board_untouched(changed_files, meta["todo_file"])

        conflict_status, conflicted_files = check_merge_conflict(paths["toplevel"], target_branch, head_sha)
        sensitive_hits = match_sensitive_files(changed_files, meta["blocked_globs"])

        worktrees = list_git_worktrees(paths["toplevel"])
        conn.execute("BEGIN IMMEDIATE")
        # Check if exact same SHA is already active
        same_sha_row = conn.execute(
            "SELECT * FROM merge_requests WHERE source_branch = ? AND head_sha = ? "
            "AND status IN ('QUEUED','REVIEWING','CHANGES_REQUESTED','BLOCKED_HUMAN','APPROVED','MERGING','VERIFYING') "
            "ORDER BY id DESC LIMIT 1",
            (branch, head_sha),
        ).fetchone()
        if same_sha_row:
            conn.execute("COMMIT")
            return {
                "ok": True,
                "duplicate": True,
                "request": row_to_request(same_sha_row),
                "message": f"提交 {head_sha[:7]} 已在队列中（单据 #{same_sha_row['id']}，状态 {same_sha_row['status']}）。",
            }

        # Supersede earlier non-terminal requests on the same branch & inherit rework round
        prev_rows = conn.execute(
            "SELECT id, status, round, max_rounds, todo_task_id, source_worktree FROM merge_requests "
            "WHERE source_branch = ? AND status IN ('QUEUED','CHANGES_REQUESTED','BLOCKED_HUMAN','APPROVED') "
            "ORDER BY id DESC",
            (branch,),
        ).fetchall()
        next_round = 1
        ts = now_ms()
        # Clear any unconsumed dev wake signals on this branch to prevent double-firing
        conn.execute(
            "UPDATE wake_signals SET consumed_at = ? WHERE consumed_at IS NULL AND target_role = 'dev' AND target_branch = ?",
            (ts, branch),
        )
        inherited_task_id: int | None = None
        for pr in prev_rows:
            if worktree_key(pr["source_worktree"]) != worktree_key(paths["toplevel"]):
                raise RuntimeError("此分支已有其他工作树的在途单据，请在原工作树处理。")
            if pr["status"] == "BLOCKED_HUMAN" and pr["round"] >= pr["max_rounds"]:
                raise RuntimeError(f"单据 #{pr['id']} 已到轮次上限且待人工处理，不可用新提交替代。")
            if pr["status"] == "CHANGES_REQUESTED":
                next_round = max(next_round, int(pr["round"]) + 1)
            else:
                next_round = max(next_round, int(pr["round"]))
            if inherited_task_id is None and pr["todo_task_id"] is not None:
                inherited_task_id = int(pr["todo_task_id"])
            conn.execute(
                "UPDATE merge_requests SET status = 'SUPERSEDED', updated_at = ? WHERE id = ?",
                (ts, pr["id"]),
            )
            log_event(
                conn,
                pr["id"],
                f"dev:{branch}",
                "supersede",
                pr["status"],
                "SUPERSEDED",
                f"被新提交 {head_sha[:7]} 取代",
            )

        # Link active todo_task for this branch in SQLite only (never touch TODO.md from dev branch)
        active_task = conn.execute(
            "SELECT id, assigned_worktree FROM todo_tasks WHERE assigned_branch = ? AND status IN ('ASSIGNED', 'IN_PROGRESS') "
            "ORDER BY id DESC LIMIT 1",
            (branch,),
        ).fetchone()
        if active_task and worktree_key(active_task["assigned_worktree"]) != worktree_key(paths["toplevel"]):
            raise RuntimeError("此分支的在途任务属于其他工作树，请在原工作树处理。")
        linked_task_id: int | None = int(active_task["id"]) if active_task else None
        if linked_task_id is None and inherited_task_id is not None:
            inh_row = conn.execute(
                "SELECT id, assigned_worktree FROM todo_tasks WHERE id = ? AND assigned_branch = ? AND status IN ('BLOCKED', 'IN_REVIEW')",
                (inherited_task_id, branch),
            ).fetchone()
            if inh_row and worktree_key(inh_row["assigned_worktree"]) == worktree_key(paths["toplevel"]):
                linked_task_id = int(inh_row["id"])

        max_rounds = meta["max_rounds"]
        initial_status = "QUEUED"
        feedback = ""
        if sensitive_hits and not meta["judge_model"]:
            initial_status = "BLOCKED_HUMAN"
            feedback = f"命中敏感路径保护 ({', '.join(sensitive_hits[:5])})，需人工确认放行。"
        elif next_round > max_rounds:
            initial_status = "BLOCKED_HUMAN"
            feedback = f"当前为第 {next_round} 轮提单，超过自动审校轮次上限 ({max_rounds})，需人工介入裁决。"
        elif conflict_status == "conflict":
            feedback = f"三方预检存在冲突文件: {', '.join(conflicted_files[:6])}"

        cur = conn.execute(
            "INSERT INTO merge_requests("
            "source_branch, source_worktree, target_branch, head_sha, base_sha, status, "
            "round, max_rounds, summary, test_notes, changed_files_json, sensitive_hits_json, "
            "conflict_status, review_feedback, todo_task_id, created_at, updated_at"
            ") VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
            (
                branch,
                paths["toplevel"],
                target_branch,
                head_sha,
                base_sha,
                initial_status,
                next_round,
                max_rounds,
                (args.summary or "").strip(),
                (args.test_notes or "").strip(),
                json.dumps(changed_files, ensure_ascii=False),
                json.dumps(sensitive_hits, ensure_ascii=False),
                conflict_status,
                feedback,
                linked_task_id,
                ts,
                ts,
            ),
        )
        req_id = int(cur.lastrowid)
        if linked_task_id is not None:
            if initial_status == "BLOCKED_HUMAN":
                conn.execute(
                    "UPDATE todo_tasks SET status = 'BLOCKED', merge_request_id = ?, board_dirty = 1, updated_at = ? WHERE id = ?",
                    (req_id, ts, linked_task_id),
                )
            else:
                conn.execute(
                    "UPDATE todo_tasks SET status = CASE WHEN status = 'ASSIGNED' THEN 'IN_PROGRESS' ELSE status END, "
                    "merge_request_id = ?, board_dirty = 1, updated_at = ? WHERE id = ?",
                    (req_id, ts, linked_task_id),
                )
        log_event(
            conn,
            req_id,
            f"dev:{branch}",
            "submit",
            None,
            initial_status,
            f"提单 {head_sha[:7]} (第 {next_round} 轮, {len(changed_files)} 个文件)",
        )
        if initial_status == "QUEUED":
            enqueue_wake(
                conn,
                "main",
                target_branch,
                req_id,
                "review_ready",
                f"[合入队列] 单据 #{req_id} 来自 {branch} ({head_sha[:7]}，第 {next_round} 轮) 已入队待审。请调用 merge_claim_next 认领并执行代码差异审校。",
            )

        main_pid = _target_pid(conn, worktrees, target_branch)
        req_row = conn.execute("SELECT * FROM merge_requests WHERE id = ?", (req_id,)).fetchone()
        conn.execute("COMMIT")
        return {
            "ok": True,
            "duplicate": False,
            "request": row_to_request(req_row),
            "main_omp_pid": main_pid,
        }
    finally:
        conn.close()


def cmd_claim(args: argparse.Namespace) -> dict[str, Any]:
    paths = resolve_repo_paths(args.cwd)
    conn = open_db(paths["db_path"], create=False)
    try:
        meta = get_meta(conn)
        top = paths["toplevel"]
        branch, main_head, _ = assert_main_branch(top, meta, "认领单据")
        reconcile_stale_locks(conn)
        # Run Git on pinned SHAs, without blocking submissions, heartbeats or status reads.
        candidate = None
        if (args.force or not meta["paused"]) and not conn.execute(BUSY_SQL).fetchone():
            candidate = conn.execute(NEXT_SQL).fetchone()
        if candidate:
            conflict_status, conflicted_files = check_merge_conflict(top, main_head, candidate["head_sha"])
            base_sha, changed_files = compute_changed_files(top, main_head, candidate["head_sha"])
            _assert_unchanged_main(top, branch, main_head)

        conn.execute("BEGIN IMMEDIATE")
        meta = get_meta(conn)
        if meta["target_branch"] != branch:
            raise RuntimeError("目标分支已变化，请重新认领。")
        if meta["paused"] and not args.force:
            conn.execute("COMMIT")
            return {"ok": True, "claimed": False, "reason": "paused", "pause_reason": meta["pause_reason"]}

        busy = conn.execute(BUSY_SQL).fetchone()
        if busy:
            conn.execute("COMMIT")
            return {
                "ok": True,
                "claimed": False,
                "reason": "busy",
                "active_request_id": busy["id"],
                "active_status": busy["status"],
            }

        row = conn.execute(NEXT_SQL).fetchone()
        if not row:
            conn.execute("COMMIT")
            return {"ok": True, "claimed": False, "reason": "empty"}
        if row != candidate or row["target_branch"] != branch:
            conn.execute("COMMIT")
            return {"ok": True, "claimed": False, "reason": "candidate_changed"}

        req_id = int(row["id"])
        target_branch = row["target_branch"]
        head_sha = row["head_sha"]
        sensitive_hits = match_sensitive_files(changed_files, meta["blocked_globs"])
        ts = now_ms()

        if conflict_status == "conflict":
            fb = f"与当前 {target_branch} 存在三方合并冲突 ({', '.join(conflicted_files[:6])})，请在 {row['source_branch']} 工作树 rebase/merge {target_branch} 后重新提单。"
            next_st = "BLOCKED_HUMAN" if int(row["round"]) >= int(row["max_rounds"]) else "CHANGES_REQUESTED"
            conn.execute(
                "UPDATE merge_requests SET status = ?, base_sha = ?, conflict_status = 'conflict', "
                "changed_files_json = ?, review_feedback = ?, claimed_by_pid = NULL, updated_at = ? WHERE id = ?",
                (next_st, base_sha, json.dumps(changed_files, ensure_ascii=False), fb, ts, req_id),
            )
            sync_todo_task_on_mr_change(conn, req_id, next_st, int(row["round"] or 1), fb)
            log_event(conn, req_id, "main", "conflict_precheck_failed", row["status"], next_st, fb)
            if next_st == "CHANGES_REQUESTED":
                enqueue_wake(
                    conn,
                    "dev",
                    row["source_branch"],
                    req_id,
                    "changes_requested",
                    f"[合入队列] 单据 #{req_id} ({head_sha[:7]}) 与 {target_branch} 存在合并冲突：{fb}",
                )
            updated = conn.execute("SELECT * FROM merge_requests WHERE id = ?", (req_id,)).fetchone()
            conn.execute("COMMIT")
            result = {
                "ok": True,
                "claimed": False,
                "reason": "conflict_rejected",
                "request": row_to_request(updated),
            }
        elif sensitive_hits and not row["human_override"] and not meta["judge_model"]:
            fb = f"命中敏感路径保护 ({', '.join(sensitive_hits[:5])})，已挂起等待人工放行。"
            conn.execute(
                "UPDATE merge_requests SET status = 'BLOCKED_HUMAN', base_sha = ?, conflict_status = 'clean', "
                "sensitive_hits_json = ?, review_feedback = ?, claimed_by_pid = NULL, updated_at = ? WHERE id = ?",
                (base_sha, json.dumps(sensitive_hits, ensure_ascii=False), fb, ts, req_id),
            )
            sync_todo_task_on_mr_change(conn, req_id, "BLOCKED_HUMAN", int(row["round"] or 1), fb)
            log_event(conn, req_id, "main", "sensitive_path_blocked", row["status"], "BLOCKED_HUMAN", fb)
            updated = conn.execute("SELECT * FROM merge_requests WHERE id = ?", (req_id,)).fetchone()
            conn.execute("COMMIT")
            result = {
                "ok": True,
                "claimed": False,
                "reason": "sensitive_blocked",
                "request": row_to_request(updated),
            }
        else:
            new_status = "APPROVED" if row["status"] == "APPROVED" else "REVIEWING"
            conn.execute(
                "UPDATE merge_requests SET status = ?, base_sha = ?, conflict_status = 'clean', "
                "changed_files_json = ?, sensitive_hits_json = ?, claimed_by_pid = ?, updated_at = ? WHERE id = ?",
                (new_status, base_sha, json.dumps(changed_files, ensure_ascii=False),
                 json.dumps(sensitive_hits, ensure_ascii=False), args.pid, ts, req_id),
            )
            conn.execute(
                "UPDATE wake_signals SET consumed_at = ? WHERE consumed_at IS NULL AND target_role = 'main'",
                (ts,),
            )
            sync_todo_task_on_mr_change(conn, req_id, new_status, int(row["round"] or 1))
            log_event(conn, req_id, "main", "claim", row["status"], new_status, f"PID {args.pid or '-'} 认领审校")
            updated = conn.execute("SELECT * FROM merge_requests WHERE id = ?", (req_id,)).fetchone()
            conn.execute("COMMIT")
            claimed_request = row_to_request(updated)
            if new_status == "REVIEWING":
                attach_review_plan(claimed_request, paths["toplevel"], base_sha, changed_files)
            result = {
                "ok": True,
                "claimed": True,
                "request": claimed_request,
                "meta": meta,
            }
    finally:
        conn.close()
    return _attach_nonfatal_todo_flush(paths["toplevel"], result)


def cmd_verdict(args: argparse.Namespace) -> dict[str, Any]:
    paths = resolve_repo_paths(args.cwd)
    conn = open_db(paths["db_path"], create=False)
    try:
        meta = get_meta(conn)
        assert_main_branch(paths["toplevel"], meta, "提交审校结论")
        candidate = None
        if args.verdict == "approved":
            candidate = conn.execute("SELECT * FROM merge_requests WHERE id = ?", (args.id,)).fetchone()
            if candidate is None:
                raise RuntimeError(f"未找到合入单据 #{args.id}")
            if candidate["status"] != "REVIEWING":
                raise RuntimeError(f"单据 #{args.id} 当前状态为 {candidate['status']}，必须先 claim 进入 REVIEWING 状态后才能提交审校结论。")
            _require_readable_review(paths["toplevel"], candidate)
        worktrees = list_git_worktrees(paths["toplevel"]) if args.verdict == "changes_requested" else []
        conn.execute("BEGIN IMMEDIATE")
        row = conn.execute("SELECT * FROM merge_requests WHERE id = ?", (args.id,)).fetchone()
        if not row:
            raise RuntimeError(f"未找到合入单据 #{args.id}")
        old_st = row["status"]
        if old_st != "REVIEWING":
            raise RuntimeError(f"单据 #{args.id} 当前状态为 {old_st}，必须处于 REVIEWING 状态才能提交审校结论。")

        verdict = args.verdict
        fb = (args.feedback or "").strip()
        ts = now_ms()
        if verdict == "approved":
            current = get_meta(conn)
            if not row["human_override"]:
                if current["judge_model"] or current["judge_policy"] == "tiered":
                    raise RuntimeError("已开启 judge 审批，请使用主分支 OMP 的 merge_review_verdict。")
                if match_sensitive_files(json.loads(row["changed_files_json"]), current["blocked_globs"]):
                    raise RuntimeError("敏感变更未经授权，禁止批准。")
            if candidate is None or (row["base_sha"], row["head_sha"]) != (candidate["base_sha"], candidate["head_sha"]):
                raise RuntimeError("审查范围已变化，请重新认领。")
            new_st = "APPROVED"
        elif verdict == "blocked_human":
            new_st = "BLOCKED_HUMAN"
        elif verdict == "changes_requested":
            if int(row["round"]) >= int(row["max_rounds"]):
                new_st = "BLOCKED_HUMAN"
                fb = f"[已达最大打回轮次 {row['round']}/{row['max_rounds']}，转人工介入] {fb}".strip()
            else:
                new_st = "CHANGES_REQUESTED"
        else:
            raise RuntimeError(f"未知审校结论: {verdict}")

        conn.execute(
            "UPDATE merge_requests SET status = ?, review_feedback = ?, claimed_by_pid = NULL, updated_at = ? WHERE id = ?",
            (new_st, fb, ts, args.id),
        )
        sync_todo_task_on_mr_change(conn, args.id, new_st, int(row["round"] or 1), fb)
        log_event(conn, args.id, "main", f"verdict:{verdict}", old_st, new_st, fb[:240])
        dev_pid: int | None = None
        if new_st == "CHANGES_REQUESTED":
            enqueue_wake(
                conn,
                "dev",
                row["source_branch"],
                args.id,
                "changes_requested",
                f"[合入队列] 单据 #{args.id} ({row['head_sha'][:7]}，第 {row['round']} 轮) 审校未通过，请修复并提交新 Commit 后重新执行 merge_submit / /merge-ready：\n{fb}",
            )
            dev_pid = _target_pid(conn, worktrees, row["source_branch"], row["source_worktree"])

        updated = conn.execute("SELECT * FROM merge_requests WHERE id = ?", (args.id,)).fetchone()
        conn.execute("COMMIT")
        result = {
            "ok": True,
            "request": row_to_request(updated),
            "dev_omp_pid": dev_pid,
        }
    finally:
        conn.close()
    return _attach_nonfatal_todo_flush(paths["toplevel"], result)


def cmd_begin_merge(args: argparse.Namespace) -> dict[str, Any]:
    paths = resolve_repo_paths(args.cwd)
    branch, main_head_sha, dirty = current_branch_and_head(paths["toplevel"])
    conn = open_db(paths["db_path"], create=False)
    try:
        meta = get_meta(conn)
        if branch != meta["target_branch"]:
            raise RuntimeError(f"必须在目标集成分支 {meta['target_branch']} 工作树执行合入（当前为 {branch}）。")
        if dirty:
            raise RuntimeError(
                f"主工作树 {paths['toplevel']} 存在未提交的跟踪文件修改，拒绝自动合入以保护现场。请先提交或清理后再恢复合入。"
            )

        row = conn.execute("SELECT * FROM merge_requests WHERE id = ?", (args.id,)).fetchone()
        if not row:
            raise RuntimeError(f"未找到单据 #{args.id}")
        if row["status"] != "APPROVED":
            raise RuntimeError(f"单据 #{args.id} 状态为 {row['status']}，须先通过审校 (APPROVED) 才能合入。")
        if row["target_branch"] != branch:
            raise RuntimeError("单据目标分支已变化，请重新提单。")
        _, files = compute_changed_files(paths["toplevel"], main_head_sha, row["head_sha"])
        _assert_unchanged_main(paths["toplevel"], branch, main_head_sha)

        conn.execute("BEGIN IMMEDIATE")
        meta = get_meta(conn)
        if meta["target_branch"] != branch:
            raise RuntimeError("目标分支已变化，请重新核对。")
        if conn.execute(BUSY_SQL).fetchone():
            raise RuntimeError("已有单据正在审校、合入或验证。")
        if meta["judge_policy"] == "tiered" and not meta["verify_cmd"].strip():
            raise RuntimeError("分级审批必须配置合入验证命令。")
        assert_board_untouched(files, meta["todo_file"])
        changed = conn.execute(
            "UPDATE merge_requests SET status = 'MERGING', pre_merge_main_sha = ?, claimed_by_pid = ?, updated_at = ? "
            "WHERE id = ? AND status = 'APPROVED' AND head_sha = ? AND target_branch = ? AND updated_at = ?",
            (main_head_sha, args.pid, now_ms(), args.id, row["head_sha"], branch, row["updated_at"]),
        )
        if not changed.rowcount:
            raise RuntimeError("预检期间放行单据已变化，请重新核对。")
        log_event(conn, args.id, "main", "begin_merge", row["status"], "MERGING", f"基线 {main_head_sha[:7]} <- {row['head_sha'][:7]}")
        conn.execute("COMMIT")
    finally:
        conn.close()

    # Execute actual Git merge outside SQLite write lock
    head_sha = row["head_sha"]
    source_branch = row["source_branch"]
    strategy = meta["merge_strategy"]
    merge_ok = False
    merge_err = ""
    if strategy in ("ff-first", "ff-only"):
        ff_res = run_git(paths["toplevel"], ["merge", "--no-overwrite-ignore", "--ff-only", head_sha], timeout=30.0)
        if ff_res.returncode == 0:
            merge_ok = True
        elif strategy == "ff-only":
            merge_err = ff_res.stderr.strip() or ff_res.stdout.strip()
    if not merge_ok and strategy in ("ff-first", "no-ff"):
        msg = f"Merge branch '{source_branch}' ({head_sha[:7]}) via omp-merge #{args.id}"
        noff_res = run_git(paths["toplevel"], ["merge", "--no-overwrite-ignore", "--no-ff", "-m", msg, head_sha], timeout=30.0)
        if noff_res.returncode == 0:
            merge_ok = True
        else:
            merge_err = noff_res.stderr.strip() or noff_res.stdout.strip()
            run_git(paths["toplevel"], ["merge", "--abort"], timeout=15.0)

    merged_head = _branch_head(paths["toplevel"])[1] if merge_ok else ""
    conn = open_db(paths["db_path"], create=False)
    try:
        conn.execute("BEGIN IMMEDIATE")
        ts = now_ms()
        if not merge_ok:
            next_st = "BLOCKED_HUMAN" if int(row["round"]) >= int(row["max_rounds"]) else "CHANGES_REQUESTED"
            fb = f"执行本地 git merge 失败，已自动 abort 恢复主树：{merge_err}"
            conn.execute(
                "UPDATE merge_requests SET status = ?, review_feedback = ?, claimed_by_pid = NULL, updated_at = ? WHERE id = ?",
                (next_st, fb, ts, args.id),
            )
            sync_todo_task_on_mr_change(conn, args.id, next_st, int(row["round"] or 1), fb)
            log_event(conn, args.id, "main", "merge_failed", "MERGING", next_st, fb[:240])
            if next_st == "CHANGES_REQUESTED":
                enqueue_wake(conn, "dev", source_branch, args.id, "changes_requested", f"[合入队列] 单据 #{args.id} 合入冲突：{fb}")
            updated = conn.execute("SELECT * FROM merge_requests WHERE id = ?", (args.id,)).fetchone()
            conn.execute("COMMIT")
            result: dict[str, Any] = {"ok": False, "error": fb, "request": row_to_request(updated)}
        else:
            verify_cmd = meta["verify_cmd"].strip()
            if not verify_cmd and args.finalize_if_no_verify:
                next_st = "MERGED"
                conn.execute(
                    "UPDATE merge_requests SET status = 'MERGED', merged_sha = ?, verify_log = '未配置门禁命令，直接完成本地合入', claimed_by_pid = NULL, updated_at = ? WHERE id = ?",
                    (merged_head, ts, args.id),
                )
                sync_todo_task_on_mr_change(conn, args.id, "MERGED", int(row["round"] or 1))
                log_event(conn, args.id, "main", "merged_no_verify", "MERGING", "MERGED", f"合入提交 {merged_head[:7]}")
            else:
                next_st = "VERIFYING"
                conn.execute(
                    "UPDATE merge_requests SET status = 'VERIFYING', merged_sha = ?, updated_at = ? WHERE id = ?",
                    (merged_head, ts, args.id),
                )
                sync_todo_task_on_mr_change(conn, args.id, "VERIFYING", int(row["round"] or 1))
                log_event(conn, args.id, "main", "enter_verifying", "MERGING", "VERIFYING", verify_cmd or "等待门禁验证确认")

            updated = conn.execute("SELECT * FROM merge_requests WHERE id = ?", (args.id,)).fetchone()
            conn.execute("COMMIT")
            result = {
                "ok": True,
                "verify_cmd": verify_cmd,
                "request": row_to_request(updated),
            }
    finally:
        conn.close()
    return _attach_nonfatal_todo_flush(paths["toplevel"], result)


def cmd_finish_verify(args: argparse.Namespace) -> dict[str, Any]:
    paths = resolve_repo_paths(args.cwd)
    conn = open_db(paths["db_path"], create=False)
    try:
        meta = get_meta(conn)
        _, cur_head, dirty = assert_main_branch(paths["toplevel"], meta, "完成门禁验证")
        row = conn.execute("SELECT * FROM merge_requests WHERE id = ?", (args.id,)).fetchone()
        if not row:
            raise RuntimeError(f"未找到单据 #{args.id}")
        if row["status"] not in ("VERIFYING", "MERGING"):
            raise RuntimeError(f"单据 #{args.id} 当前状态为 {row['status']}，不处于 VERIFYING 阶段。")
    finally:
        conn.close()

    passed = bool(args.passed)
    log_text = (args.log or "").strip()
    rollback_note = ""

    if not passed:
        pre_sha = (row["pre_merge_main_sha"] or "").strip()
        expected_merged = (row["merged_sha"] or "").strip()
        if pre_sha and not dirty and (not expected_merged or cur_head == expected_merged):
            rb_res = run_git(paths["toplevel"], ["reset", "--keep", pre_sha], timeout=20.0)
            if rb_res.returncode == 0:
                rollback_note = f"主树已安全回滚至合入前基线 {pre_sha[:7]}。"
            else:
                rollback_note = f"尝试回滚至 {pre_sha[:7]} 失败 ({rb_res.stderr.strip()})，请人工核查主树。"
        else:
            rollback_note = "主树在验证期间出现额外提交或未提交改动，未执行自动 reset，请人工核查。"

    worktrees = [] if passed else list_git_worktrees(paths["toplevel"])
    conn = open_db(paths["db_path"], create=False)
    try:
        conn.execute("BEGIN IMMEDIATE")
        ts = now_ms()
        dev_pid: int | None = None
        active = conn.execute(
            "SELECT 1 FROM merge_requests WHERE id = ? AND status = ? AND updated_at = ?",
            (args.id, row["status"], row["updated_at"]),
        ).fetchone()
        if not active:
            raise RuntimeError("单据状态已变化，请人工核对门禁结果。")
        if passed:
            if not cur_head or (row["merged_sha"] and cur_head != row["merged_sha"]):
                raise RuntimeError("主树 HEAD 与合入提交不符，请人工核对门禁结果。")
            conn.execute(
                "UPDATE merge_requests SET status = 'MERGED', merged_sha = ?, verify_log = ?, claimed_by_pid = NULL, updated_at = ? WHERE id = ?",
                (cur_head, log_text or "门禁验证通过 (0 errors)", ts, args.id),
            )
            sync_todo_task_on_mr_change(conn, args.id, "MERGED", int(row["round"] or 1))
            log_event(conn, args.id, "main", "verify_passed", row["status"], "MERGED", f"本地合入完成 ({cur_head[:7]})，待人工 git push")
        else:
            full_fb = f"门禁构建验证失败。{rollback_note}\n{log_text}".strip()
            unsafe_rb = "未执行自动 reset" in rollback_note or "失败 (" in rollback_note
            if unsafe_rb or int(row["round"]) >= int(row["max_rounds"]):
                next_st = "BLOCKED_HUMAN"
            else:
                next_st = "CHANGES_REQUESTED"
            if unsafe_rb:
                set_meta(conn, {"paused": "1", "pause_reason": f"单据 #{args.id} 主树自动回滚未执行，已暂停队列保护现场"})
            conn.execute(
                "UPDATE merge_requests SET status = ?, review_feedback = ?, verify_log = ?, claimed_by_pid = NULL, updated_at = ? WHERE id = ?",
                (next_st, full_fb, log_text, ts, args.id),
            )
            sync_todo_task_on_mr_change(conn, args.id, next_st, int(row["round"] or 1), full_fb)
            log_event(conn, args.id, "main", "verify_failed", row["status"], next_st, rollback_note)
            if next_st == "CHANGES_REQUESTED":
                enqueue_wake(
                    conn,
                    "dev",
                    row["source_branch"],
                    args.id,
                    "verify_failed",
                    f"[合入队列] 单据 #{args.id} ({row['head_sha'][:7]}) 在主分支门禁构建失败，主分支已回滚，请修复后重提：\n{full_fb}",
                )
                dev_pid = _target_pid(conn, worktrees, row["source_branch"], row["source_worktree"])

        updated = conn.execute("SELECT * FROM merge_requests WHERE id = ?", (args.id,)).fetchone()
        conn.execute("COMMIT")
        result = {
            "ok": True,
            "passed": passed,
            "rollback_note": rollback_note,
            "request": row_to_request(updated),
            "dev_omp_pid": dev_pid,
        }
    finally:
        conn.close()
    return _attach_nonfatal_todo_flush(paths["toplevel"], result)


def cmd_human_gate(args: argparse.Namespace, action: str) -> dict[str, Any]:
    paths = resolve_repo_paths(args.cwd)
    conn = open_db(paths["db_path"], create=False)
    try:
        conn.execute("BEGIN IMMEDIATE")
        row = conn.execute("SELECT * FROM merge_requests WHERE id = ?", (args.id,)).fetchone()
        if not row:
            raise RuntimeError(f"未找到单据 #{args.id}")
        old_st = row["status"]
        ts = now_ms()
        note = (getattr(args, "note", "") or "").strip()
        if args.expected_head is not None and args.expected_head != row["head_sha"]:
            raise RuntimeError(f"单据 #{args.id} 的提交已变化，请刷新并重新审查。")

        if action == "approve":
            if old_st in TERMINAL_STATUSES:
                raise RuntimeError(f"单据 #{args.id} 已处于终态 {old_st}，无法放行。")
            if old_st in ("MERGING", "VERIFYING"):
                raise RuntimeError(f"单据 #{args.id} 正处于 {old_st} 阶段，请先完成验证或通过 finish-verify 回滚主树。")
            new_st = "APPROVED" if getattr(args, "direct_merge", False) else "QUEUED"
            conn.execute(
                "UPDATE merge_requests SET status = ?, human_override = 1, claimed_by_pid = NULL, "
                "review_feedback = CASE WHEN ? != '' THEN ? ELSE review_feedback END, updated_at = ? WHERE id = ?",
                (new_st, note, note, ts, args.id),
            )
            sync_todo_task_on_mr_change(conn, args.id, new_st, int(row["round"] or 1), note)
            log_event(conn, args.id, "human", "approve", old_st, new_st, note or f"人工放行提交 {row['head_sha'][:7]}")
            enqueue_wake(
                conn,
                "main",
                row["target_branch"],
                args.id,
                "human_approved",
                f"[合入队列] 单据 #{args.id} ({row['source_branch']} @ {row['head_sha'][:7]}) 已被人工放行，请认领继续处理。",
            )
        elif action == "reject":
            if old_st == "MERGED":
                raise RuntimeError(f"单据 #{args.id} 已完成合入，不能直接驳回。")
            if old_st == "SUPERSEDED":
                raise RuntimeError(f"单据 #{args.id} 已被更新的提交取代 (SUPERSEDED)，不能驳回过期旧单。")
            if old_st in ("MERGING", "VERIFYING"):
                raise RuntimeError(
                    f"单据 #{args.id} 正处于 {old_st} 阶段，禁止直接驳回以免主树残留合入提交；请先执行 finish-verify --passed 0 触发 git reset --keep 回滚。"
                )
            new_st = "REJECTED"
            conn.execute(
                "UPDATE merge_requests SET status = 'REJECTED', claimed_by_pid = NULL, "
                "review_feedback = CASE WHEN ? != '' THEN ? ELSE '人工驳回单据' END, updated_at = ? WHERE id = ?",
                (note, note, ts, args.id),
            )
            sync_todo_task_on_mr_change(conn, args.id, new_st, int(row["round"] or 1), note or "人工驳回单据")
            log_event(conn, args.id, "human", "reject", old_st, new_st, note or "人工驳回")
            enqueue_wake(
                conn,
                "dev",
                row["source_branch"],
                args.id,
                "human_rejected",
                f"[合入队列] 单据 #{args.id} ({row['head_sha'][:7]}) 已被人工驳回：{note or '请查看队列面板说明'}",
            )
        elif action == "requeue":
            if old_st == "MERGED":
                raise RuntimeError(f"单据 #{args.id} 已合入，无需重新入队。")
            if old_st == "SUPERSEDED":
                raise RuntimeError(f"单据 #{args.id} 已被更新的提交取代 (SUPERSEDED)，不能将过期旧单重新入队。")
            if old_st in ("MERGING", "VERIFYING"):
                raise RuntimeError(
                    f"单据 #{args.id} 正处于 {old_st} 阶段，禁止直接重新入队以免主树残留合入提交；请先执行 finish-verify --passed 0 回滚主树。"
                )
            new_st = "QUEUED"
            conn.execute(
                "UPDATE merge_requests SET status = 'QUEUED', claimed_by_pid = NULL, updated_at = ? WHERE id = ?",
                (ts, args.id),
            )
            sync_todo_task_on_mr_change(conn, args.id, new_st, int(row["round"] or 1), note)
            log_event(conn, args.id, "human", "requeue", old_st, new_st, note or "手动重新入队")
            enqueue_wake(
                conn,
                "main",
                row["target_branch"],
                args.id,
                "review_ready",
                f"[合入队列] 单据 #{args.id} ({row['source_branch']} @ {row['head_sha'][:7]}) 已重新入队待审。",
            )
        else:
            raise RuntimeError(f"未知操作: {action}")

        updated = conn.execute("SELECT * FROM merge_requests WHERE id = ?", (args.id,)).fetchone()
        conn.execute("COMMIT")
        result = {"ok": True, "request": row_to_request(updated)}
    finally:
        conn.close()
    return _attach_nonfatal_todo_flush(paths["toplevel"], result)


def cmd_rework(args: argparse.Namespace) -> dict[str, Any]:
    paths = resolve_repo_paths(args.cwd)
    if not os.path.isfile(paths["db_path"]):
        cmd_init(
            argparse.Namespace(
                cwd=args.cwd,
                target_branch=None,
                verify_cmd=None,
                max_rounds=None,
                blocked_globs=None,
                merge_strategy=None,
                limit=50,
            )
        )
    target_br = (args.branch or "").strip()
    fb = (args.feedback or "").strip()
    if not target_br or not fb:
        raise RuntimeError("下发返工单须提供目标开发分支名 (--branch) 与具体返工说明 (--feedback)。")
    if target_br == "(detached)":
        raise RuntimeError("不能向游离 HEAD 状态的工作树下发返工单，请先切换到具体开发分支。")

    worktrees = list_git_worktrees(args.cwd)
    wt = next((w for w in worktrees if w.get("branch") == target_br), None)
    if wt is None:
        avail = ", ".join(w.get("branch", "") for w in worktrees)
        raise RuntimeError(f"未找到分支 {target_br} 对应的工作树（当前工作树分支: {avail}）。")

    conn = open_db(paths["db_path"], create=False)
    try:
        meta = get_meta(conn)
        assert_main_branch(paths["toplevel"], meta, "下发返工单")
        if target_br == meta["target_branch"]:
            raise RuntimeError(f"不能向集成分支 {meta['target_branch']} 自身下发返工单。")

        head_sha = wt.get("head_sha") or current_branch_and_head(wt["path"])[1]
        base_sha, changed_files = compute_changed_files(paths["toplevel"], meta["target_branch"], head_sha)
        assert_board_untouched(changed_files, meta["todo_file"])
        sensitive_hits = match_sensitive_files(changed_files, meta["blocked_globs"])

        conn.execute("BEGIN IMMEDIATE")
        ts = now_ms()
        existing = conn.execute(
            "SELECT * FROM merge_requests WHERE source_branch = ? "
            "AND status IN ('REVIEWING','QUEUED','APPROVED','CHANGES_REQUESTED','BLOCKED_HUMAN') "
            "ORDER BY id DESC LIMIT 1",
            (target_br,),
        ).fetchone()

        round_num = 1
        next_st = "CHANGES_REQUESTED"
        final_fb = fb

        if existing:
            if worktree_key(existing["source_worktree"]) != wt["key"]:
                raise RuntimeError("此分支的在途单据属于其他工作树，不能向当前工作树下发返工单。")
            req_id = int(existing["id"])
            prev_round = int(existing["round"] or 1)
            max_rounds = int(existing["max_rounds"] or meta["max_rounds"])
            round_num = prev_round + 1 if (existing["status"] == "CHANGES_REQUESTED" and existing["head_sha"] != head_sha) else prev_round
            override = int(existing["head_sha"] == head_sha and existing["human_override"])
            if existing["status"] == "BLOCKED_HUMAN" and prev_round >= max_rounds:
                raise RuntimeError(f"单据 #{req_id} 已到轮次上限，请先人工裁决。")
            if sensitive_hits and not override and not meta["judge_model"]:
                next_st = "BLOCKED_HUMAN"
                final_fb = f"[命中敏感路径保护 ({', '.join(sensitive_hits[:5])})，转人工介入] {fb}"
            elif round_num > max_rounds:
                next_st = "BLOCKED_HUMAN"
                final_fb = f"[已达最大打回轮次 {round_num}/{max_rounds}，转人工介入] {fb}"
            conn.execute(
                "UPDATE merge_requests SET status = ?, head_sha = ?, base_sha = ?, round = ?, human_override = ?, "
                "changed_files_json = ?, sensitive_hits_json = ?, review_feedback = ?, "
                "claimed_by_pid = NULL, updated_at = ? WHERE id = ?",
                (
                    next_st,
                    head_sha,
                    base_sha,
                    round_num,
                    override,
                    json.dumps(changed_files, ensure_ascii=False),
                    json.dumps(sensitive_hits, ensure_ascii=False),
                    final_fb,
                    ts,
                    req_id,
                ),
            )
            sync_todo_task_on_mr_change(conn, req_id, next_st, round_num, final_fb)
            log_event(conn, req_id, "main", "issue_rework", existing["status"], next_st, final_fb[:240])
        else:
            if sensitive_hits and not meta["judge_model"]:
                next_st = "BLOCKED_HUMAN"
                final_fb = f"[命中敏感路径保护 ({', '.join(sensitive_hits[:5])})，转人工介入] {fb}"
            active_task = conn.execute(
                "SELECT id, assigned_worktree FROM todo_tasks WHERE assigned_branch = ? AND status IN ('ASSIGNED', 'IN_PROGRESS', 'IN_REVIEW', 'BLOCKED') "
                "ORDER BY id DESC LIMIT 1",
                (target_br,),
            ).fetchone()
            if active_task and worktree_key(active_task["assigned_worktree"]) != wt["key"]:
                raise RuntimeError("此分支的在途任务属于其他工作树，不能向当前工作树下发返工单。")
            linked_task_id = int(active_task["id"]) if active_task else None
            cur = conn.execute(
                "INSERT INTO merge_requests("
                "source_branch, source_worktree, target_branch, head_sha, base_sha, status, "
                "round, max_rounds, summary, test_notes, changed_files_json, sensitive_hits_json, "
                "conflict_status, review_feedback, todo_task_id, created_at, updated_at"
                ") VALUES(?, ?, ?, ?, ?, ?, 1, ?, '主分支主动下发返工单', '', ?, ?, 'unknown', ?, ?, ?, ?)",
                (
                    target_br,
                    wt["path"],
                    meta["target_branch"],
                    head_sha,
                    base_sha,
                    next_st,
                    meta["max_rounds"],
                    json.dumps(changed_files, ensure_ascii=False),
                    json.dumps(sensitive_hits, ensure_ascii=False),
                    final_fb,
                    linked_task_id,
                    ts,
                    ts,
                ),
            )
            req_id = int(cur.lastrowid)
            if linked_task_id is not None:
                sync_todo_task_on_mr_change(conn, req_id, next_st, 1, final_fb)
            log_event(conn, req_id, "main", "issue_rework", None, next_st, final_fb[:240])

        dev_pid: int | None = None
        if next_st == "CHANGES_REQUESTED":
            enqueue_wake(
                conn,
                "dev",
                target_br,
                req_id,
                "changes_requested",
                f"[主分支返工单 #{req_id}] 针对分支 {target_br} ({head_sha[:7]}，第 {round_num} 轮) 的返工要求：\n{final_fb}",
            )
            dev_pid = _target_pid(conn, worktrees, target_br, wt["path"])

        updated = conn.execute("SELECT * FROM merge_requests WHERE id = ?", (req_id,)).fetchone()
        conn.execute("COMMIT")
        result = {
            "ok": True,
            "request": row_to_request(updated),
            "dev_omp_pid": dev_pid,
        }
    finally:
        conn.close()
    return _attach_nonfatal_todo_flush(paths["toplevel"], result)


def cmd_pause_resume(args: argparse.Namespace, pause: bool) -> dict[str, Any]:
    paths = resolve_repo_paths(args.cwd)
    conn = open_db(paths["db_path"], create=False)
    try:
        conn.execute("BEGIN IMMEDIATE")
        reason = (getattr(args, "reason", "") or "").strip() if pause else ""
        set_meta(conn, {"paused": "1" if pause else "0", "pause_reason": reason})
        log_event(conn, None, "human", "pause" if pause else "resume", None, None, reason)
        if not pause:
            queued = conn.execute(
                "SELECT id, source_branch, head_sha, target_branch FROM merge_requests "
                "WHERE status IN ('QUEUED', 'APPROVED') ORDER BY created_at ASC LIMIT 1"
            ).fetchone()
            if queued:
                enqueue_wake(
                    conn,
                    "main",
                    queued["target_branch"],
                    queued["id"],
                    "review_ready",
                    f"[合入队列] 队列已恢复运行，单据 #{queued['id']} ({queued['source_branch']} @ {queued['head_sha'][:7]}) 待处理。",
                )
        meta = get_meta(conn)
        conn.execute("COMMIT")
        return {"ok": True, "meta": meta}
    finally:
        conn.close()


def cmd_config(args: argparse.Namespace) -> dict[str, Any]:
    paths = resolve_repo_paths(args.cwd)
    conn = open_db(paths["db_path"], create=False)
    try:
        conn.execute("BEGIN IMMEDIATE")
        updates: dict[str, str] = {}
        if args.target_branch is not None:
            new_target = args.target_branch.strip()
            if not new_target:
                raise RuntimeError("target_branch 不能为空。")
            updates["target_branch"] = new_target
        if args.verify_cmd is not None:
            updates["verify_cmd"] = args.verify_cmd.strip()
        if args.max_rounds is not None:
            updates["max_rounds"] = str(max(1, int(args.max_rounds)))
        if args.judge_policy is not None:
            assert_main_branch(paths["toplevel"], get_meta(conn), "设置 judge 审批策略")
            updates["judge_policy"] = args.judge_policy
        if args.member_agent is not None:
            assert_main_branch(paths["toplevel"], get_meta(conn), "设置补员程序")
            updates["member_agent"] = args.member_agent
        if args.member_fast is not None:
            assert_main_branch(paths["toplevel"], get_meta(conn), "设置 OMP 分支 Fast")
            updates["member_fast"] = args.member_fast
        if args.merge_strategy:
            updates["merge_strategy"] = args.merge_strategy.strip()
        if args.blocked_globs is not None:
            globs = [g.strip() for g in args.blocked_globs.split(",") if g.strip()]
            updates["blocked_globs"] = json.dumps(globs, ensure_ascii=False)
        if args.todo_auto is not None:
            low = str(args.todo_auto).strip().lower()
            if low in ("1", "true", "on", "yes"):
                updates["todo_auto_dispatch"] = "1"
            elif low in ("0", "false", "off", "no"):
                updates["todo_auto_dispatch"] = "0"
            else:
                raise RuntimeError(f"todo_auto_dispatch 仅支持 on/off/true/false/1/0，收到: {args.todo_auto}")
        if args.todo_cooldown is not None:
            cd = int(args.todo_cooldown)
            if cd < 0:
                raise RuntimeError("todo_cooldown_sec 必须为 >= 0 的整数。")
            updates["todo_cooldown_sec"] = str(cd)
        if args.todo_file is not None:
            tf = args.todo_file.strip()
            if not tf:
                raise RuntimeError("todo_file 路径不能为空。")
            tb = _load_todo_board()
            tb.resolve_todo_file_path(paths["toplevel"], tf)
            updates["todo_file"] = tb._norm_rel_todo_file(tf)
        if args.stale_lock_ttl is not None:
            ttl = int(args.stale_lock_ttl)
            if ttl < 1:
                raise RuntimeError("stale_lock_ttl_sec 必须为 >= 1 的正整数。")
            updates["stale_lock_ttl_sec"] = str(ttl)
        if updates:
            set_meta(conn, updates)
            if "target_branch" in updates:
                conn.execute(
                    "UPDATE peers SET role = CASE WHEN branch = ? THEN 'main' ELSE 'dev' END",
                    (updates["target_branch"],),
                )
            log_event(conn, None, "human", "config_update", None, None, json.dumps(updates, ensure_ascii=False))
        meta = get_meta(conn)
        conn.execute("COMMIT")
        sync_policy_file(paths["policy_path"], meta)
        if "todo_file" in updates:
            try:
                _load_todo_board().ensure_todo_excluded(paths["common_dir"], meta["todo_file"])
            except Exception:
                pass
        return {"ok": True, "meta": meta}
    finally:
        conn.close()


def cmd_consume_wakes(args: argparse.Namespace) -> dict[str, Any]:
    paths = resolve_repo_paths(args.cwd)
    ignored = {"ok": True, "signals": []}
    if not args.session_id or args.session_id.startswith("agy:") or not args.pid or not os.path.isfile(paths["db_path"]):
        return ignored
    wkey = worktree_key(paths["toplevel"])
    branch, _ = _branch_head(paths["toplevel"])
    if branch == "(detached)" or (args.branch and args.branch != branch):
        return ignored
    conn = open_db(paths["db_path"], migrate=False)
    try:
        if not has_session_bindings(conn):
            return ignored
        conn.execute("BEGIN IMMEDIATE")
        peer = _bound_peer(conn, wkey)
        if not peer or online_peer_pid(peer, args.session_id, wkey, branch) != args.pid:
            return ignored
        meta = get_meta(conn)
        role = "main" if branch == meta["target_branch"] else "dev"
        if role != args.role:
            return ignored
        if meta["paused"] and role == "main":
            return {"ok": True, "paused": True, "signals": []}

        if role == "main":
            rows = conn.execute(
                "SELECT * FROM wake_signals WHERE consumed_at IS NULL AND target_role = 'main' "
                "AND target_branch IN ('', ?) ORDER BY id ASC LIMIT 10", (branch,),
            ).fetchall()
        else:
            rows = []
            for wake in conn.execute(
                "SELECT w.*, m.source_worktree FROM wake_signals w LEFT JOIN merge_requests m ON m.id = w.request_id "
                "WHERE w.consumed_at IS NULL AND w.target_role = 'dev' AND w.target_branch = ? ORDER BY w.id", (branch,),
            ):
                if wake["request_id"] is not None:
                    if worktree_key(wake["source_worktree"] or "") != wkey:
                        continue
                elif wake["kind"] == "task_assigned":
                    task = conn.execute(
                        "SELECT assigned_worktree FROM todo_tasks WHERE assigned_branch = ? "
                        "AND status IN ('ASSIGNED','IN_PROGRESS','IN_REVIEW','BLOCKED') ORDER BY id DESC LIMIT 1", (branch,),
                    ).fetchone()
                    if not task or worktree_key(task["assigned_worktree"]) != wkey:
                        continue
                rows.append(wake)
                if len(rows) == 10:
                    break
        ts = now_ms()
        ids = [r["id"] for r in rows]
        if ids:
            placeholders = ",".join("?" for _ in ids)
            conn.execute(
                f"UPDATE wake_signals SET consumed_at = ? WHERE id IN ({placeholders})",
                [ts, *ids],
            )
        conn.execute("COMMIT")
        return {"ok": True, "paused": meta["paused"], "signals": [dict(r) for r in rows]}
    finally:
        conn.close()


def _parse_numstat_z(raw: str) -> dict[str, dict[str, Any]]:
    stats: dict[str, dict[str, Any]] = {}
    if not raw:
        return stats
    tokens = raw.split("\0")
    i = 0
    n = len(tokens)
    while i < n:
        tok = tokens[i]
        if not tok:
            i += 1
            continue
        parts = tok.split("\t", 2)
        if len(parts) < 3:
            i += 1
            continue
        added_s, deleted_s, path_part = parts
        if path_part == "":
            if i + 2 >= n:
                break
            file_path = _norm_rel_path(tokens[i + 2])
            i += 3
        else:
            file_path = _norm_rel_path(path_part)
            i += 1
        if not file_path:
            continue
        is_binary = added_s == "-" or deleted_s == "-"
        added = 0 if is_binary else int(added_s)
        deleted = 0 if is_binary else int(deleted_s)
        stats[file_path] = {
            "added": added,
            "deleted": deleted,
            "binary": is_binary,
        }
    return stats


def _parse_name_status_z(raw: str) -> dict[str, str]:
    statuses: dict[str, str] = {}
    if not raw:
        return statuses
    tokens = raw.split("\0")
    i = 0
    n = len(tokens)
    while i < n:
        tok = tokens[i]
        if not tok:
            i += 1
            continue
        st = tok.strip()
        if not st:
            i += 1
            continue
        code = st[0].upper()
        if code in ("R", "C"):
            if i + 2 >= n:
                break
            file_path = _norm_rel_path(tokens[i + 2])
            i += 3
        else:
            if i + 1 >= n:
                break
            file_path = _norm_rel_path(tokens[i + 1])
            i += 2
        if file_path:
            statuses[file_path] = code
    return statuses


def _truncate_utf8_bytes(text: str, max_bytes: int) -> tuple[str, bool]:
    raw = text.encode("utf-8")
    if len(raw) <= max_bytes:
        return text, False
    cut = raw[:max_bytes]
    while cut:
        try:
            return cut.decode("utf-8"), True
        except UnicodeDecodeError:
            cut = cut[:-1]
    return "", True


def cmd_diff(args: argparse.Namespace) -> dict[str, Any]:
    paths = resolve_repo_paths(args.cwd)
    top = paths["toplevel"]

    head_raw = (args.head or "").strip()
    if not head_raw:
        raise RuntimeError("diff 子命令必须提供非空 --head 提交哈希。")
    head_res = run_git(top, ["rev-parse", "--verify", f"{head_raw}^{{commit}}"])
    if head_res.returncode != 0:
        raise RuntimeError(head_res.stderr.strip() or f"无效的 --head 提交: {head_raw}")
    head_sha = head_res.stdout.strip()

    base_raw = (args.base or "").strip()
    if not base_raw or base_raw == EMPTY_TREE_OID:
        base_sha = ""
    else:
        base_res = run_git(top, ["rev-parse", "--verify", f"{base_raw}^{{commit}}"])
        if base_res.returncode != 0:
            raise RuntimeError(base_res.stderr.strip() or f"无效的 --base 提交: {base_raw}")
        base_sha = base_res.stdout.strip()

    context = max(0, int(args.context if args.context is not None else 3))
    max_bytes = int(args.max_bytes if args.max_bytes is not None else 204800)
    if max_bytes < 0:
        raise RuntimeError("--max-bytes 不能为负数。")

    if not base_sha:
        diff_range_args = [EMPTY_TREE_OID, head_sha]
        short_range = head_sha[:7]
        numstat_res = run_git(top, ["diff", "--numstat", "-z", *diff_range_args])
        if numstat_res.returncode != 0:
            raise RuntimeError(numstat_res.stderr.strip() or f"无法计算孤儿分支提交 {head_sha} 的 diff。")
    else:
        three_dot = [f"{base_sha}...{head_sha}"]
        numstat_res = run_git(top, ["diff", "--numstat", "-z", *three_dot])
        if numstat_res.returncode == 0:
            diff_range_args = three_dot
            short_range = f"{base_sha[:7]}...{head_sha[:7]}"
        else:
            two_dot = [f"{base_sha}..{head_sha}"]
            numstat_res = run_git(top, ["diff", "--numstat", "-z", *two_dot])
            if numstat_res.returncode != 0:
                raise RuntimeError(numstat_res.stderr.strip() or f"无法计算提交范围 {base_sha}..{head_sha} 的 diff。")
            diff_range_args = two_dot
            short_range = f"{base_sha[:7]}..{head_sha[:7]}"

    name_status_res = run_git(top, ["diff", "--name-status", "-z", *diff_range_args])
    if name_status_res.returncode != 0:
        raise RuntimeError(name_status_res.stderr.strip() or "无法读取变更文件状态列表。")

    numstat_map = _parse_numstat_z(numstat_res.stdout)
    status_map = _parse_name_status_z(name_status_res.stdout)
    all_paths = sorted(set(numstat_map.keys()) | set(status_map.keys()))

    blocked_globs = list(DEFAULT_BLOCKED_GLOBS)
    if os.path.isfile(paths["db_path"]):
        conn = open_db(paths["db_path"], create=False)
        try:
            meta = get_meta(conn)
            blocked_globs = list(meta.get("blocked_globs") or DEFAULT_BLOCKED_GLOBS)
        finally:
            conn.close()
    sensitive_set = set(match_sensitive_files(all_paths, blocked_globs))

    files: list[dict[str, Any]] = []
    for p in all_paths:
        ns = numstat_map.get(p) or {"added": 0, "deleted": 0, "binary": False}
        files.append(
            {
                "path": p,
                "status": status_map.get(p, "M"),
                "added": int(ns["added"]),
                "deleted": int(ns["deleted"]),
                "binary": bool(ns["binary"]),
                "sensitive": p in sensitive_set,
            }
        )

    if base_sha:
        log_res = run_git(top, ["log", "-n", "30", "--format=%H%x09%s", f"{base_sha}..{head_sha}"])
    else:
        log_res = run_git(top, ["log", "-n", "30", "--format=%H%x09%s", head_sha])
    commits: list[dict[str, str]] = []
    if log_res.returncode == 0:
        for ln in log_res.stdout.splitlines():
            if not ln.strip():
                continue
            parts = ln.split("\t", 1)
            sha = parts[0].strip()
            if not sha:
                continue
            subject = parts[1] if len(parts) > 1 else ""
            commits.append(
                {
                    "sha": sha,
                    "short_sha": sha[:7],
                    "subject": subject,
                }
            )

    req_file = _norm_rel_path(args.file) if getattr(args, "file", None) else ""
    if not all_paths:
        selected_file = ""
    elif req_file and req_file in all_paths:
        selected_file = req_file
    else:
        selected_file = all_paths[0]

    patch = ""
    truncated = False
    if selected_file:
        patch_res = run_git(top, ["diff", f"-U{context}", *diff_range_args, "--", selected_file])
        if patch_res.returncode != 0:
            raise RuntimeError(patch_res.stderr.strip() or f"无法提取文件 {selected_file} 的统一 diff。")
        patch, truncated = _truncate_utf8_bytes(patch_res.stdout, max_bytes)

    return {
        "ok": True,
        "base_sha": base_sha,
        "head_sha": head_sha,
        "short_range": short_range,
        "commits": commits,
        "files": files,
        "selected_file": selected_file,
        "patch": patch,
        "truncated": truncated,
        "total_files": len(files),
    }


def _add_common_flags(sp: argparse.ArgumentParser) -> None:
    sp.add_argument("--cwd", default=argparse.SUPPRESS, help="Git 工作树目录")
    sp.add_argument("--json", action="store_true", default=argparse.SUPPRESS, help="输出 JSON")


def build_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(description="OMP + Tern Merge Queue SQLite WAL CLI")
    p.add_argument("--cwd", default=".", help="Git 工作树目录")
    p.add_argument("--expected-common-dir", help="拒绝向其他仓库写入面板操作")
    p.add_argument("--json", action="store_true", help="输出 JSON")

    sub = p.add_subparsers(dest="cmd", required=True)

    sp_status = sub.add_parser("status", help="读取合入队列完整状态快照")
    _add_common_flags(sp_status)
    sp_status.add_argument("--limit", type=int, default=50)

    sp_init = sub.add_parser("init", help="初始化当前仓库的共享合入队列")
    _add_common_flags(sp_init)
    sp_init.add_argument("--target-branch", default=None)
    sp_init.add_argument("--verify-cmd", default=None)
    sp_init.add_argument("--max-rounds", type=int, default=None)
    sp_init.add_argument("--blocked-globs", default=None)
    sp_init.add_argument("--merge-strategy", choices=["ff-first", "no-ff", "ff-only"], default=None)
    sp_init.add_argument("--limit", type=int, default=50)

    sp_hb = sub.add_parser("heartbeat", help="更新当前工作树 OMP/Tern 心跳")
    _add_common_flags(sp_hb)
    sp_hb.add_argument("--pid", type=int, default=None)
    sp_hb.add_argument("--session-id", default=None)
    sp_hb.add_argument("--join", action="store_true", help="显式绑定当前工作树与 OMP 会话，需 --session-id 和 --pid")
    sp_hb.add_argument("--pane", type=int, default=None)
    sp_hb.add_argument("--state", choices=["idle", "working", "offline"], default="idle")

    sp_member = sub.add_parser("panel-membership", help="请求指定 Tern 窗格内的 OMP 确认加入或退出团队")
    _add_common_flags(sp_member)
    sp_member.add_argument("--action", choices=("join", "leave"), required=True)
    sp_member.add_argument("--session-id", required=True)
    sp_member.add_argument("--pane", type=int, required=True)
    sp_member.add_argument("--branch", required=True)
    sp_member.add_argument("--worktree-path", required=True)

    sp_resume_member = sub.add_parser("reserve-resume", help="为已绑定的离线 OMP 会话预约一次人工恢复")
    _add_common_flags(sp_resume_member)
    sp_resume_member.add_argument("--session-id", required=True)
    sp_resume_member.add_argument("--branch", required=True)
    sp_resume_member.add_argument("--worktree-path")

    sp_sub = sub.add_parser("submit", help="提交当前分支 HEAD 进入串行审校队列")
    _add_common_flags(sp_sub)
    sp_sub.add_argument("--summary", default="")
    sp_sub.add_argument("--test-notes", default="")
    sp_sub.add_argument("--allow-dirty", action="store_true")

    sp_claim = sub.add_parser("claim", help="主分支原子认领下一条待审单据")
    _add_common_flags(sp_claim)
    sp_claim.add_argument("--pid", type=int, default=None)
    sp_claim.add_argument("--force", action="store_true")

    sp_verd = sub.add_parser("verdict", help="记录主分支审校结论")
    _add_common_flags(sp_verd)
    sp_verd.add_argument("--id", type=int, required=True)
    sp_verd.add_argument("--verdict", choices=["approved", "changes_requested", "blocked_human"], required=True)
    sp_verd.add_argument("--feedback", default="")

    sp_bm = sub.add_parser("begin-merge", help="在主分支工作树执行本地合入并进入门禁验证")
    _add_common_flags(sp_bm)
    sp_bm.add_argument("--id", type=int, required=True)
    sp_bm.add_argument("--pid", type=int, default=None)
    sp_bm.add_argument("--finalize-if-no-verify", action="store_true")

    sp_fv = sub.add_parser("finish-verify", help="记录门禁验证结果（失败则安全回滚主树）")
    _add_common_flags(sp_fv)
    sp_fv.add_argument("--id", type=int, required=True)
    sp_fv.add_argument("--passed", type=int, choices=[0, 1], required=True)
    sp_fv.add_argument("--log", default="")

    sp_app = sub.add_parser("approve", help="人工放行阻断单据")
    _add_common_flags(sp_app)
    sp_app.add_argument("--id", type=int, required=True)
    sp_app.add_argument("--direct-merge", action="store_true")
    sp_app.add_argument("--note", default="")

    sp_rej = sub.add_parser("reject", help="人工驳回单据")
    _add_common_flags(sp_rej)
    sp_rej.add_argument("--id", type=int, required=True)
    sp_rej.add_argument("--note", default="")

    sp_req = sub.add_parser("requeue", help="将单据重新置为排队待审")
    _add_common_flags(sp_req)
    sp_req.add_argument("--id", type=int, required=True)
    sp_req.add_argument("--note", default="")

    for gate in (sp_app, sp_rej, sp_req):
        gate.add_argument("--expected-head", help="仅操作当前看到的提交 SHA")

    sp_rework = sub.add_parser("rework", help="主分支向指定开发分支主动下发返工单")
    _add_common_flags(sp_rework)
    sp_rework.add_argument("--branch", required=True)
    sp_rework.add_argument("--feedback", required=True)

    sp_pause = sub.add_parser("pause", help="暂停自动合入流转")
    _add_common_flags(sp_pause)
    sp_pause.add_argument("--reason", default="")

    sp_resume = sub.add_parser("resume", help="恢复自动合入流转")
    _add_common_flags(sp_resume)

    sp_cfg = sub.add_parser("config", help="更新队列配置项")
    _add_common_flags(sp_cfg)
    sp_cfg.add_argument("--target-branch", default=None)
    sp_cfg.add_argument("--verify-cmd", default=None)
    sp_cfg.add_argument("--max-rounds", type=int, default=None)
    sp_cfg.add_argument("--judge-policy", choices=("strict", "tiered"), help="仅主分支：严格或分级审批")
    sp_cfg.add_argument("--blocked-globs", default=None)
    sp_cfg.add_argument("--member-agent", choices=["omp", "agy"], help="新成员默认程序（agy 跳过工具审批）")
    sp_cfg.add_argument("--member-fast", choices=["on", "off"], help="已绑定的 OMP 开发分支会话 Fast 设置")
    sp_cfg.add_argument("--merge-strategy", choices=["ff-first", "no-ff", "ff-only"], default=None)
    sp_cfg.add_argument("--todo-auto", default=None)
    sp_cfg.add_argument("--todo-cooldown", type=int, default=None)
    sp_cfg.add_argument("--todo-file", default=None)
    sp_cfg.add_argument("--stale-lock-ttl", type=int, default=None)

    sp_cw = sub.add_parser("consume-wakes", help="原子消费待处理的跨进程唤醒信号")
    _add_common_flags(sp_cw)
    sp_cw.add_argument("--role", choices=["main", "dev"], required=True)
    sp_cw.add_argument("--branch", default="")
    sp_cw.add_argument("--pid", type=int)
    sp_cw.add_argument("--session-id")

    sp_diff = sub.add_parser("diff", help="提取精确 Git 提交范围的文件清单与单文件统一 diff（不受工作树脏文件影响）")
    _add_common_flags(sp_diff)
    sp_diff.add_argument("--base", default="")
    sp_diff.add_argument("--head", required=True)
    sp_diff.add_argument("--file", default="")
    sp_diff.add_argument("--context", type=int, default=3)
    sp_diff.add_argument("--max-bytes", type=int, default=204800)

    sp_todo = sub.add_parser("todo", help="主分支 TODO.md 看板单写内核子命令")
    _add_common_flags(sp_todo)
    todo_sub = sp_todo.add_subparsers(dest="todo_cmd", required=True)

    sp_t_status = todo_sub.add_parser("status", help="只读查看看板任务与合格工作树池")
    _add_common_flags(sp_t_status)
    for status in (sp_status, sp_t_status):
        status.add_argument("--readonly", action="store_true", help="只读打开数据库，跳过迁移和过期认领回收")

    sp_t_sync = todo_sub.add_parser("sync", help="主分支双向校准 TODO.md 与 SQLite")
    _add_common_flags(sp_t_sync)
    sp_t_sync.add_argument("--init-board", action="store_true")

    sp_t_add = todo_sub.add_parser("add", help="主分支新建看板任务（可选一步派发）")
    _add_common_flags(sp_t_add)
    sp_t_add.add_argument("--title", required=True)
    sp_t_add.add_argument("--body", default="")
    sp_t_add.add_argument("--branch", default="")
    sp_t_add.add_argument("--assign", action="store_true")

    sp_t_assign = todo_sub.add_parser("assign", help="主分支将待做任务派发给空闲干净工作树")
    _add_common_flags(sp_t_assign)
    sp_t_assign.add_argument("--id", type=int, default=None)
    sp_t_assign.add_argument("--card-line", type=int, default=None)
    sp_t_assign.add_argument("--card-fingerprint", help="手填待做卡在列表中的内容指纹")
    sp_t_assign.add_argument("--branch", required=True)
    sp_t_assign.add_argument("--note", default="")

    sp_t_unbind = todo_sub.add_parser("unbind", help="主分支解除任务绑定或退回待做列")
    _add_common_flags(sp_t_unbind)
    sp_t_unbind.add_argument("--id", type=int, required=True)
    sp_t_unbind.add_argument("--requeue-board", action="store_true")
    sp_t_unbind.add_argument("--note", default="")

    sp_t_auto = todo_sub.add_parser("auto", help="切换主分支空闲自动领任务与冷却期")
    _add_common_flags(sp_t_auto)
    auto_grp = sp_t_auto.add_mutually_exclusive_group(required=False)
    auto_grp.add_argument("--on", action="store_true")
    auto_grp.add_argument("--off", action="store_true")
    sp_t_auto.add_argument("--cooldown", type=int, default=None)

    return p


def emit_json(payload: dict[str, Any]) -> None:
    raw = (json.dumps(payload, ensure_ascii=False) + "\n").encode("utf-8")
    if hasattr(sys.stdout, "buffer"):
        sys.stdout.buffer.write(raw)
        sys.stdout.buffer.flush()
    else:
        sys.stdout.write(raw.decode("utf-8"))
        sys.stdout.flush()


def main(argv: list[str] | None = None) -> int:
    for stream in (sys.stdout, sys.stderr):
        if hasattr(stream, "reconfigure"):
            try:
                stream.reconfigure(encoding="utf-8", errors="replace")
            except Exception:
                pass

    parser = build_parser()
    args = parser.parse_args(argv)
    try:
        if args.expected_common_dir is not None:
            current = resolve_repo_paths(args.cwd)["common_dir"]
            if os.path.normcase(current) != os.path.normcase(norm_path(args.expected_common_dir)):
                raise RuntimeError("工作树所属仓库已变化，请刷新队列后重试。")
        if args.cmd == "status":
            res = cmd_status(args)
        elif args.cmd == "init":
            res = cmd_init(args)
        elif args.cmd == "heartbeat":
            res = cmd_heartbeat(args)
        elif args.cmd == "panel-membership":
            res = cmd_panel_membership(args)
        elif args.cmd == "reserve-resume":
            res = cmd_reserve_resume(args)
        elif args.cmd == "submit":
            res = cmd_submit(args)
        elif args.cmd == "claim":
            res = cmd_claim(args)
        elif args.cmd == "verdict":
            res = cmd_verdict(args)
        elif args.cmd == "begin-merge":
            res = cmd_begin_merge(args)
        elif args.cmd == "finish-verify":
            res = cmd_finish_verify(args)
        elif args.cmd == "approve":
            res = cmd_human_gate(args, "approve")
        elif args.cmd == "reject":
            res = cmd_human_gate(args, "reject")
        elif args.cmd == "requeue":
            res = cmd_human_gate(args, "requeue")
        elif args.cmd == "rework":
            res = cmd_rework(args)
        elif args.cmd == "pause":
            res = cmd_pause_resume(args, True)
        elif args.cmd == "resume":
            res = cmd_pause_resume(args, False)
        elif args.cmd == "config":
            res = cmd_config(args)
        elif args.cmd == "consume-wakes":
            res = cmd_consume_wakes(args)
        elif args.cmd == "diff":
            res = cmd_diff(args)
        elif args.cmd == "todo":
            tb = _load_todo_board()
            if args.todo_cmd == "status":
                res = tb.cmd_todo_status(args.cwd, readonly=args.readonly)
            elif args.todo_cmd == "sync":
                res = tb.cmd_todo_sync(args.cwd, init_board=bool(args.init_board))
            elif args.todo_cmd == "add":
                res = tb.cmd_todo_add(
                    args.cwd,
                    title=args.title,
                    body=args.body,
                    branch=args.branch,
                    assign=bool(args.assign),
                )
            elif args.todo_cmd == "assign":
                res = tb.cmd_todo_assign(
                    args.cwd,
                    task_id=args.id,
                    card_line=args.card_line,
                    card_fingerprint=args.card_fingerprint,
                    branch=args.branch,
                    note=args.note,
                )
            elif args.todo_cmd == "unbind":
                res = tb.cmd_todo_unbind(
                    args.cwd,
                    task_id=args.id,
                    requeue_board=bool(args.requeue_board),
                    note=args.note,
                )
            elif args.todo_cmd == "auto":
                enabled: bool | None = True if args.on else (False if args.off else None)
                res = tb.cmd_todo_auto(args.cwd, enabled=enabled, cooldown_sec=args.cooldown)
            else:
                raise RuntimeError(f"不支持的 todo 子命令: {args.todo_cmd}")
        else:
            raise RuntimeError(f"不支持的子命令: {args.cmd}")
    except Exception as exc:
        emit_json({"ok": False, "error": str(exc)})
        return 1

    emit_json(res)
    return 0 if res.get("ok", True) else 1


if __name__ == "__main__":
    sys.exit(main())
