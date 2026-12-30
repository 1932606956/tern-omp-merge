#!/usr/bin/env python3
"""
主分支单一 TODO.md 看板写内核（零第三方依赖，Python 3.10+ 标准库）。

负责：
1. `.git/info/exclude` 幂等本地忽略与 Git 已追踪 Fail-Closed 保护；
2. TODO.md 无损增量解析与行级改写（保留 CRLF/LF、缩进子项与未映射自定义列）；
3. 原子写盘（同目录临时文件 + (mtime_ns, sha256) 并发编辑检测与自动重试一次）；
4. 5 条件开发工作树实时准入判定（含未跟踪文件与在途 MR/任务检查）；
5. `todo {status|sync|add|assign|unbind|auto}` 事务引擎与主分支非致命刷盘。
"""

from __future__ import annotations

import hashlib
import os
import re
import sqlite3
import sys
import time
from collections import Counter
from pathlib import Path
from typing import Any, Callable

_SCRIPT_DIR = os.path.dirname(os.path.abspath(__file__))
if _SCRIPT_DIR not in sys.path:
    sys.path.insert(0, _SCRIPT_DIR)

import merge_queue_cli as mq

DEFAULT_COLUMN_ALIASES: dict[str, list[str]] = {
    "todo": ["待做", "待办", "todo", "to do", "ready"],
    "in_progress": ["进行中", "处理中", "in progress", "doing"],
    "in_review": ["审校中", "待审校", "审核中", "in review", "review"],
    "done": ["已完成", "完成", "done", "completed"],
}

DEFAULT_COLUMN_HEADINGS: dict[str, str] = {
    "todo": "## 待做",
    "in_progress": "## 进行中",
    "in_review": "## 审校中",
    "done": "## 已完成",
}

DEFAULT_BOARD_TEMPLATE = (
    "# TODO\n\n"
    "## 待做\n\n"
    "## 进行中\n\n"
    "## 审校中\n\n"
    "## 已完成\n"
)

ACTIVE_TASK_STATUSES = ("ASSIGNED", "IN_PROGRESS", "IN_REVIEW", "BLOCKED")
TERMINAL_TASK_STATUSES = ("DONE", "CANCELLED", "REJECTED")

HEADING_H2_RE = re.compile(r"^##\s+(.+?)\s*$")
ANY_HEADING_RE = re.compile(r"^#{1,6}\s+")
COUNT_SUFFIX_RE = re.compile(r"\s*[\(\（]\s*\d+\s*[\)\）]\s*$")
CARD_RE = re.compile(r"^(\s*)-\s+\[([ xX])\]\s+(.+?)\s*$")
TAG_RE = re.compile(r"\s+\[T(\d+)(?:\s+([^\]]+))?\]\s*$")
BRANCH_IN_TAG_RE = re.compile(r"@([^\s#·⚠✕]+)")
MR_IN_TAG_RE = re.compile(r"#MR(\d+)")


class ConcurrentBoardEditError(RuntimeError):
    """写入 TODO.md 前检测到外部并发编辑且重试后仍冲突。"""


def _pre_replace_hook(todo_path: Path) -> None:
    """测试注入点：在原子 os.replace 前触发，用于模拟并发人工编辑。"""
    return None


def _norm_rel_todo_file(todo_file: str) -> str:
    if todo_file is None or not str(todo_file).strip():
        raise RuntimeError("todo_file 路径不能为空。")
    cleaned = mq._norm_rel_path(todo_file)
    if not cleaned:
        raise RuntimeError("todo_file 路径不能为空。")
    return cleaned


def resolve_todo_file_path(main_toplevel: str, todo_file: str) -> Path:
    """将 todo_file 解析为主工作树内的安全绝对路径，禁止路径穿越。"""
    raw = str(todo_file or "").strip()
    if not raw:
        raise RuntimeError("todo_file 路径不能为空。")
    if os.path.isabs(raw) or raw.startswith(("/", "\\")) or re.match(r"^[A-Za-z]:", raw):
        raise RuntimeError(f"todo_file 必须为相对主工作树的路径，不允许绝对路径: {todo_file}")
    rel = _norm_rel_todo_file(raw)
    if ".." in [seg for seg in rel.split("/") if seg]:
        raise RuntimeError(f"todo_file 禁止包含路径穿越段 '..': {todo_file}")
    root = Path(main_toplevel).resolve()
    target = (root / rel).resolve()
    try:
        target.relative_to(root)
    except ValueError as exc:
        raise RuntimeError(f"todo_file 越界主工作树根目录: {todo_file}") from exc
    if target == root:
        raise RuntimeError(f"todo_file 必须指向主工作树内的具体文件: {todo_file}")
    return target


def resolve_main_worktree(cwd: str, meta: dict[str, Any], worktrees: list[dict[str, Any]] | None = None) -> dict[str, Any] | None:
    wts = worktrees if worktrees is not None else mq.list_git_worktrees(cwd)
    target_br = meta["target_branch"]
    for wt in wts:
        if wt.get("branch") == target_br:
            return wt
    return None


def _assert_main_worktree_writer(paths: dict[str, Any], meta: dict[str, Any], action_desc: str) -> str:
    """严格主分支单写权校验：当前 --cwd 必须位于 target_branch 且为主工作树。"""
    mq.assert_main_branch(paths["toplevel"], meta, action_desc)
    main_wt = resolve_main_worktree(paths["toplevel"], meta)
    if main_wt and mq.worktree_key(main_wt["path"]) != mq.worktree_key(paths["toplevel"]):
        raise RuntimeError(f"必须在目标集成分支 {meta['target_branch']} 对应的主工作树执行{action_desc}。")
    return paths["toplevel"]


def ensure_todo_excluded(common_dir: str, todo_file: str) -> None:
    """幂等将 todo_file 写入 <git-common-dir>/info/exclude，不污染仓库 .gitignore。"""
    rel = _norm_rel_todo_file(todo_file)
    exclude_path = Path(common_dir) / "info" / "exclude"
    exclude_path.parent.mkdir(parents=True, exist_ok=True)
    existing = ""
    if exclude_path.is_file():
        existing = exclude_path.read_text(encoding="utf-8", errors="replace")
    candidates = {rel, f"/{rel}"}
    for line in existing.splitlines():
        stripped = line.strip()
        if stripped and not stripped.startswith("#") and stripped in candidates:
            return
    prefix = ""
    if existing and not existing.endswith("\n"):
        prefix = "\n"
    with open(exclude_path, "a", encoding="utf-8", newline="\n") as fh:
        fh.write(f"{prefix}{rel}\n")


def check_todo_tracked_warning(main_toplevel: str, todo_file: str) -> str:
    """只读检查 todo_file 是否被 Git 追踪；已追踪时返回告警说明，否则返回空串。"""
    rel = _norm_rel_todo_file(todo_file)
    res = mq.run_git(main_toplevel, ["ls-files", "--error-unmatch", "--", rel])
    if res.returncode == 0:
        return f"{rel} 已被 Git 追踪，拒绝自动写盘以免污染主分支工作树；请先执行 `git rm --cached {rel}`。"
    return ""


def assert_todo_untracked(main_toplevel: str, todo_file: str) -> None:
    """Fail-Closed 硬保护：若 todo_file 已被 Git 追踪，立即抛错拒绝写入。"""
    warning = check_todo_tracked_warning(main_toplevel, todo_file)
    if warning:
        raise RuntimeError(warning)


def _merge_column_aliases(custom_columns: dict[str, list[str]] | None = None) -> dict[str, list[str]]:
    merged: dict[str, list[str]] = {k: list(v) for k, v in DEFAULT_COLUMN_ALIASES.items()}
    if custom_columns:
        for role, names in custom_columns.items():
            if role in merged and isinstance(names, list):
                cleaned = [n.strip().lower() for n in names if isinstance(n, str) and n.strip()]
                if cleaned:
                    merged[role] = cleaned
    return merged


def _normalize_heading_name(heading: str) -> str:
    cleaned = COUNT_SUFFIX_RE.sub("", heading.strip()).strip().lower()
    return cleaned


def _map_heading_to_role(heading: str, aliases: dict[str, list[str]]) -> str | None:
    norm = _normalize_heading_name(heading)
    for role, names in aliases.items():
        for name in names:
            if norm == name.strip().lower():
                return role
    return None


def _card_fingerprint(title: str, body: str) -> str:
    raw = f"{title.strip()}\n{body.strip()}".encode("utf-8")
    return hashlib.sha256(raw).hexdigest()[:16]


def parse_todo_markdown(text: str, custom_columns: dict[str, list[str]] | None = None) -> dict[str, Any]:
    """无损解析 TODO.md 的二级列标题与复选框卡片（保留缩进子项与未映射自定义列）。"""
    aliases = _merge_column_aliases(custom_columns)
    newline = "\r\n" if "\r\n" in text else "\n"
    lines = text.splitlines()

    sections: list[dict[str, Any]] = []
    heading_indices: list[tuple[int, str]] = []
    for idx, line in enumerate(lines):
        m = HEADING_H2_RE.match(line)
        if m:
            heading_indices.append((idx, m.group(1).strip()))

    for pos, (h_idx, h_text) in enumerate(heading_indices):
        end_idx = heading_indices[pos + 1][0] if pos + 1 < len(heading_indices) else len(lines)
        role = _map_heading_to_role(h_text, aliases)
        sections.append(
            {
                "heading_line_idx": h_idx,
                "heading_line_no": h_idx + 1,
                "heading_text": h_text,
                "role": role,
                "content_start": h_idx + 1,
                "content_end": end_idx,
                "cards": [],
            }
        )

    all_cards: list[dict[str, Any]] = []
    for sec in sections:
        i = sec["content_start"]
        sec_end = sec["content_end"]
        while i < sec_end:
            line = lines[i]
            m = CARD_RE.match(line)
            if not m:
                i += 1
                continue
            indent_str = m.group(1)
            card_indent = len(indent_str)
            checked = m.group(2).lower() == "x"
            raw_title = m.group(3).strip()

            # Collect indented continuation lines (including internal blank lines followed by indented lines)
            j = i + 1
            while j < sec_end:
                nxt = lines[j]
                if nxt.strip() == "":
                    # Peek ahead for next non-blank line in section
                    k = j + 1
                    while k < sec_end and lines[k].strip() == "":
                        k += 1
                    if k < sec_end and not ANY_HEADING_RE.match(lines[k]):
                        nxt_indent = len(lines[k]) - len(lines[k].lstrip(" \t"))
                        if nxt_indent > card_indent:
                            j += 1
                            continue
                    break
                if ANY_HEADING_RE.match(nxt):
                    break
                cur_indent = len(nxt) - len(nxt.lstrip(" \t"))
                if cur_indent > card_indent:
                    j += 1
                    continue
                break

            body_lines = lines[i + 1 : j]
            body = "\n".join(body_lines)

            tag_match = TAG_RE.search(raw_title)
            task_id: int | None = None
            tag_branch = ""
            tag_mr_id: int | None = None
            clean_title = raw_title
            if tag_match:
                task_id = int(tag_match.group(1))
                rest = tag_match.group(2) or ""
                bm = BRANCH_IN_TAG_RE.search(rest)
                if bm:
                    tag_branch = bm.group(1)
                mm = MR_IN_TAG_RE.search(rest)
                if mm:
                    tag_mr_id = int(mm.group(1))
                clean_title = TAG_RE.sub("", raw_title).strip()

            card = {
                "start_idx": i,
                "end_idx": j,
                "line_no": i + 1,
                "indent": indent_str,
                "checked": checked,
                "raw_title": raw_title,
                "title": clean_title,
                "body": body,
                "body_lines": body_lines,
                "task_id": task_id,
                "tag_branch": tag_branch,
                "tag_mr_id": tag_mr_id,
                "column": sec["role"] or sec["heading_text"],
                "column_role": sec["role"],
                "section_heading": sec["heading_text"],
                "fingerprint": _card_fingerprint(clean_title, body),
            }
            sec["cards"].append(card)
            all_cards.append(card)
            i = j

    role_sections: dict[str, dict[str, Any]] = {}
    for sec in sections:
        if sec["role"] and sec["role"] not in role_sections:
            role_sections[sec["role"]] = sec

    return {
        "newline": newline,
        "lines": lines,
        "sections": sections,
        "role_sections": role_sections,
        "cards": all_cards,
    }


def format_card_tag(
    task_id: int,
    status: str,
    branch: str = "",
    mr_id: int | None = None,
    mr_status: str = "",
    mr_round: int = 1,
) -> str:
    parts = [f"T{task_id}"]
    if status != "PENDING" and branch:
        parts.append(f"@{branch}")
    if status != "PENDING" and mr_id is not None:
        parts.append(f"#MR{mr_id}")
    base = " ".join(parts)
    if status == "IN_REVIEW":
        return f"[{base} · 审校中]"
    if status in ("ASSIGNED", "IN_PROGRESS") and mr_status == "CHANGES_REQUESTED":
        return f"[{base} · 返工R{max(1, int(mr_round or 1))}]"
    if status == "BLOCKED":
        return f"[{base} ⚠ 待人工裁决]"
    if status == "REJECTED":
        return f"[{base} ✕ 已驳回]"
    return f"[{base}]"


def _format_card_header(indent: str, checked: bool, title: str, tag: str = "") -> str:
    box = "x" if checked else " "
    clean_title = title.strip()
    if tag:
        return f"{indent}- [{box}] {clean_title} {tag}"
    return f"{indent}- [{box}] {clean_title}"


def _format_body_lines(body: str, base_indent: str = "") -> list[str]:
    if not body:
        return []
    out: list[str] = []
    for ln in body.splitlines():
        if ln.strip() == "":
            out.append("")
        elif len(ln) > len(ln.lstrip(" \t")):
            out.append(ln)
        else:
            out.append(f"{base_indent}  {ln}")
    while out and out[-1] == "":
        out.pop()
    return out


def _find_section_insert_idx(lines: list[str], sec: dict[str, Any]) -> int:
    idx = sec["content_end"]
    while idx > sec["content_start"] and lines[idx - 1].strip() == "":
        idx -= 1
    return idx


def _ensure_role_section(lines: list[str], role: str, custom_columns: dict[str, list[str]] | None) -> tuple[list[str], dict[str, Any]]:
    parsed = parse_todo_markdown("\n".join(lines), custom_columns)
    if role in parsed["role_sections"]:
        return lines, parsed["role_sections"][role]
    heading = DEFAULT_COLUMN_HEADINGS.get(role, f"## {role}")
    new_lines = list(lines)
    if new_lines and new_lines[-1].strip() != "":
        new_lines.append("")
    new_lines.append(heading)
    parsed2 = parse_todo_markdown("\n".join(new_lines), custom_columns)
    return new_lines, parsed2["role_sections"][role]


def _append_card_to_role(
    text: str,
    role: str,
    title: str,
    body: str,
    checked: bool,
    tag: str,
    custom_columns: dict[str, list[str]] | None,
) -> str:
    newline = "\r\n" if "\r\n" in text else "\n"
    lines = text.splitlines()
    lines, sec = _ensure_role_section(lines, role, custom_columns)
    insert_idx = _find_section_insert_idx(lines, sec)
    card_lines = [_format_card_header("", checked, title, tag), *_format_body_lines(body, "")]
    lines[insert_idx:insert_idx] = card_lines
    return newline.join(lines) + newline


def _update_or_move_card(
    text: str,
    *,
    task_id: int | None = None,
    line_no: int | None = None,
    target_role: str | None = None,
    checked: bool = False,
    tag: str = "",
    custom_columns: dict[str, list[str]] | None = None,
) -> tuple[str, dict[str, Any] | None]:
    """精确行级更新或移动单张卡片，100% 保留其缩进子项与其他列。"""
    newline = "\r\n" if "\r\n" in text else "\n"
    parsed = parse_todo_markdown(text, custom_columns)
    lines = list(parsed["lines"])

    target_card: dict[str, Any] | None = None
    if task_id is not None:
        for c in parsed["cards"]:
            if c["task_id"] == task_id:
                target_card = c
                break
    elif line_no is not None:
        for c in parsed["cards"]:
            if c["line_no"] == line_no:
                target_card = c
                break
    if target_card is None:
        return text, None

    new_header = _format_card_header(target_card["indent"], checked, target_card["title"], tag)
    card_block = [new_header, *target_card["body_lines"]]

    cur_role = target_card["column_role"]
    effective_target_role = target_role
    if effective_target_role == "in_review" and "in_review" not in parsed["role_sections"]:
        effective_target_role = "in_progress"

    # Stay in place if no target role specified or already in target role
    if effective_target_role is None or cur_role == effective_target_role:
        lines[target_card["start_idx"] : target_card["end_idx"]] = card_block
        return newline.join(lines) + newline, target_card

    # Remove from old location
    start_i = target_card["start_idx"]
    end_i = target_card["end_idx"]
    del lines[start_i:end_i]

    # Ensure destination column exists (in_review already fell back to in_progress if missing)
    lines, dest_sec = _ensure_role_section(lines, effective_target_role, custom_columns)
    insert_idx = _find_section_insert_idx(lines, dest_sec)
    lines[insert_idx:insert_idx] = card_block
    return newline.join(lines) + newline, target_card


def _read_board_snapshot(todo_path: Path) -> tuple[bool, str, int, str]:
    if not todo_path.is_file():
        return False, "", 0, ""
    raw = todo_path.read_bytes()
    st = todo_path.stat()
    sha = hashlib.sha256(raw).hexdigest()
    # Strip UTF-8 BOM if externally introduced, always write back UTF-8 without BOM
    text = raw.decode("utf-8-sig")
    return True, text, st.st_mtime_ns, sha


def _atomic_update_board(
    todo_path: Path,
    transform_fn: Callable[[str, bool], str],
    max_retries: int = 1,
) -> tuple[str, bool]:
    """原子改写 TODO.md：同目录临时文件 + (mtime_ns, sha256) 并发校验并最多重试一次。"""
    for attempt in range(max_retries + 1):
        existed, orig_text, orig_mtime_ns, orig_sha = _read_board_snapshot(todo_path)
        new_text = transform_fn(orig_text, existed)
        if existed and new_text == orig_text:
            return orig_text, False

        tmp_path = todo_path.parent / f".{todo_path.name}.omp.tmp.{os.getpid()}.{time.time_ns()}"
        try:
            with open(tmp_path, "wb") as fh:
                fh.write(new_text.encode("utf-8"))
                fh.flush()
                try:
                    os.fsync(fh.fileno())
                except OSError:
                    pass

            _pre_replace_hook(todo_path)

            cur_existed, _, cur_mtime_ns, cur_sha = _read_board_snapshot(todo_path)
            conflict = False
            if existed != cur_existed:
                conflict = True
            elif existed and (cur_mtime_ns != orig_mtime_ns or cur_sha != orig_sha):
                conflict = True

            if conflict:
                try:
                    tmp_path.unlink(missing_ok=True)
                except OSError:
                    pass
                if attempt < max_retries:
                    continue
                raise ConcurrentBoardEditError(
                    f"{todo_path.name} 在写入期间被外部并发修改，自动重试一次后仍冲突；已保留人工编辑，请稍后重试 todo sync。"
                )

            os.replace(tmp_path, todo_path)
            return new_text, True
        except Exception:
            try:
                tmp_path.unlink(missing_ok=True)
            except OSError:
                pass
            raise

    raise ConcurrentBoardEditError(f"{todo_path.name} 并发写入冲突。")


def row_to_todo_task(row: sqlite3.Row) -> dict[str, Any]:
    d = dict(row)
    return {
        "id": int(d["id"]),
        "title": str(d.get("title") or ""),
        "body": str(d.get("body") or ""),
        "status": str(d.get("status") or "PENDING"),
        "source_column": str(d.get("source_column") or "todo"),
        "assigned_branch": str(d.get("assigned_branch") or ""),
        "assigned_worktree": str(d.get("assigned_worktree") or ""),
        "merge_request_id": int(d["merge_request_id"]) if d.get("merge_request_id") is not None else None,
        "origin": str(d.get("origin") or "board"),
        "note": str(d.get("note") or ""),
        "board_dirty": bool(d.get("board_dirty", 0)),
        "created_at": int(d.get("created_at") or 0),
        "updated_at": int(d.get("updated_at") or 0),
        "completed_at": int(d.get("completed_at") or 0),
    }


def _check_worktree_completely_clean(wt_path: str) -> tuple[bool, str]:
    """实时检查工作树是否完全干净（含未跟踪文件，绝不加 --untracked-files=no）。"""
    if not os.path.isdir(wt_path):
        return False, "工作树目录不存在"
    res = mq.run_git(wt_path, ["status", "--porcelain"])
    if res.returncode != 0:
        return False, "无法检查工作树 Git 状态"
    if res.stdout.strip():
        return False, "工作区有未提交修改或未跟踪文件"
    return True, ""


def evaluate_worktree_eligibility(
    conn: sqlite3.Connection,
    cwd: str,
    meta: dict[str, Any],
    worktrees: list[dict[str, Any]] | None = None,
) -> list[dict[str, Any]]:
    """结合 git worktree list、实时 git status --porcelain 与 SQLite 计算每个工作树的 5 条件准入状态。"""
    wts = worktrees if worktrees is not None else mq.list_git_worktrees(cwd)
    # 只读查看升级前的 v2 数据库时，旧心跳不能充当绑定。
    bindings = dict(conn.execute("SELECT worktree_key, session_id FROM session_bindings")) if mq.has_session_bindings(conn) else {}
    peer_rows = {
        r["worktree_key"]: dict(r)
        for r in conn.execute("SELECT * FROM peers ORDER BY role DESC, branch ASC")
    }

    # 切分支不能释放原树；原分支转到其他树时也不能接管旧任务。
    active_branches: set[str] = set()
    active_mrs: dict[str, sqlite3.Row] = {}
    mr_placeholders = ",".join("?" for _ in mq.ACTIVE_STATUSES)
    for r in conn.execute(
        "SELECT id, source_worktree, source_branch, status FROM merge_requests "
        f"WHERE status IN ({mr_placeholders}) ORDER BY id DESC", mq.ACTIVE_STATUSES,
    ):
        active_mrs.setdefault(mq.worktree_key(r["source_worktree"]), r)
        active_branches.add(r["source_branch"])

    active_tasks: dict[str, sqlite3.Row] = {}
    t_placeholders = ",".join("?" for _ in ACTIVE_TASK_STATUSES)
    for r in conn.execute(
        "SELECT id, title, assigned_worktree, assigned_branch, status FROM todo_tasks "
        f"WHERE status IN ({t_placeholders}) ORDER BY id DESC", ACTIVE_TASK_STATUSES,
    ):
        active_tasks.setdefault(mq.worktree_key(r["assigned_worktree"]), r)
        active_branches.add(r["assigned_branch"])

    branch_counts = Counter(wt.get("branch") for wt in wts)
    merged_peers: list[dict[str, Any]] = []
    seen_keys: set[str] = set()

    def _eval_peer(
        wkey: str,
        wpath: str,
        br: str,
        head_sha: str,
        pr: dict[str, Any],
        exists_in_git: bool,
    ) -> dict[str, Any]:
        session_id = bindings.get(wkey)
        pid = mq.online_peer_pid(pr, session_id, wkey, br) if exists_in_git else None
        online = pid is not None
        agent = ("agy" if session_id.startswith("agy:") else "omp") if session_id else None
        task = active_tasks.get(wkey)
        mr = active_mrs.get(wkey)
        role = "main" if br == meta["target_branch"] else "dev"
        agent_state = (pr.get("agent_state") or "idle") if online else "offline"
        dirty = bool(pr.get("dirty", 0))

        dispatchable = False
        reason = ""

        # Condition 1: dev role & valid branch (non-main, non-detached)
        if not exists_in_git:
            reason = "工作树已不存在"
        elif role == "main" or br == meta["target_branch"]:
            reason = f"主集成分支 {meta['target_branch']} 不可分配"
        elif not br or br == "(detached)":
            reason = "处于游离 HEAD 状态"
        elif branch_counts[br] > 1:
            reason = "多个工作树检出了同一分支，无法确定派发目标"
        # Condition 2: explicitly bound, online and idle
        elif not session_id:
            reason = "尚未绑定会话，请在工作树面板选择 OMP 或 agy"
        elif not online:
            reason = f"{agent} 离线"
        elif agent_state != "idle":
            reason = f"{agent} 忙碌中 ({agent_state})"
        else:
            # Condition 3: real-time clean check including untracked files
            is_clean, dirty_reason = _check_worktree_completely_clean(wpath)
            if not is_clean:
                dirty = True
                reason = dirty_reason
            # Conditions 4 and 5: neither the tree nor the branch can be in use.
            elif mr:
                reason = f"存在待处理合入单据 #MR{mr['id']} ({mr['status']})"
            elif task:
                reason = f"已有在途任务 [T{task['id']}] ({task['status']})"
            elif br in active_branches:
                reason = "该分支在其他工作树仍有在途任务或 MR"
            else:
                dispatchable = True
                reason = ""

        return {
            "worktree_key": wkey,
            "worktree_path": wpath,
            "branch": br,
            "role": role,
            "agent": agent,
            "pid": pid,
            "omp_pid": pid if agent == "omp" else None,
            "online": online,
            "session_id": session_id,
            "tern_pane": pr.get("tern_pane") if online else None,
            **({"active_task_id": task["id"], "active_task_title": task["title"]} if task else {}),
            **({"active_mr_id": mr["id"]} if mr else {}),
            "agent_state": agent_state,
            "head_sha": head_sha,
            "short_sha": head_sha[:7],
            "dirty": dirty,
            "updated_at": pr.get("updated_at") or 0,
            "exists_in_git": exists_in_git,
            "dispatchable": dispatchable,
            "ineligible_reason": reason,
        }

    for wt in wts:
        wkey = wt["key"]
        seen_keys.add(wkey)
        pr = peer_rows.get(wkey, {})
        br = wt.get("branch") or "(detached)"
        head_sha = wt.get("head_sha") or pr.get("head_sha") or ""
        merged_peers.append(_eval_peer(wkey, wt["path"], br, head_sha, pr, True))

    for wkey, pr in peer_rows.items():
        if wkey not in seen_keys:
            if wkey not in active_mrs and wkey not in active_tasks:
                continue
            br = pr.get("branch") or "(detached)"
            head_sha = pr.get("head_sha") or ""
            merged_peers.append(_eval_peer(wkey, pr.get("worktree_path") or "", br, head_sha, pr, False))

    return merged_peers


def _build_eligible_worktrees_list(evaluated_peers: list[dict[str, Any]]) -> list[dict[str, Any]]:
    eligible: list[dict[str, Any]] = []
    for p in evaluated_peers:
        if p.get("dispatchable"):
            eligible.append(
                {
                    "worktree_key": str(p["worktree_key"]),
                    "worktree_path": str(p["worktree_path"]),
                    "branch": str(p["branch"]),
                    "agent": p["agent"],
                    "omp_pid": p["omp_pid"],
                    "head_sha": str(p["head_sha"] or ""),
                    "short_sha": str(p["short_sha"] or ""),
                }
            )
    return eligible


def _build_wake_prompt(
    task_id: int,
    title: str,
    body: str,
    target_branch: str,
    todo_file: str,
    note: str = "",
) -> str:
    lines = [
        f"[看板派发任务] [T{task_id}] {title}",
    ]
    if body.strip():
        lines.append("")
        lines.append("任务详情：")
        lines.append(body.rstrip())
    if note.strip():
        lines.append("")
        lines.append(f"主分支备注：{note.strip()}")
    lines.extend(
        [
            "",
            "执行规范：",
            f"1. 开工前请先在当前分支同步最新 `{target_branch}`（如 `git merge {target_branch}` 或 `git rebase {target_branch}`）；",
            f"2. 严禁读写、修改或提交 `{todo_file}`（看板状态由主分支单写全权维护）；",
            "3. 完成实现与本地自测后提交 Commit，调用 `merge_submit`（或 `/merge-ready`）提单入队。",
        ]
    )
    return "\n".join(lines)


def build_todo_status_block(
    conn: sqlite3.Connection | None,
    paths: dict[str, Any],
    meta: dict[str, Any],
    worktrees: list[dict[str, Any]] | None = None,
    evaluated_peers: list[dict[str, Any]] | None = None,
) -> dict[str, Any]:
    """构建锁定跨层契约的 `todo` 聚合快照块。"""
    wts = worktrees if worktrees is not None else mq.list_git_worktrees(paths["toplevel"])
    main_wt = resolve_main_worktree(paths["toplevel"], meta, wts)
    main_top = main_wt["path"] if main_wt else paths["toplevel"]
    todo_file = meta.get("todo_file") or mq.DEFAULT_TODO_FILE
    custom_columns = meta.get("todo_columns") or {}

    exists = False
    tracked_warning = ""
    untracked_cards: list[dict[str, Any]] = []
    manual_cards: list[dict[str, Any]] = []
    try:
        todo_path = resolve_todo_file_path(main_top, todo_file)
        exists = todo_path.is_file()
        tracked_warning = check_todo_tracked_warning(main_top, todo_file)
        if exists:
            raw_text = todo_path.read_bytes().decode("utf-8-sig")
            parsed = parse_todo_markdown(raw_text, custom_columns)
            for c in parsed["cards"]:
                if c["task_id"] is not None or c["column_role"] is None:
                    continue
                column = "done" if c["checked"] else c["column_role"]
                cards = untracked_cards if column == "todo" else manual_cards
                cards.append(
                    {
                        "line_no": c["line_no"],
                        "title": c["title"],
                        "body": c["body"],
                        "column": column,
                        "fingerprint": c["fingerprint"],
                    }
                )
    except Exception as exc:
        tracked_warning = str(exc)

    tasks: list[dict[str, Any]] = []
    counts = {"pending": 0, "in_progress": 0, "in_review": 0, "blocked": 0, "done": 0}
    if conn is not None:
        # Only limit terminal rows. Count all completions in the same SQLite snapshot.
        task_rows = conn.execute(
            "WITH recent_history AS ("
            "  SELECT id FROM todo_tasks WHERE status IN ('DONE','CANCELLED','REJECTED') ORDER BY id DESC LIMIT 100"
            "), visible AS ("
            "  SELECT id, 0 AS history FROM todo_tasks WHERE status IN ('BLOCKED','IN_REVIEW','IN_PROGRESS','ASSIGNED','PENDING') "
            "  UNION ALL SELECT id, 1 FROM recent_history"
            ") "
            "SELECT t.*, v.history, (SELECT COUNT(*) FROM todo_tasks WHERE status = 'DONE') AS total_done, "
            "mr.status AS mr_status, mr.source_branch, mr.source_worktree, mr.base_sha, mr.head_sha "
            "FROM visible v JOIN todo_tasks t ON t.id = v.id LEFT JOIN merge_requests mr ON mr.id = t.merge_request_id "
            "ORDER BY v.history, t.id DESC"
        )
        for row in task_rows:
            task = row_to_todo_task(row)
            if row["history"]:
                counts["done"] = row["total_done"]
            else:
                status = task["status"]
                counts["in_progress" if status == "ASSIGNED" else status.lower()] += 1
            if row["mr_status"] is not None:
                task["merge_request"] = {
                    "id": task["merge_request_id"],
                    "status": row["mr_status"],
                    "source_branch": row["source_branch"],
                    "source_worktree": row["source_worktree"],
                    "base_sha": row["base_sha"],
                    "head_sha": row["head_sha"],
                }
            tasks.append(task)

    peers = evaluated_peers
    if peers is None and conn is not None:
        peers = evaluate_worktree_eligibility(conn, paths["toplevel"], meta, wts)
    eligible_worktrees = _build_eligible_worktrees_list(peers or [])

    progress = counts.copy()
    counts["untracked"] = len(untracked_cards)
    progress["pending"] += counts["untracked"]
    for card in manual_cards:
        progress[card["column"]] += 1

    return {
        "exists": exists,
        "todo_file": todo_file,
        "tracked_warning": tracked_warning,
        "auto_dispatch": bool(meta.get("todo_auto_dispatch", False)),
        "cooldown_sec": int(meta.get("todo_cooldown_sec", mq.DEFAULT_TODO_COOLDOWN_SEC)),
        "counts": counts,
        "progress": progress,
        "tasks": tasks,
        "untracked_cards": untracked_cards,
        "manual_cards": manual_cards,
        "eligible_worktrees": eligible_worktrees,
    }


def cmd_todo_status(cwd: str, *, readonly: bool = False) -> dict[str, Any]:
    paths = mq.resolve_repo_paths(cwd)
    wts = mq.list_git_worktrees(cwd)
    if not os.path.isfile(paths["db_path"]):
        meta = {
            "target_branch": "main",
            "todo_auto_dispatch": False,
            "todo_cooldown_sec": mq.DEFAULT_TODO_COOLDOWN_SEC,
            "todo_file": mq.DEFAULT_TODO_FILE,
            "todo_columns": {},
        }
        block = build_todo_status_block(None, paths, meta, wts, [])
        return {
            "ok": True,
            "initialized": False,
            **block,
            "peers": [],
            "board_columns": [],
        }

    conn = mq.open_db(paths["db_path"], readonly=readonly)
    try:
        if not readonly:
            mq.reconcile_stale_locks(conn)
            mq.reconcile_stale_peers(conn, paths["toplevel"], wts)
        conn.execute("BEGIN")
        meta = mq.get_meta(conn)
        peers = evaluate_worktree_eligibility(conn, paths["toplevel"], meta, wts)
        block = build_todo_status_block(conn, paths, meta, wts, peers)

        main_wt = resolve_main_worktree(paths["toplevel"], meta, wts)
        main_top = main_wt["path"] if main_wt else paths["toplevel"]
        board_columns: list[dict[str, Any]] = []
        try:
            todo_path = resolve_todo_file_path(main_top, meta["todo_file"])
            if todo_path.is_file():
                parsed = parse_todo_markdown(todo_path.read_bytes().decode("utf-8-sig"), meta["todo_columns"])
                for sec in parsed["sections"]:
                    board_columns.append(
                        {
                            "heading": sec["heading_text"],
                            "role": sec["role"],
                            "line_no": sec["heading_line_no"],
                            "card_count": len(sec["cards"]),
                        }
                    )
        except Exception:
            pass

        return {
            "ok": True,
            "initialized": True,
            **block,
            "peers": peers,
            "board_columns": board_columns,
        }
    finally:
        conn.close()


def _revoke_assignment(conn: sqlite3.Connection, task: sqlite3.Row) -> None:
    # Eligibility permits only one active assignment per branch. Delete its wake
    # even if just consumed: an asynchronous send failure must not re-arm it.
    if task["status"] in ACTIVE_TASK_STATUSES and task["assigned_branch"]:
        conn.execute(
            "DELETE FROM wake_signals WHERE id = (SELECT id FROM wake_signals "
            "WHERE target_role = 'dev' AND target_branch = ? AND kind = 'task_assigned' ORDER BY id DESC LIMIT 1)",
            (task["assigned_branch"],),
        )


def _reconcile_board_with_db(
    conn: sqlite3.Connection,
    todo_path: Path,
    meta: dict[str, Any],
    init_board: bool = False,
) -> dict[str, Any]:
    """在已持有 SQLite 写事务（BEGIN IMMEDIATE）下执行 TODO.md 与 todo_tasks 双向校准。"""
    custom_columns = meta.get("todo_columns") or {}
    if not todo_path.is_file():
        if not init_board:
            return {"created": False, "updated_cards": 0, "human_done": [], "human_deleted": []}
        _atomic_update_board(
            todo_path,
            lambda _orig, existed: _orig if existed else DEFAULT_BOARD_TEMPLATE,
        )
        return {"created": True, "updated_cards": 0, "human_done": [], "human_deleted": []}

    task_rows = conn.execute(
        "SELECT t.*, mr.status AS mr_status, mr.round AS mr_round "
        "FROM todo_tasks t "
        "LEFT JOIN merge_requests mr ON mr.id = t.merge_request_id "
        "WHERE t.board_dirty = 1 OR t.status NOT IN ('DONE', 'CANCELLED', 'REJECTED') "
        "ORDER BY t.id ASC"
    ).fetchall()

    ts = mq.now_ms()
    human_done: list[int] = []
    human_deleted: list[int] = []
    updated_cards_count = {"n": 0}
    db_updates: list[tuple[str, tuple[Any, ...]]] = []
    db_events: list[tuple[int | None, str, str, str | None, str | None, str]] = []

    def _transform(orig_text: str, _existed: bool) -> str:
        db_updates.clear()
        db_events.clear()
        human_done.clear()
        human_deleted.clear()
        updated_cards_count["n"] = 0

        parsed = parse_todo_markdown(orig_text, custom_columns)
        cards_by_tid = {c["task_id"]: c for c in parsed["cards"] if c["task_id"] is not None}
        cur_text = orig_text

        for r in task_rows:
            tid = int(r["id"])
            t_status = str(r["status"])
            dirty = int(r["board_dirty"] or 0)
            card = cards_by_tid.get(tid)

            if card is None:
                # Human deleted the card on TODO.md -> NEVER recreate; detach as CANCELLED
                if t_status not in ("DONE", "CANCELLED"):
                    db_updates.append(
                        (
                            "UPDATE todo_tasks SET status = 'CANCELLED', assigned_branch = '', assigned_worktree = '', "
                            "board_dirty = 0, updated_at = ?, completed_at = ? WHERE id = ?",
                            (ts, ts, tid),
                        )
                    )
                    db_events.append(
                        (r["merge_request_id"], "human", "todo_human_deleted", t_status, "CANCELLED", f"[T{tid}] 卡片已从看板删除，解除托管")
                    )
                    human_deleted.append(tid)
                elif dirty:
                    db_updates.append(("UPDATE todo_tasks SET board_dirty = 0, updated_at = ? WHERE id = ?", (ts, tid)))
                continue

            # Human manually checked [x] or dragged card into done column while SQLite task is not DONE
            if (card["checked"] or card["column_role"] == "done") and t_status != "DONE":
                db_updates.append(
                    (
                        "UPDATE todo_tasks SET status = 'DONE', board_dirty = 0, updated_at = ?, completed_at = ? WHERE id = ?",
                        (ts, ts, tid),
                    )
                )
                db_events.append(
                    (r["merge_request_id"], "human", "todo_human_done", t_status, "DONE", f"[T{tid}] 人工完成看板卡片，解除托管")
                )
                human_done.append(tid)
                continue

            # Keep SQLite title/body synced with manual edits on board
            if card["title"] != str(r["title"]) or card["body"] != str(r["body"]):
                db_updates.append(
                    (
                        "UPDATE todo_tasks SET title = ?, body = ?, card_fingerprint = ?, updated_at = ? WHERE id = ?",
                        (card["title"], card["body"], card["fingerprint"], ts, tid),
                    )
                )

            # Determine expected board representation from authoritative SQLite state
            branch = str(r["assigned_branch"] or "")
            mr_id = int(r["merge_request_id"]) if r["merge_request_id"] is not None else None
            mr_status = str(r["mr_status"] or "")
            mr_round = int(r["mr_round"] or 1)
            expected_checked = t_status == "DONE"
            expected_tag = format_card_tag(tid, t_status, branch, mr_id, mr_status, mr_round)

            target_role: str | None
            if t_status == "PENDING":
                target_role = "todo"
            elif t_status in ("ASSIGNED", "IN_PROGRESS"):
                target_role = "in_progress"
            elif t_status == "IN_REVIEW":
                target_role = "in_review"
            elif t_status in ("BLOCKED", "REJECTED"):
                target_role = None  # Stay in current column, NEVER push back to todo
            elif t_status == "DONE":
                target_role = "done"
            else:
                target_role = None

            next_text, _ = _update_or_move_card(
                cur_text,
                task_id=tid,
                target_role=target_role,
                checked=expected_checked,
                tag=expected_tag,
                custom_columns=custom_columns,
            )
            if next_text != cur_text:
                cur_text = next_text
                updated_cards_count["n"] += 1
            if dirty:
                db_updates.append(("UPDATE todo_tasks SET board_dirty = 0, updated_at = ? WHERE id = ?", (ts, tid)))

        return cur_text

    _atomic_update_board(todo_path, _transform)
    if human_done or human_deleted:
        detached = set(human_done + human_deleted)
        for task in task_rows:
            if task["id"] in detached:
                _revoke_assignment(conn, task)
    for sql, params in db_updates:
        conn.execute(sql, params)
    for ev in db_events:
        mq.log_event(conn, *ev)

    return {
        "created": False,
        "updated_cards": updated_cards_count["n"],
        "human_done": human_done,
        "human_deleted": human_deleted,
    }


def cmd_todo_sync(cwd: str, init_board: bool = False) -> dict[str, Any]:
    paths = mq.resolve_repo_paths(cwd)
    if not os.path.isfile(paths["db_path"]):
        raise RuntimeError("当前仓库尚未初始化合入队列，请先执行 init。")
    conn = mq.open_db(paths["db_path"], create=False)
    try:
        meta = mq.get_meta(conn)
        main_top = _assert_main_worktree_writer(paths, meta, "同步看板")
        ensure_todo_excluded(paths["common_dir"], meta["todo_file"])
        assert_todo_untracked(main_top, meta["todo_file"])
        todo_path = resolve_todo_file_path(main_top, meta["todo_file"])

        conn.execute("BEGIN IMMEDIATE")
        try:
            mq.reconcile_stale_locks(conn)
            summary = _reconcile_board_with_db(conn, todo_path, meta, init_board=init_board)
            conn.execute("COMMIT")
        except Exception:
            conn.execute("ROLLBACK")
            raise
    finally:
        conn.close()

    status_res = cmd_todo_status(cwd)
    return {
        **status_res,
        "sync": summary,
    }


def _find_eligible_peer_or_raise(
    conn: sqlite3.Connection,
    cwd: str,
    meta: dict[str, Any],
    branch: str,
) -> dict[str, Any]:
    peers = evaluate_worktree_eligibility(conn, cwd, meta)
    target = next((p for p in peers if p["branch"] == branch), None)
    if target is None:
        avail = ", ".join(p["branch"] for p in peers)
        raise RuntimeError(f"未找到分支 {branch} 对应的工作树（现有分支: {avail}）。")
    if not target["dispatchable"]:
        details = "; ".join(
            f"{p['branch']}: {'可用' if p['dispatchable'] else p['ineligible_reason']}"
            for p in peers
            if p["role"] != "main"
        )
        raise RuntimeError(
            f"分支 {branch} 当前不可分配任务：{target['ineligible_reason']}。（开发工作树池状态: {details or '无开发工作树'}）"
        )
    return target


def cmd_todo_add(
    cwd: str,
    title: str,
    body: str = "",
    branch: str = "",
    assign: bool = False,
) -> dict[str, Any]:
    clean_title = (title or "").strip()
    if not clean_title:
        raise RuntimeError("新建看板任务必须提供非空标题 (--title)。")
    clean_body = (body or "").rstrip()
    target_branch = (branch or "").strip()
    if assign and not target_branch:
        raise RuntimeError("使用 --assign 一步派发时必须指定 --branch。")

    paths = mq.resolve_repo_paths(cwd)
    if not os.path.isfile(paths["db_path"]):
        raise RuntimeError("当前仓库尚未初始化合入队列，请先执行 init。")

    conn = mq.open_db(paths["db_path"], create=False)
    try:
        meta = mq.get_meta(conn)
        main_top = _assert_main_worktree_writer(paths, meta, "新建看板任务")
        ensure_todo_excluded(paths["common_dir"], meta["todo_file"])
        assert_todo_untracked(main_top, meta["todo_file"])
        todo_path = resolve_todo_file_path(main_top, meta["todo_file"])

        conn.execute("BEGIN IMMEDIATE")
        try:
            mq.reconcile_stale_locks(conn)
            target_peer: dict[str, Any] | None = None
            if assign:
                target_peer = _find_eligible_peer_or_raise(conn, main_top, meta, target_branch)

            ts = mq.now_ms()
            status = "IN_PROGRESS" if assign else "PENDING"
            assigned_wt = target_peer["worktree_path"] if target_peer else ""
            assigned_br = target_branch if assign else ""
            fp = _card_fingerprint(clean_title, clean_body)

            cur = conn.execute(
                "INSERT INTO todo_tasks("
                "title, body, status, source_column, assigned_branch, assigned_worktree, "
                "merge_request_id, card_fingerprint, origin, note, board_dirty, created_at, updated_at, completed_at"
                ") VALUES(?, ?, ?, 'todo', ?, ?, NULL, ?, 'main_command', '', 0, ?, ?, 0)",
                (clean_title, clean_body, status, assigned_br, assigned_wt, fp, ts, ts),
            )
            tid = int(cur.lastrowid)
            tag = format_card_tag(tid, status, assigned_br)
            dest_role = "in_progress" if assign else "todo"
            custom_columns = meta.get("todo_columns") or {}

            def _transform(orig_text: str, existed: bool) -> str:
                base_text = orig_text if existed else DEFAULT_BOARD_TEMPLATE
                return _append_card_to_role(
                    base_text,
                    dest_role,
                    clean_title,
                    clean_body,
                    checked=False,
                    tag=tag,
                    custom_columns=custom_columns,
                )

            _atomic_update_board(todo_path, _transform)

            wake_prompt = ""
            dev_pid: int | None = None
            if assign and target_peer:
                wake_prompt = _build_wake_prompt(tid, clean_title, clean_body, meta["target_branch"], meta["todo_file"])
                mq.enqueue_wake(conn, "dev", assigned_br, None, "task_assigned", wake_prompt)
                dev_pid = target_peer["omp_pid"]
                mq.log_event(conn, None, "main", "todo_add_assign", None, "IN_PROGRESS", f"[T{tid}] -> {assigned_br}: {clean_title}")
            else:
                mq.log_event(conn, None, "main", "todo_add", None, "PENDING", f"[T{tid}] {clean_title}")

            row = conn.execute("SELECT * FROM todo_tasks WHERE id = ?", (tid,)).fetchone()
            conn.execute("COMMIT")
            res: dict[str, Any] = {
                "ok": True,
                "task": row_to_todo_task(row),
                "dev_omp_pid": dev_pid,
            }
            if wake_prompt:
                res["wake_prompt"] = wake_prompt
            return res
        except Exception:
            conn.execute("ROLLBACK")
            raise
    finally:
        conn.close()


def cmd_todo_assign(
    cwd: str,
    task_id: int | None,
    card_line: int | None,
    branch: str,
    note: str = "",
    card_fingerprint: str | None = None,
) -> dict[str, Any]:
    target_branch = (branch or "").strip()
    if not target_branch:
        raise RuntimeError("派发任务必须指定目标开发分支 (--branch)。")

    norm_task_id = int(task_id) if task_id is not None and int(task_id) > 0 else None
    norm_card_line = int(card_line) if card_line is not None and int(card_line) > 0 else None

    if norm_task_id is None and norm_card_line is None:
        raise RuntimeError("必须指定有效的正整数 --id 或 --card-line 之一。")

    paths = mq.resolve_repo_paths(cwd)
    if not os.path.isfile(paths["db_path"]):
        raise RuntimeError("当前仓库尚未初始化合入队列，请先执行 init。")

    conn = mq.open_db(paths["db_path"], create=False)
    try:
        meta = mq.get_meta(conn)
        main_top = _assert_main_worktree_writer(paths, meta, "派发看板任务")
        ensure_todo_excluded(paths["common_dir"], meta["todo_file"])
        assert_todo_untracked(main_top, meta["todo_file"])
        todo_path = resolve_todo_file_path(main_top, meta["todo_file"])
        if not todo_path.is_file():
            raise RuntimeError(f"看板文件 {meta['todo_file']} 不存在，请先创建卡片或执行 todo sync --init-board。")

        custom_columns = meta.get("todo_columns") or {}
        clean_note = (note or "").strip()

        conn.execute("BEGIN IMMEDIATE")
        try:
            mq.reconcile_stale_locks(conn)
            target_peer = _find_eligible_peer_or_raise(conn, main_top, meta, target_branch)

            raw_text = todo_path.read_bytes().decode("utf-8-sig")
            parsed = parse_todo_markdown(raw_text, custom_columns)
            ts = mq.now_ms()

            effective_tid = norm_task_id
            card_for_line: dict[str, Any] | None = None
            if norm_card_line is not None:
                card_for_line = next((c for c in parsed["cards"] if c["line_no"] == norm_card_line), None)
                if card_for_line is None:
                    raise RuntimeError(f"在 {meta['todo_file']} 第 {norm_card_line} 行未找到有效任务卡片。")
                if card_for_line["column_role"] != "todo":
                    raise RuntimeError(f"第 {norm_card_line} 行卡片不在待做列中，禁止派发。")
                if card_for_line["checked"]:
                    raise RuntimeError(f"第 {norm_card_line} 行卡片已勾选完成，无法派发。")
                if norm_task_id is not None:
                    if card_for_line["task_id"] is None:
                        raise RuntimeError(
                            f"同时指定了 --id={norm_task_id} 与 --card-line={norm_card_line}，"
                            f"但第 {norm_card_line} 行卡片尚未绑定 [T{norm_task_id}]，两者指向不一致。"
                        )
                    if int(card_for_line["task_id"]) != norm_task_id:
                        raise RuntimeError(
                            f"同时指定了 --id={norm_task_id} 与 --card-line={norm_card_line}，"
                            f"但第 {norm_card_line} 行卡片属于 [T{card_for_line['task_id']}]，两者指向不一致。"
                        )
                    effective_tid = norm_task_id
                elif not card_fingerprint or card_for_line["task_id"] is not None or card_for_line["fingerprint"] != card_fingerprint:
                    raise RuntimeError(f"第 {norm_card_line} 行手填卡指纹缺失或不一致，请刷新看板后按最新行号与指纹派发。")

            if effective_tid is not None:
                row = conn.execute("SELECT * FROM todo_tasks WHERE id = ?", (effective_tid,)).fetchone()
                if row is None:
                    raise RuntimeError(f"未找到看板任务 [T{effective_tid}]。")
                if row["status"] != "PENDING":
                    raise RuntimeError(f"任务 [T{effective_tid}] 当前状态为 {row['status']}，仅 PENDING 任务可派发。")
                matched_card = next((c for c in parsed["cards"] if c["task_id"] == effective_tid), None)
                if matched_card is None:
                    raise RuntimeError(f"在 {meta['todo_file']} 中未找到任务 [T{effective_tid}] 对应的卡片。")
                if matched_card["checked"] or matched_card["column_role"] != "todo":
                    raise RuntimeError(f"任务 [T{effective_tid}] 已完成或不在待做列，请先同步看板。")
                title = matched_card["title"]
                body = matched_card["body"]
                conn.execute(
                    "UPDATE todo_tasks SET title = ?, body = ?, status = 'IN_PROGRESS', "
                    "assigned_branch = ?, assigned_worktree = ?, note = ?, board_dirty = 0, updated_at = ? WHERE id = ?",
                    (title, body, target_branch, target_peer["worktree_path"], clean_note, ts, effective_tid),
                )
                tag = format_card_tag(effective_tid, "IN_PROGRESS", target_branch)

                def _transform_existing(orig_text: str, _existed: bool) -> str:
                    updated_text, found = _update_or_move_card(
                        orig_text,
                        task_id=effective_tid,
                        target_role="in_progress",
                        checked=False,
                        tag=tag,
                        custom_columns=custom_columns,
                    )
                    if (not found or found["checked"] or found["column_role"] != "todo"
                            or found["fingerprint"] != matched_card["fingerprint"]):
                        raise RuntimeError(f"任务 [T{effective_tid}] 在派发期间发生变更，请刷新看板。")
                    return updated_text

                _atomic_update_board(todo_path, _transform_existing)
                tid = effective_tid
            else:
                assert card_for_line is not None
                title = card_for_line["title"]
                body = card_for_line["body"]
                fp = card_for_line["fingerprint"]
                cur = conn.execute(
                    "INSERT INTO todo_tasks("
                    "title, body, status, source_column, assigned_branch, assigned_worktree, "
                    "merge_request_id, card_fingerprint, origin, note, board_dirty, created_at, updated_at, completed_at"
                    ") VALUES(?, ?, 'IN_PROGRESS', 'todo', ?, ?, NULL, ?, 'board', ?, 0, ?, ?, 0)",
                    (title, body, target_branch, target_peer["worktree_path"], fp, clean_note, ts, ts),
                )
                tid = int(cur.lastrowid)
                tag = format_card_tag(tid, "IN_PROGRESS", target_branch)

                def _transform_untracked(orig_text: str, _existed: bool) -> str:
                    updated_text, found = _update_or_move_card(
                        orig_text,
                        line_no=norm_card_line,
                        target_role="in_progress",
                        checked=False,
                        tag=tag,
                        custom_columns=custom_columns,
                    )
                    if (not found or found["checked"] or found["column_role"] != "todo"
                            or found["task_id"] is not None or found["fingerprint"] != card_fingerprint):
                        raise RuntimeError(f"第 {norm_card_line} 行卡片已变更或被移除，无法派发。")
                    return updated_text

                _atomic_update_board(todo_path, _transform_untracked)

            wake_prompt = _build_wake_prompt(tid, title, body, meta["target_branch"], meta["todo_file"], clean_note)
            v3_mod = mq._load_v3()
            v3_mod.set_peer_standby(conn, target_branch, False)
            v3_mod.clear_member_wake_dedup(conn, branch=target_branch, todo_task_id=tid, reason="task_assigned")
            mq.enqueue_wake(conn, "dev", target_branch, None, "task_assigned", wake_prompt)
            mq.log_event(conn, None, "main", "todo_assign", "PENDING", "IN_PROGRESS", f"[T{tid}] -> {target_branch}: {title}")

            updated_row = conn.execute("SELECT * FROM todo_tasks WHERE id = ?", (tid,)).fetchone()
            conn.execute("COMMIT")
            return {
                "ok": True,
                "task": row_to_todo_task(updated_row),
                "dev_omp_pid": target_peer["omp_pid"],
                "wake_prompt": wake_prompt,
            }
        except Exception:
            conn.execute("ROLLBACK")
            raise
    finally:
        conn.close()


def cmd_todo_unbind(
    cwd: str,
    task_id: int,
    requeue_board: bool = False,
    note: str = "",
) -> dict[str, Any]:
    paths = mq.resolve_repo_paths(cwd)
    if not os.path.isfile(paths["db_path"]):
        raise RuntimeError("当前仓库尚未初始化合入队列，请先执行 init。")

    conn = mq.open_db(paths["db_path"], create=False)
    try:
        meta = mq.get_meta(conn)
        main_top = _assert_main_worktree_writer(paths, meta, "解绑看板任务")
        ensure_todo_excluded(paths["common_dir"], meta["todo_file"])
        assert_todo_untracked(main_top, meta["todo_file"])
        todo_path = resolve_todo_file_path(main_top, meta["todo_file"])
        custom_columns = meta.get("todo_columns") or {}
        clean_note = (note or "").strip()

        conn.execute("BEGIN IMMEDIATE")
        try:
            row = conn.execute("SELECT * FROM todo_tasks WHERE id = ?", (task_id,)).fetchone()
            if row is None:
                raise RuntimeError(f"未找到看板任务 [T{task_id}]。")
            old_st = str(row["status"])
            if old_st in ("DONE", "CANCELLED"):
                raise RuntimeError(f"任务 [T{task_id}] 已处于终态 {old_st}，无需解绑。")

            ts = mq.now_ms()
            old_branch = str(row["assigned_branch"] or "")
            _revoke_assignment(conn, row)
            mq._load_v3().expire_collab_for_task_or_branch(conn, branch=old_branch or None, todo_task_id=task_id, reason="任务已解绑")
            conn.execute("UPDATE merge_requests SET todo_task_id = NULL WHERE todo_task_id = ?", (task_id,))
            if requeue_board:
                new_st = "PENDING"
                conn.execute(
                    "UPDATE todo_tasks SET status = 'PENDING', assigned_branch = '', assigned_worktree = '', "
                    "merge_request_id = NULL, note = ?, board_dirty = 0, completed_at = 0, updated_at = ? WHERE id = ?",
                    (clean_note or str(row["note"] or ""), ts, task_id),
                )
            else:
                new_st = "CANCELLED"
                conn.execute(
                    "UPDATE todo_tasks SET status = 'CANCELLED', assigned_branch = '', assigned_worktree = '', "
                    "merge_request_id = NULL, note = ?, board_dirty = 0, updated_at = ?, completed_at = ? WHERE id = ?",
                    (clean_note or str(row["note"] or ""), ts, ts, task_id),
                )

            if todo_path.is_file():
                tag = format_card_tag(task_id, "PENDING") if requeue_board else ""
                dest_role = "todo" if requeue_board else None

                def _transform(orig_text: str, _existed: bool) -> str:
                    updated_text, _ = _update_or_move_card(
                        orig_text,
                        task_id=task_id,
                        target_role=dest_role,
                        checked=False,
                        tag=tag,
                        custom_columns=custom_columns,
                    )
                    return updated_text

                _atomic_update_board(todo_path, _transform)

            mq.log_event(
                conn,
                row["merge_request_id"],
                "human",
                "todo_unbind",
                old_st,
                new_st,
                clean_note or ("退回待做列" if requeue_board else "取消托管"),
            )
            updated_row = conn.execute("SELECT * FROM todo_tasks WHERE id = ?", (task_id,)).fetchone()
            conn.execute("COMMIT")
            return {
                "ok": True,
                "task": row_to_todo_task(updated_row),
            }
        except Exception:
            conn.execute("ROLLBACK")
            raise
    finally:
        conn.close()


def cmd_todo_auto(
    cwd: str,
    enabled: bool | None,
    cooldown_sec: int | None,
) -> dict[str, Any]:
    if enabled is None and cooldown_sec is None:
        raise RuntimeError("请指定 --on、--off 或 --cooldown <秒数>。")
    paths = mq.resolve_repo_paths(cwd)
    if not os.path.isfile(paths["db_path"]):
        raise RuntimeError("当前仓库尚未初始化合入队列，请先执行 init。")

    conn = mq.open_db(paths["db_path"], create=False)
    try:
        meta = mq.get_meta(conn)
        _assert_main_worktree_writer(paths, meta, "配置看板自动值守")

        conn.execute("BEGIN IMMEDIATE")
        try:
            updates: dict[str, str] = {}
            if enabled is not None:
                updates["todo_auto_dispatch"] = "1" if enabled else "0"
            if cooldown_sec is not None:
                updates["todo_cooldown_sec"] = str(max(0, int(cooldown_sec)))
            mq.set_meta(conn, updates)
            new_meta = mq.get_meta(conn)
            mq.log_event(
                conn,
                None,
                "human",
                "todo_auto",
                None,
                None,
                f"auto_dispatch={new_meta['todo_auto_dispatch']}, cooldown_sec={new_meta['todo_cooldown_sec']}",
            )
            conn.execute("COMMIT")
        except Exception:
            conn.execute("ROLLBACK")
            raise
        mq.sync_policy_file(paths["policy_path"], new_meta)
        return {
            "ok": True,
            "auto_dispatch": new_meta["todo_auto_dispatch"],
            "cooldown_sec": new_meta["todo_cooldown_sec"],
            "meta": new_meta,
        }
    finally:
        conn.close()


def try_flush_board_nonfatal(cwd: str) -> str | None:
    """阶段二非致命内联刷盘：仅在主分支且存在 board_dirty=1 任务时刷盘 TODO.md；失败只返回告警不抛错。"""
    try:
        paths = mq.resolve_repo_paths(cwd)
        if not os.path.isfile(paths["db_path"]):
            return None
        conn = mq.open_db(paths["db_path"], create=False)
        try:
            meta = mq.get_meta(conn)
            cur_branch, _, _ = mq.current_branch_and_head(paths["toplevel"])
            if cur_branch != meta["target_branch"]:
                return None
            dirty_row = conn.execute("SELECT 1 FROM todo_tasks WHERE board_dirty = 1 LIMIT 1").fetchone()
            if dirty_row is None:
                return None
            todo_path = resolve_todo_file_path(paths["toplevel"], meta["todo_file"])
            if not todo_path.is_file():
                return None
        finally:
            conn.close()
        cmd_todo_sync(cwd, init_board=False)
        return None
    except Exception as exc:
        return str(exc)
