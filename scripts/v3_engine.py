#!/usr/bin/env python3
"""
V3 扩展引擎（纯 Python 3.10+ 标准库），由 scripts/merge_queue_cli.py 引入。

职责：
- Schema 增量幂等迁移（保持 SCHEMA_VERSION="2" 兼容既有契约）与历史任务链回填；
- 任务链身份（task_chains）、8 类返工原因、结构化 findings、多类独立预算与停滞检测；
- 10 类 blocked_reason、受控人工恢复（extend_rework / safety_return / supplement_evidence / cancel_chain）；
- 独立只读预审凭证校验（candidate_sha / target_head_sha / diff_hash）；
- 成员协作请求（collab_requests）、编测资源租约与互斥（resource_leases）；
- 团队值守可观测性快照（observability）与质量统计（compute_quality_stats）。
"""

from __future__ import annotations

import hashlib
import json
import os
import re
import sqlite3
import time
from typing import Any
from uuid import uuid4

REWORK_CATEGORIES = (
    "UNRESOLVED",
    "REGRESSION",
    "REVIEW_MISSED",
    "BASE_CHANGED",
    "EVIDENCE_MISSING",
    "SAFETY_BLOCK",
    "DECISION_REQUIRED",
    "INFRASTRUCTURE_ERROR",
)
REWORK_CATEGORIES_SET = frozenset(REWORK_CATEGORIES)

BLOCKED_REASONS = (
    "ROUND_LIMIT",
    "PRE_REVIEW_LIMIT",
    "EVIDENCE_LIMIT",
    "NO_PROGRESS",
    "SAFETY_RISK",
    "USER_DECISION",
    "MERGE_CONFLICT",
    "VERIFY_FAILED",
    "INFRASTRUCTURE_FAILURE",
    "PERMISSION_REQUIRED",
)
BLOCKED_REASONS_SET = frozenset(BLOCKED_REASONS)

COLLAB_REQ_TYPES = (
    "plan_confirm",
    "interface_coord",
    "resource_build",
    "resource_regression",
    "resource_release",
    "build_test_failed",
    "blocked",
    "decision_needed",
    "execution_error",
    "human_intervention",
    "recovery_proposal",
)
COLLAB_REQ_TYPES_SET = frozenset(COLLAB_REQ_TYPES)

RESOURCE_KINDS = ("build", "regression", "main_verify")
RESOURCE_STATUSES = ("QUEUED", "GRANTED", "VERIFY_NEEDED", "RELEASED", "CANCELLED")

DEFAULT_ROUND_POLICY = "legacy"
DEFAULT_MAX_DEV_REVIEWS = 5
DEFAULT_MAX_REVIEW_MISSED = 2
DEFAULT_MAX_BASE_CHANGED = 2
DEFAULT_MAX_EVIDENCE_SUPPLEMENTS = 2
DEFAULT_MAX_INFRA_RETRIES = 2
DEFAULT_MAX_TOTAL_ROUNDS = 8
DEFAULT_PRE_REVIEW_ENABLED = False
DEFAULT_PRE_REVIEW_REQUIRED = False
DEFAULT_PRE_REVIEW_MAX_ROUNDS = 3
DEFAULT_PRE_REVIEW_TIMEOUT_SEC = 90
DEFAULT_PRE_REVIEW_MAX_CONCURRENCY = 2
DEFAULT_WATCHDOG_ENABLED = True
DEFAULT_WATCHDOG_INTERVAL_SEC = 20
DEFAULT_WATCHDOG_STALL_SEC = 60
DEFAULT_WAKE_COALESCE_SEC = 3
DEFAULT_RESOURCE_BUILD_SLOTS = 2
DEFAULT_RESOURCE_REGRESSION_EXCLUSIVE = True
DEFAULT_RESOURCE_LEASE_WARN_SEC = 900

V3_CONFIG_DEFAULTS: dict[str, Any] = {
    "round_policy": DEFAULT_ROUND_POLICY,
    "max_dev_reviews": DEFAULT_MAX_DEV_REVIEWS,
    "max_review_missed": DEFAULT_MAX_REVIEW_MISSED,
    "max_base_changed": DEFAULT_MAX_BASE_CHANGED,
    "max_evidence_supplements": DEFAULT_MAX_EVIDENCE_SUPPLEMENTS,
    "max_infra_retries": DEFAULT_MAX_INFRA_RETRIES,
    "max_total_rounds": DEFAULT_MAX_TOTAL_ROUNDS,
    "pre_review_enabled": DEFAULT_PRE_REVIEW_ENABLED,
    "pre_review_required": DEFAULT_PRE_REVIEW_REQUIRED,
    "pre_review_max_rounds": DEFAULT_PRE_REVIEW_MAX_ROUNDS,
    "pre_review_timeout_sec": DEFAULT_PRE_REVIEW_TIMEOUT_SEC,
    "pre_review_max_concurrency": DEFAULT_PRE_REVIEW_MAX_CONCURRENCY,
    "watchdog_enabled": DEFAULT_WATCHDOG_ENABLED,
    "watchdog_interval_sec": DEFAULT_WATCHDOG_INTERVAL_SEC,
    "watchdog_stall_sec": DEFAULT_WATCHDOG_STALL_SEC,
    "wake_coalesce_sec": DEFAULT_WAKE_COALESCE_SEC,
    "resource_build_slots": DEFAULT_RESOURCE_BUILD_SLOTS,
    "resource_regression_exclusive": DEFAULT_RESOURCE_REGRESSION_EXCLUSIVE,
    "resource_lease_warn_sec": DEFAULT_RESOURCE_LEASE_WARN_SEC,
}

V3_PORTABLE_FIELDS = tuple(V3_CONFIG_DEFAULTS.keys())

V3_SCHEMA_SQL = """
CREATE TABLE IF NOT EXISTS task_chains (
    chain_id TEXT PRIMARY KEY,
    todo_task_id INTEGER,
    source_branch TEXT NOT NULL DEFAULT '',
    target_branch TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'ACTIVE',
    blocked_reason TEXT NOT NULL DEFAULT '',
    dev_reviews_used INTEGER NOT NULL DEFAULT 0,
    dev_reworks_used INTEGER NOT NULL DEFAULT 0,
    review_missed_used INTEGER NOT NULL DEFAULT 0,
    base_changed_used INTEGER NOT NULL DEFAULT 0,
    evidence_supplements_used INTEGER NOT NULL DEFAULT 0,
    infra_retries_used INTEGER NOT NULL DEFAULT 0,
    pre_reviews_used INTEGER NOT NULL DEFAULT 0,
    total_formal_rounds INTEGER NOT NULL DEFAULT 0,
    extra_dev_rounds_granted INTEGER NOT NULL DEFAULT 0,
    extra_pre_rounds_granted INTEGER NOT NULL DEFAULT 0,
    extra_evidence_granted INTEGER NOT NULL DEFAULT 0,
    open_findings_json TEXT NOT NULL DEFAULT '[]',
    resolved_findings_json TEXT NOT NULL DEFAULT '[]',
    last_reviewed_sha TEXT NOT NULL DEFAULT '',
    last_reviewed_base_sha TEXT NOT NULL DEFAULT '',
    last_reviewed_diff_hash TEXT NOT NULL DEFAULT '',
    evidence_hashes_json TEXT NOT NULL DEFAULT '[]',
    safety_blocked_shas_json TEXT NOT NULL DEFAULT '[]',
    latest_request_id INTEGER,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS pre_reviews (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    chain_id TEXT NOT NULL,
    todo_task_id INTEGER,
    source_branch TEXT NOT NULL,
    source_worktree TEXT NOT NULL,
    target_branch TEXT NOT NULL,
    base_sha TEXT NOT NULL,
    target_head_sha TEXT NOT NULL,
    candidate_sha TEXT NOT NULL,
    diff_hash TEXT NOT NULL,
    round INTEGER NOT NULL DEFAULT 1,
    status TEXT NOT NULL,
    reviewer_source TEXT NOT NULL DEFAULT '',
    summary TEXT NOT NULL DEFAULT '',
    self_test_notes TEXT NOT NULL DEFAULT '',
    write_scope_json TEXT NOT NULL DEFAULT '[]',
    contract_text TEXT NOT NULL DEFAULT '',
    findings_json TEXT NOT NULL DEFAULT '[]',
    feedback TEXT NOT NULL DEFAULT '',
    created_at INTEGER NOT NULL,
    finished_at INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_pr_branch_sha ON pre_reviews(source_branch, candidate_sha, status);
CREATE INDEX IF NOT EXISTS idx_pr_chain ON pre_reviews(chain_id, id);

CREATE TABLE IF NOT EXISTS collab_requests (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    chain_id TEXT NOT NULL DEFAULT '',
    todo_task_id INTEGER,
    request_id INTEGER,
    worktree_key TEXT NOT NULL,
    worktree_path TEXT NOT NULL,
    branch TEXT NOT NULL,
    session_id TEXT NOT NULL DEFAULT '',
    agent_pid INTEGER,
    req_type TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'OPEN',
    priority TEXT NOT NULL DEFAULT 'normal',
    requires_human INTEGER NOT NULL DEFAULT 0,
    title TEXT NOT NULL DEFAULT '',
    payload_json TEXT NOT NULL DEFAULT '{}',
    reply_text TEXT NOT NULL DEFAULT '',
    replied_by TEXT NOT NULL DEFAULT '',
    state_version INTEGER NOT NULL DEFAULT 1,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    resolved_at INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_cr_status ON collab_requests(status, updated_at);
CREATE INDEX IF NOT EXISTS idx_cr_branch ON collab_requests(branch, status);

CREATE TABLE IF NOT EXISTS resource_leases (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    resource_kind TEXT NOT NULL,
    holder_role TEXT NOT NULL,
    worktree_key TEXT NOT NULL,
    branch TEXT NOT NULL,
    todo_task_id INTEGER,
    request_id INTEGER,
    session_id TEXT NOT NULL DEFAULT '',
    holder_pid INTEGER,
    status TEXT NOT NULL,
    note TEXT NOT NULL DEFAULT '',
    requested_at INTEGER NOT NULL,
    granted_at INTEGER NOT NULL DEFAULT 0,
    released_at INTEGER NOT NULL DEFAULT 0,
    warned_at INTEGER NOT NULL DEFAULT 0,
    updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_rl_status ON resource_leases(status, requested_at);

CREATE TABLE IF NOT EXISTS wake_dedup (
    dedup_key TEXT PRIMARY KEY,
    category TEXT NOT NULL,
    target_role TEXT NOT NULL,
    target_branch TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL,
    delivery_token TEXT,
    claimed_by_session TEXT,
    claimed_by_pid INTEGER,
    attempts INTEGER NOT NULL DEFAULT 0,
    next_eligible_at INTEGER NOT NULL DEFAULT 0,
    suppress_reason TEXT NOT NULL DEFAULT '',
    summary TEXT NOT NULL DEFAULT '',
    payload_json TEXT NOT NULL DEFAULT '{}',
    created_at INTEGER NOT NULL,
    delivered_at INTEGER NOT NULL DEFAULT 0,
    handled_at INTEGER NOT NULL DEFAULT 0,
    updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_wd_status_role ON wake_dedup(target_role, status, next_eligible_at);

CREATE TABLE IF NOT EXISTS watchdog_state (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
);
"""

_REQUIRED_V3_TABLES = (
    "task_chains",
    "pre_reviews",
    "collab_requests",
    "resource_leases",
    "wake_dedup",
    "watchdog_state",
)

_MR_NEW_COLS: tuple[tuple[str, str], ...] = (
    ("chain_id", "TEXT NOT NULL DEFAULT ''"),
    ("blocked_reason", "TEXT NOT NULL DEFAULT ''"),
    ("rework_category", "TEXT NOT NULL DEFAULT ''"),
    ("findings_json", "TEXT NOT NULL DEFAULT '[]'"),
    ("budget_snapshot_json", "TEXT NOT NULL DEFAULT ''"),
    ("pre_review_id", "INTEGER"),
    ("claimed_at", "INTEGER NOT NULL DEFAULT 0"),
    ("safety_locked_sha", "TEXT NOT NULL DEFAULT ''"),
)

_PEERS_NEW_COLS: tuple[tuple[str, str], ...] = (
    ("state_changed_at", "INTEGER NOT NULL DEFAULT 0"),
    ("last_turn_at", "INTEGER NOT NULL DEFAULT 0"),
    ("turn_seq", "INTEGER NOT NULL DEFAULT 0"),
    ("last_summary", "TEXT NOT NULL DEFAULT ''"),
    ("standby_state", "TEXT NOT NULL DEFAULT ''"),
    ("standby_reason", "TEXT NOT NULL DEFAULT ''"),
    ("standby_head_sha", "TEXT NOT NULL DEFAULT ''"),
    ("standby_updated_at", "INTEGER NOT NULL DEFAULT 0"),
)

_INT_META_SPECS: dict[str, tuple[int, int, int]] = {
    "max_dev_reviews": (DEFAULT_MAX_DEV_REVIEWS, 1, 20),
    "max_review_missed": (DEFAULT_MAX_REVIEW_MISSED, 0, 10),
    "max_base_changed": (DEFAULT_MAX_BASE_CHANGED, 0, 10),
    "max_evidence_supplements": (DEFAULT_MAX_EVIDENCE_SUPPLEMENTS, 0, 10),
    "max_infra_retries": (DEFAULT_MAX_INFRA_RETRIES, 0, 5),
    "max_total_rounds": (DEFAULT_MAX_TOTAL_ROUNDS, 1, 30),
    "pre_review_max_rounds": (DEFAULT_PRE_REVIEW_MAX_ROUNDS, 1, 10),
    "pre_review_timeout_sec": (DEFAULT_PRE_REVIEW_TIMEOUT_SEC, 10, 600),
    "pre_review_max_concurrency": (DEFAULT_PRE_REVIEW_MAX_CONCURRENCY, 1, 8),
    "watchdog_interval_sec": (DEFAULT_WATCHDOG_INTERVAL_SEC, 5, 300),
    "watchdog_stall_sec": (DEFAULT_WATCHDOG_STALL_SEC, 15, 3600),
    "wake_coalesce_sec": (DEFAULT_WAKE_COALESCE_SEC, 0, 30),
    "resource_build_slots": (DEFAULT_RESOURCE_BUILD_SLOTS, 0, 16),
    "resource_lease_warn_sec": (DEFAULT_RESOURCE_LEASE_WARN_SEC, 60, 14400),
}


def now_ms() -> int:
    return int(time.time() * 1000)


def sha256_text(text: str) -> str:
    return hashlib.sha256((text or "").encode("utf-8", errors="replace")).hexdigest()


def safe_json_loads(raw: Any, default: Any) -> Any:
    if isinstance(raw, (list, dict)):
        return raw
    if not isinstance(raw, str) or not raw.strip():
        return default
    try:
        return json.loads(raw)
    except Exception:
        return default


def sanitize_untrusted_text(text: str, limit: int = 400) -> str:
    cleaned = re.sub(r"[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]+", " ", str(text or ""))
    cleaned = re.sub(r"\s+", " ", cleaned).strip()
    if len(cleaned) > limit:
        cleaned = cleaned[:limit] + "…"
    return cleaned


def _parse_int_clamped(raw: Any, default: int, min_v: int, max_v: int) -> int:
    try:
        v = int(str(raw).strip())
    except Exception:
        return default
    return max(min_v, min(max_v, v))


def parse_v3_meta(raw: dict[str, str]) -> dict[str, Any]:
    out: dict[str, Any] = {
        "round_policy": "categorized" if raw.get("round_policy") == "categorized" else "legacy",
        "pre_review_enabled": raw.get("pre_review_enabled", "0") == "1",
        "pre_review_required": raw.get("pre_review_required", "0") == "1",
        "watchdog_enabled": raw.get("watchdog_enabled", "1") != "0",
        "resource_regression_exclusive": raw.get("resource_regression_exclusive", "1") != "0",
    }
    for k, (default, min_v, max_v) in _INT_META_SPECS.items():
        out[k] = _parse_int_clamped(raw.get(k), default, min_v, max_v)
    return out


def validate_v3_patch_fields(patch: dict[str, Any], after_meta: dict[str, Any], parse_bool_fn: Any) -> None:
    if "round_policy" in patch and patch["round_policy"] is not None:
        rp = str(patch["round_policy"]).strip()
        if rp not in ("legacy", "categorized"):
            raise RuntimeError(f"round_policy 仅支持 legacy 或 categorized，收到: {patch['round_policy']!r}")
        after_meta["round_policy"] = rp
    for bk in ("pre_review_enabled", "pre_review_required", "watchdog_enabled", "resource_regression_exclusive"):
        if bk in patch and patch[bk] is not None:
            after_meta[bk] = bool(parse_bool_fn(patch[bk], bk))
    for k, (_default, min_v, max_v) in _INT_META_SPECS.items():
        if k in patch and patch[k] is not None:
            val = patch[k]
            if isinstance(val, bool):
                raise RuntimeError(f"{k} 必须为整数 ({min_v}..{max_v})。")
            try:
                iv = int(str(val).strip())
                if isinstance(val, float) and val != iv:
                    raise ValueError("not int")
            except Exception as exc:
                raise RuntimeError(f"{k} 必须为整数 ({min_v}..{max_v})。") from exc
            if iv < min_v or iv > max_v:
                raise RuntimeError(f"{k} 超出允许范围 {min_v}..{max_v}，收到: {iv}")
            after_meta[k] = iv


def v3_meta_to_str_updates(diff: dict[str, Any], after_meta: dict[str, Any]) -> dict[str, str]:
    updates: dict[str, str] = {}
    for k in V3_CONFIG_DEFAULTS:
        if k not in diff:
            continue
        v = after_meta[k]
        if isinstance(v, bool):
            updates[k] = "1" if v else "0"
        else:
            updates[k] = str(v)
    return updates


def classify_v3_weakening(before_meta: dict[str, Any], after_meta: dict[str, Any]) -> list[str]:
    reasons: list[str] = []
    if bool(before_meta.get("pre_review_required")) and not bool(after_meta.get("pre_review_required")):
        reasons.append("关闭强制独立预审要求 pre_review_required")
    if (
        bool(before_meta.get("pre_review_required"))
        and bool(before_meta.get("pre_review_enabled"))
        and not bool(after_meta.get("pre_review_enabled"))
    ):
        reasons.append("在强制预审模式下关闭 pre_review_enabled")
    return reasons


def has_v3_schema(conn: sqlite3.Connection) -> bool:
    tables = {r[0] for r in conn.execute("SELECT name FROM sqlite_master WHERE type='table'").fetchall()}
    if not all(t in tables for t in _REQUIRED_V3_TABLES):
        return False
    mr_cols = {r[1] for r in conn.execute("PRAGMA table_info(merge_requests)").fetchall()}
    peer_cols = {r[1] for r in conn.execute("PRAGMA table_info(peers)").fetchall()}
    return all(c in mr_cols for c, _ in _MR_NEW_COLS) and all(c in peer_cols for c, _ in _PEERS_NEW_COLS)


def _infer_blocked_reason(row: sqlite3.Row) -> str:
    keys = set(row.keys())
    existing = str(row["blocked_reason"] or "") if "blocked_reason" in keys else ""
    if existing:
        return existing
    rd = safe_json_loads(row["review_detail_json"] if "review_detail_json" in keys else "", {})
    if isinstance(rd, dict) and rd.get("risk_route") == "manual":
        return "SAFETY_RISK"
    fb = str(row["review_feedback"] or "")
    if "安全" in fb or "急停" in fb or "联锁" in fb or "不可读" in fb:
        return "SAFETY_RISK"
    if "验证失败" in fb or "构建失败" in fb or (str(row["verify_log"] or "").strip() and "回滚" in fb):
        return "VERIFY_FAILED"
    if str(row["conflict_status"] or "") == "conflict" or "冲突" in fb:
        return "MERGE_CONFLICT"
    sens = safe_json_loads(row["sensitive_hits_json"], [])
    if sens and not bool(row["human_override"]) and "敏感路径" in fb:
        return "PERMISSION_REQUIRED"
    if "预审" in fb and "上限" in fb:
        return "PRE_REVIEW_LIMIT"
    if "补验" in fb and "上限" in fb:
        return "EVIDENCE_LIMIT"
    if "停滞" in fb or "无实质" in fb:
        return "NO_PROGRESS"
    if int(row["round"] or 1) >= int(row["max_rounds"] or 3):
        return "ROUND_LIMIT"
    return "USER_DECISION"


def ensure_v3_schema_in_tx(conn: sqlite3.Connection) -> None:
    """在已开启的 BEGIN IMMEDIATE 事务内幂等建表、补列并回填历史任务链与 blocked_reason。"""
    for stmt in V3_SCHEMA_SQL.strip().split(";"):
        s = stmt.strip()
        if s:
            conn.execute(s)

    mr_cols = {r[1] for r in conn.execute("PRAGMA table_info(merge_requests)").fetchall()}
    for col, ddl in _MR_NEW_COLS:
        if col not in mr_cols:
            conn.execute(f"ALTER TABLE merge_requests ADD COLUMN {col} {ddl}")
    conn.execute("CREATE INDEX IF NOT EXISTS idx_mr_chain ON merge_requests(chain_id, id)")

    peer_tables = {r[0] for r in conn.execute("SELECT name FROM sqlite_master WHERE type='table' AND name='peers'").fetchall()}
    if "peers" in peer_tables:
        peer_cols = {r[1] for r in conn.execute("PRAGMA table_info(peers)").fetchall()}
        for col, ddl in _PEERS_NEW_COLS:
            if col not in peer_cols:
                conn.execute(f"ALTER TABLE peers ADD COLUMN {col} {ddl}")

    _backfill_legacy_chains(conn)


def _backfill_legacy_chains(conn: sqlite3.Connection) -> None:
    rows = conn.execute("SELECT * FROM merge_requests ORDER BY id ASC").fetchall()
    if not rows:
        return
    last_chain_by_branch: dict[str, tuple[str, str]] = {}
    ts = now_ms()
    for r in rows:
        rid = int(r["id"])
        branch = str(r["source_branch"] or "")
        status = str(r["status"] or "")
        todo_id = r["todo_task_id"]
        chain_id = str(r["chain_id"] or "")
        if not chain_id:
            if todo_id is not None:
                chain_id = f"todo:{int(todo_id)}"
            else:
                prev = last_chain_by_branch.get(branch)
                if prev and prev[1] == "SUPERSEDED":
                    chain_id = prev[0]
                else:
                    chain_id = f"mr:{rid}"
            conn.execute("UPDATE merge_requests SET chain_id = ? WHERE id = ?", (chain_id, rid))
        last_chain_by_branch[branch] = (chain_id, status)

        blocked_reason = str(r["blocked_reason"] or "")
        if status == "BLOCKED_HUMAN" and not blocked_reason:
            blocked_reason = _infer_blocked_reason(r)
            conn.execute("UPDATE merge_requests SET blocked_reason = ? WHERE id = ?", (blocked_reason, rid))

        existing_chain = conn.execute("SELECT chain_id, total_formal_rounds FROM task_chains WHERE chain_id = ?", (chain_id,)).fetchone()
        chain_status = "MERGED" if status == "MERGED" else ("CANCELLED" if status == "REJECTED" else ("BLOCKED_HUMAN" if status == "BLOCKED_HUMAN" else "ACTIVE"))
        rd_num = int(r["round"] or 1)
        if not existing_chain:
            conn.execute(
                "INSERT INTO task_chains("
                "chain_id, todo_task_id, source_branch, target_branch, status, blocked_reason, "
                "dev_reviews_used, total_formal_rounds, latest_request_id, created_at, updated_at"
                ") VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                (
                    chain_id,
                    int(todo_id) if todo_id is not None else None,
                    branch,
                    str(r["target_branch"] or ""),
                    chain_status,
                    blocked_reason if status == "BLOCKED_HUMAN" else "",
                    rd_num,
                    rd_num,
                    rid,
                    int(r["created_at"] or ts),
                    int(r["updated_at"] or ts),
                ),
            )
        else:
            new_total = max(int(existing_chain["total_formal_rounds"] or 0), rd_num)
            conn.execute(
                "UPDATE task_chains SET status = ?, blocked_reason = ?, total_formal_rounds = ?, "
                "latest_request_id = ?, updated_at = ? WHERE chain_id = ?",
                (
                    chain_status,
                    blocked_reason if status == "BLOCKED_HUMAN" else "",
                    new_total,
                    rid,
                    int(r["updated_at"] or ts),
                    chain_id,
                ),
            )


def get_watchdog_state(conn: sqlite3.Connection, key: str, default: str = "") -> str:
    try:
        row = conn.execute("SELECT value FROM watchdog_state WHERE key = ?", (key,)).fetchone()
        return str(row[0]) if row else default
    except sqlite3.Error:
        return default


def set_watchdog_state(conn: sqlite3.Connection, key: str, value: str) -> None:
    conn.execute(
        "INSERT INTO watchdog_state(key, value) VALUES(?, ?) "
        "ON CONFLICT(key) DO UPDATE SET value = excluded.value",
        (key, str(value)),
    )


def resolve_or_create_chain(
    conn: sqlite3.Connection,
    *,
    branch: str,
    target_branch: str,
    todo_task_id: int | None,
    inherited_chain_id: str = "",
) -> dict[str, Any]:
    if todo_task_id is not None:
        chain_id = f"todo:{int(todo_task_id)}"
    elif inherited_chain_id:
        chain_id = inherited_chain_id
    else:
        active = conn.execute(
            "SELECT chain_id FROM task_chains WHERE source_branch = ? AND todo_task_id IS NULL "
            "AND status IN ('ACTIVE','BLOCKED_HUMAN') ORDER BY updated_at DESC LIMIT 1",
            (branch,),
        ).fetchone()
        chain_id = str(active["chain_id"]) if active else f"standalone:{branch}:{now_ms()}:{uuid4().hex[:6]}"
    row = conn.execute("SELECT * FROM task_chains WHERE chain_id = ?", (chain_id,)).fetchone()
    if row is None:
        ts = now_ms()
        conn.execute(
            "INSERT INTO task_chains(chain_id, todo_task_id, source_branch, target_branch, status, created_at, updated_at) "
            "VALUES(?, ?, ?, ?, 'ACTIVE', ?, ?)",
            (chain_id, int(todo_task_id) if todo_task_id is not None else None, branch, target_branch, ts, ts),
        )
        row = conn.execute("SELECT * FROM task_chains WHERE chain_id = ?", (chain_id,)).fetchone()
    return dict(row)


def build_budget_snapshot(chain: dict[str, Any], meta: dict[str, Any], mr_round: int = 1, mr_max_rounds: int | None = None) -> dict[str, Any]:
    policy = str(meta.get("round_policy") or "legacy")
    extra_dev = int(chain.get("extra_dev_rounds_granted") or 0)
    extra_pre = int(chain.get("extra_pre_rounds_granted") or 0)
    extra_ev = int(chain.get("extra_evidence_granted") or 0)
    max_dev = int(meta.get("max_dev_reviews", DEFAULT_MAX_DEV_REVIEWS)) + extra_dev
    max_missed = int(meta.get("max_review_missed", DEFAULT_MAX_REVIEW_MISSED))
    max_base = int(meta.get("max_base_changed", DEFAULT_MAX_BASE_CHANGED))
    max_ev = int(meta.get("max_evidence_supplements", DEFAULT_MAX_EVIDENCE_SUPPLEMENTS)) + extra_ev
    max_infra = int(meta.get("max_infra_retries", DEFAULT_MAX_INFRA_RETRIES))
    max_pre = int(meta.get("pre_review_max_rounds", DEFAULT_PRE_REVIEW_MAX_ROUNDS)) + extra_pre
    total_cap = int(meta.get("max_total_rounds", DEFAULT_MAX_TOTAL_ROUNDS)) + extra_dev + extra_ev
    eff_mr_max = int(mr_max_rounds if mr_max_rounds is not None else meta.get("max_rounds", 3))
    dev_reviews_used = int(chain.get("dev_reviews_used") or 0)
    dev_reworks_used = int(chain.get("dev_reworks_used") or 0)
    missed_used = int(chain.get("review_missed_used") or 0)
    base_used = int(chain.get("base_changed_used") or 0)
    ev_used = int(chain.get("evidence_supplements_used") or 0)
    infra_used = int(chain.get("infra_retries_used") or 0)
    pre_used = int(chain.get("pre_reviews_used") or 0)
    total_used = int(chain.get("total_formal_rounds") or 0)
    return {
        "chain_id": str(chain.get("chain_id") or ""),
        "round_policy": policy,
        "legacy_round": mr_round,
        "legacy_max_rounds": eff_mr_max,
        "dev_reviews_used": dev_reviews_used,
        "dev_reworks_used": dev_reworks_used,
        "max_dev_reviews": max_dev,
        "remaining_dev_reviews": max(0, max_dev - (1 + dev_reworks_used)) if policy == "categorized" else max(0, eff_mr_max - mr_round),
        "review_missed_used": missed_used,
        "max_review_missed": max_missed,
        "remaining_review_missed": max(0, max_missed - missed_used),
        "base_changed_used": base_used,
        "max_base_changed": max_base,
        "remaining_base_changed": max(0, max_base - base_used),
        "evidence_supplements_used": ev_used,
        "max_evidence_supplements": max_ev,
        "remaining_evidence_supplements": max(0, max_ev - ev_used),
        "infra_retries_used": infra_used,
        "max_infra_retries": max_infra,
        "pre_reviews_used": pre_used,
        "max_pre_reviews": max_pre,
        "remaining_pre_reviews": max(0, max_pre - pre_used),
        "total_formal_rounds": total_used,
        "max_total_rounds": total_cap,
        "remaining_total_rounds": max(0, total_cap - total_used),
        "extra_dev_rounds_granted": extra_dev,
        "extra_pre_rounds_granted": extra_pre,
        "extra_evidence_granted": extra_ev,
    }


def normalize_findings(raw_findings: Any, default_category: str = "UNRESOLVED") -> list[dict[str, Any]]:
    if not raw_findings:
        return []
    if isinstance(raw_findings, str):
        parsed = safe_json_loads(raw_findings, None)
        if not isinstance(parsed, list):
            return []
        raw_findings = parsed
    if not isinstance(raw_findings, list):
        return []
    out: list[dict[str, Any]] = []
    for idx, item in enumerate(raw_findings, start=1):
        if not isinstance(item, dict):
            continue
        fid = str(item.get("id") or f"B{idx}").strip() or f"B{idx}"
        cat_raw = str(item.get("category") or default_category).strip().upper()
        cat = cat_raw if cat_raw in REWORK_CATEGORIES_SET else default_category
        sev_raw = str(item.get("severity") or "blocking").strip().lower()
        sev = "advisory" if sev_raw == "advisory" else "blocking"
        related_raw = item.get("related_finding_ids")
        related = [str(x).strip() for x in related_raw if str(x).strip()] if isinstance(related_raw, list) else []
        out.append(
            {
                "id": fid,
                "category": cat,
                "severity": sev,
                "related_finding_ids": related,
                "description": sanitize_untrusted_text(str(item.get("description") or ""), 800),
                "evidence": sanitize_untrusted_text(str(item.get("evidence") or ""), 800),
                "acceptance": sanitize_untrusted_text(str(item.get("acceptance") or ""), 600),
            }
        )
    return out


def classify_verdict_category(
    verdict: str,
    findings: list[dict[str, Any]],
    explicit_category: str,
    *,
    is_first_review: bool,
    open_findings: list[dict[str, Any]],
    base_advanced: bool,
) -> tuple[str, str]:
    """返回 (winning_category, note)。遵循最高优先级与保守归类原则。"""
    blocking = [f for f in findings if f.get("severity") != "advisory"]
    cats = {f["category"] for f in blocking}
    if explicit_category and explicit_category in REWORK_CATEGORIES_SET:
        cats.add(explicit_category)
    if verdict == "blocked_human":
        if "SAFETY_BLOCK" in cats:
            return "SAFETY_BLOCK", ""
        if "DECISION_REQUIRED" in cats:
            return "DECISION_REQUIRED", ""
        if "INFRASTRUCTURE_ERROR" in cats:
            return "INFRASTRUCTURE_ERROR", ""
        return "DECISION_REQUIRED", ""
    if "SAFETY_BLOCK" in cats:
        return "SAFETY_BLOCK", "包含安全阻断项"
    if "DECISION_REQUIRED" in cats:
        return "DECISION_REQUIRED", "包含需人工决策项"
    if verdict == "supplement":
        return "EVIDENCE_MISSING", ""
    if "UNRESOLVED" in cats:
        return "UNRESOLVED", ""
    if "REGRESSION" in cats:
        return "REGRESSION", ""
    if cats == {"EVIDENCE_MISSING"}:
        return "EVIDENCE_MISSING", ""
    if cats == {"INFRASTRUCTURE_ERROR"}:
        return "INFRASTRUCTURE_ERROR", ""
    if "REVIEW_MISSED" in cats:
        has_evidence = all(bool(str(f.get("evidence") or "").strip()) for f in blocking if f["category"] == "REVIEW_MISSED")
        open_still_unresolved = bool(open_findings) and any(f["category"] == "UNRESOLVED" for f in blocking)
        if is_first_review or not has_evidence or open_still_unresolved:
            return "UNRESOLVED", "主审漏检缺乏上轮基线/证据或前轮问题未闭合，保守计入开发返工"
        return "REVIEW_MISSED", ""
    if "BASE_CHANGED" in cats:
        if not base_advanced:
            return "UNRESOLVED", "目标基线未实际变化，保守计入开发返工"
        return "BASE_CHANGED", ""
    return "UNRESOLVED", ""


def update_chain_findings(
    prev_open: list[dict[str, Any]],
    prev_resolved: list[dict[str, Any]],
    current_findings: list[dict[str, Any]],
    approved: bool,
) -> tuple[list[dict[str, Any]], list[dict[str, Any]], bool]:
    """更新未闭合与已闭合问题清单，并返回是否触发连续未修复停滞 (consecutive_unfixed >= 3)。"""
    if approved:
        resolved = list(prev_resolved)
        for pf in prev_open:
            resolved.append({**pf, "resolved": True})
        return [], resolved[-50:], False

    blocking = [f for f in current_findings if f.get("severity") != "advisory"]
    if not blocking:
        return list(prev_open), list(prev_resolved), False

    prev_by_id = {str(f.get("id") or ""): f for f in prev_open}
    cur_keys: set[str] = set()
    new_open: list[dict[str, Any]] = []
    stalled = False
    for f in blocking:
        fid = str(f["id"])
        cur_keys.add(fid)
        for rel in f.get("related_finding_ids") or []:
            cur_keys.add(str(rel))
        matched = prev_by_id.get(fid)
        if matched is None:
            for rel in f.get("related_finding_ids") or []:
                if rel in prev_by_id:
                    matched = prev_by_id[rel]
                    break
        if matched and f.get("category") in ("UNRESOLVED", "REGRESSION"):
            streak = int(matched.get("consecutive_unfixed") or 1) + 1
        elif matched:
            streak = int(matched.get("consecutive_unfixed") or 1)
        else:
            streak = 1
        if streak >= 3:
            stalled = True
        new_open.append({**f, "consecutive_unfixed": streak})

    new_resolved = list(prev_resolved)
    for pf in prev_open:
        pid = str(pf.get("id") or "")
        if pid and pid not in cur_keys:
            new_resolved.append({**pf, "resolved": True})
    return new_open, new_resolved[-50:], stalled


def allowed_recovery_actions(req: dict[str, Any], chain: dict[str, Any] | None = None) -> list[dict[str, Any]]:
    status = str(req.get("status") or "")
    reason = str(req.get("blocked_reason") or "")
    head_sha = str(req.get("head_sha") or "")
    safety_shas = set(safe_json_loads((chain or {}).get("safety_blocked_shas_json"), []))
    is_hard_safety = reason == "SAFETY_RISK" or head_sha in safety_shas
    is_safety = is_hard_safety or reason == "USER_DECISION"
    actions: list[dict[str, Any]] = []
    if status == "BLOCKED_HUMAN":
        if is_safety:
            actions.append({"action": "safety_return", "label": "人工授权退回修复", "allowed": True, "requires_human": True, "reason": "必须由真人确认并输入整改要求，旧 SHA 禁止自动放行"})
            actions.append({"action": "extend_rework", "label": "追加额度并退回开发", "allowed": False, "requires_human": True, "reason": "安全风险/人工决策阻断禁止使用普通追加额度"})
        else:
            actions.append({"action": "extend_rework", "label": "追加额度并退回开发", "allowed": True, "requires_human": True, "reason": "不批准旧 SHA，追加返工额度并退回原分支修改"})
            if reason in ("EVIDENCE_LIMIT", "INFRASTRUCTURE_FAILURE"):
                actions.append({"action": "supplement_evidence", "label": "补充验证证据重审", "allowed": True, "requires_human": True, "reason": "保留当前 SHA 扩容补验并重新入队"})
        if not is_hard_safety and reason != "ROUND_LIMIT":
            actions.append({"action": "requeue", "label": "重新入队复审", "allowed": True, "requires_human": True, "reason": "保留当前 SHA 重新入队执行主审与 Judge"})
        actions.append({"action": "approve", "label": "人工批准", "allowed": True, "requires_human": True, "reason": "人工明确承担放行责任"})
        actions.append({"action": "cancel_chain", "label": "取消任务", "allowed": True, "requires_human": True, "reason": "终止任务链并释放资源"})
    elif status in ("REJECTED", "CHANGES_REQUESTED", "APPROVED", "REVIEWING", "QUEUED"):
        actions.append({"action": "requeue", "label": "重新入队复审", "allowed": True, "requires_human": True, "reason": "保留当前 SHA 重新入队审查"})
        if status != "REJECTED":
            actions.append({"action": "cancel_chain", "label": "取消任务", "allowed": True, "requires_human": True, "reason": "终止任务链并释放资源"})
    return actions


def check_pre_review_for_submit(
    conn: sqlite3.Connection,
    *,
    branch: str,
    head_sha: str,
    target_branch: str,
    target_head_sha: str,
    diff_hash: str,
    meta: dict[str, Any],
) -> tuple[int | None, str]:
    """校验提交是否存在有效的独立只读预审通过凭证。返回 (pre_review_id, error_or_empty)。"""
    row = conn.execute(
        "SELECT * FROM pre_reviews WHERE source_branch = ? AND candidate_sha = ? AND target_branch = ? "
        "ORDER BY id DESC LIMIT 1",
        (branch, head_sha, target_branch),
    ).fetchone()
    required = bool(meta.get("pre_review_required"))
    if not row:
        if required:
            return None, "当前仓库已开启强制独立预审 (pre_review_required)，请先执行 merge_pre_review 取得当前提交的有效通过凭证后再提单。"
        return None, ""
    if str(row["status"]) != "PASSED":
        if required:
            return None, f"当前提交 {head_sha[:7]} 最近一次预审状态为 {row['status']}，未通过前禁止正式提单。"
        return None, ""
    if str(row["diff_hash"] or "") and diff_hash and str(row["diff_hash"]) != diff_hash:
        if required:
            return None, "候选提交差异指纹已变化，旧预审凭证已失效，请重新执行 merge_pre_review。"
        return None, ""
    if target_head_sha and str(row["target_head_sha"] or "") and str(row["target_head_sha"]) != target_head_sha:
        if required:
            return None, f"目标分支 {target_branch} 基线已前进（预审时 {str(row['target_head_sha'])[:7]} -> 当前 {target_head_sha[:7]}），旧预审凭证已失效，请同步并重新执行 merge_pre_review。"
        return None, ""
    return int(row["id"]), ""


def clear_member_wake_dedup(
    conn: sqlite3.Connection,
    *,
    worktree_key: str | None = None,
    branch: str | None = None,
    todo_task_id: int | None = None,
    kinds: tuple[str, ...] = ("member_idle", "member_wait", "member_offline"),
    reason: str = "cleared",
) -> int:
    wks: set[str] = set()
    if worktree_key:
        wks.add(worktree_key)
    if branch:
        for r in conn.execute("SELECT worktree_key FROM peers WHERE branch = ?", (branch,)).fetchall():
            if r[0]:
                wks.add(str(r[0]))
    ts = now_ms()
    changes = 0
    for wk in wks:
        for k in kinds:
            changes += conn.execute(
                "UPDATE wake_dedup SET status = 'HANDLED', delivery_token = NULL, suppress_reason = ?, handled_at = ?, updated_at = ? "
                "WHERE dedup_key LIKE ? AND status != 'HANDLED'",
                (reason, ts, ts, f"{k}:{wk}:%"),
            ).rowcount
    if todo_task_id is not None:
        for k in kinds:
            changes += conn.execute(
                "UPDATE wake_dedup SET status = 'HANDLED', delivery_token = NULL, suppress_reason = ?, handled_at = ?, updated_at = ? "
                "WHERE dedup_key LIKE ? AND status != 'HANDLED'",
                (reason, ts, ts, f"{k}:%:T{int(todo_task_id)}:%"),
            ).rowcount
    return changes


def set_peer_standby(conn: sqlite3.Connection, branch: str, standby: bool, reason: str = "") -> int:
    if not branch:
        return 0
    ts = now_ms()
    if standby:
        clean = sanitize_untrusted_text(reason or "主控要求原席待命", 240)
        changed = conn.execute(
            "UPDATE peers SET standby_state = 'WAITING_MAIN', standby_reason = ?, standby_head_sha = head_sha, standby_updated_at = ? WHERE branch = ?",
            (clean, ts, branch),
        ).rowcount
        clear_member_wake_dedup(conn, branch=branch, kinds=("member_idle", "member_wait"), reason="waiting_main")
        return changed
    return conn.execute(
        "UPDATE peers SET standby_state = '', standby_reason = '', standby_head_sha = '', standby_updated_at = ? "
        "WHERE branch = ? AND (standby_state != '' OR standby_reason != '')",
        (ts, branch),
    ).rowcount


def clear_lease_wake_dedup(conn: sqlite3.Connection, lease_id: int, reason: str = "handled") -> int:
    ts = now_ms()
    lid = int(lease_id)
    changes = 0
    for key in (f"res_lease:{lid}", f"res_req:{lid}", f"res_verify:{lid}"):
        changes += conn.execute(
            "UPDATE wake_dedup SET status = 'HANDLED', delivery_token = NULL, suppress_reason = ?, handled_at = ?, updated_at = ? "
            "WHERE dedup_key = ? AND status != 'HANDLED'",
            (reason, ts, ts, key),
        ).rowcount
    for pat in (f"res_ready:{lid}:%", f"res_freed:%:waiter:{lid}"):
        changes += conn.execute(
            "UPDATE wake_dedup SET status = 'HANDLED', delivery_token = NULL, suppress_reason = ?, handled_at = ?, updated_at = ? "
            "WHERE dedup_key LIKE ? AND status != 'HANDLED'",
            (reason, ts, ts, pat),
        ).rowcount
    return changes


def expire_collab_for_task_or_branch(
    conn: sqlite3.Connection,
    *,
    branch: str | None = None,
    todo_task_id: int | None = None,
    session_id: str | None = None,
    reason: str = "任务已结束或会话已换绑",
) -> int:
    ts = now_ms()
    clauses: list[str] = []
    params: list[Any] = []
    if todo_task_id is not None:
        clauses.append("todo_task_id = ?")
        params.append(int(todo_task_id))
    elif branch:
        clauses.append("branch = ?")
        params.append(branch)
    elif session_id:
        clauses.append("session_id = ?")
        params.append(session_id)
    count = 0
    if clauses:
        where = " OR ".join(clauses)
        rows = conn.execute(
            f"SELECT id, state_version FROM collab_requests WHERE status IN ('OPEN','REPLIED') AND ({where})",
            params,
        ).fetchall()
        for r in rows:
            conn.execute(
                "UPDATE collab_requests SET status = 'EXPIRED', reply_text = CASE WHEN reply_text='' THEN ? ELSE reply_text END, "
                "updated_at = ?, resolved_at = ? WHERE id = ?",
                (reason, ts, ts, int(r["id"])),
            )
            conn.execute(
                "UPDATE wake_dedup SET status = 'HANDLED', delivery_token = NULL, suppress_reason = ?, handled_at = ?, updated_at = ? "
                "WHERE dedup_key LIKE ? AND status != 'HANDLED'",
                (reason, ts, ts, f"collab:{int(r['id'])}:%"),
            )
        count = len(rows)
    clear_member_wake_dedup(conn, branch=branch, todo_task_id=todo_task_id, reason=reason)
    if branch:
        set_peer_standby(conn, branch, False)
    return count


def _resource_occupancy(conn: sqlite3.Connection) -> dict[str, Any]:
    rows = conn.execute(
        "SELECT * FROM resource_leases WHERE status IN ('GRANTED','VERIFY_NEEDED','QUEUED') ORDER BY requested_at ASC, id ASC"
    ).fetchall()
    active_build = 0
    active_regression = 0
    active_main_verify = 0
    verify_needed = 0
    active_leases: list[dict[str, Any]] = []
    queued_leases: list[dict[str, Any]] = []
    for r in rows:
        d = dict(r)
        st = str(d["status"])
        kind = str(d["resource_kind"])
        if st == "QUEUED":
            queued_leases.append(d)
            continue
        active_leases.append(d)
        if st == "VERIFY_NEEDED":
            verify_needed += 1
        if kind == "regression":
            active_regression += 1
        elif kind == "main_verify":
            active_main_verify += 1
        else:
            active_build += 1
    return {
        "build_occupied": active_build + active_main_verify,
        "build_only_occupied": active_build,
        "main_verify_occupied": active_main_verify,
        "regression_active": active_regression > 0,
        "regression_occupied": active_regression,
        "verify_needed_count": verify_needed,
        "active_leases": active_leases,
        "queued_leases": queued_leases,
    }


def can_grant_resource(conn: sqlite3.Connection, meta: dict[str, Any], kind: str) -> tuple[bool, str]:
    occ = _resource_occupancy(conn)
    exclusive = bool(meta.get("resource_regression_exclusive", True))
    build_slots = int(meta.get("resource_build_slots", DEFAULT_RESOURCE_BUILD_SLOTS))
    if kind == "regression":
        if exclusive and (occ["regression_occupied"] > 0 or occ["build_occupied"] > 0):
            return False, f"独占回归互斥：当前仍有活跃编译/回归占用（编译 {occ['build_occupied']}，回归 {occ['regression_occupied']}）。"
        if not exclusive and occ["regression_occupied"] > 0:
            return False, "已有回归正在运行。"
        return True, ""
    if exclusive and occ["regression_active"]:
        return False, "独占回归正在运行（或待核实），禁止并发启动普通编译或主分支验证。"
    if build_slots > 0 and occ["build_occupied"] >= build_slots:
        return False, f"普通编译槽位已满 ({occ['build_occupied']}/{build_slots})，已进入等待队列。"
    return True, ""


def enqueue_wake_dedup(
    conn: sqlite3.Connection,
    *,
    dedup_key: str,
    category: str,
    target_role: str,
    target_branch: str = "",
    summary: str = "",
    payload: dict[str, Any] | None = None,
    next_eligible_at: int | None = None,
    force_pending: bool = False,
) -> None:
    ts = now_ms()
    existing = conn.execute("SELECT status FROM wake_dedup WHERE dedup_key = ?", (dedup_key,)).fetchone()
    if existing and not force_pending:
        if str(existing["status"]) in ("DELIVERING", "DELIVERED", "HANDLED", "SUPPRESSED", "HUMAN_GATED"):
            return
    if existing:
        conn.execute(
            "UPDATE wake_dedup SET status = 'PENDING', summary = ?, payload_json = ?, "
            "next_eligible_at = ?, suppress_reason = '', updated_at = ? WHERE dedup_key = ?",
            (summary, json.dumps(payload or {}, ensure_ascii=False), next_eligible_at or ts, ts, dedup_key),
        )
    else:
        conn.execute(
            "INSERT INTO wake_dedup(dedup_key, category, target_role, target_branch, status, next_eligible_at, summary, payload_json, created_at, updated_at) "
            "VALUES(?, ?, ?, ?, 'PENDING', ?, ?, ?, ?, ?)",
            (dedup_key, category, target_role, target_branch, next_eligible_at or ts, summary, json.dumps(payload or {}, ensure_ascii=False), ts, ts),
        )


def release_resource_leases_for_mr(conn: sqlite3.Connection, request_id: int, meta: dict[str, Any]) -> int:
    ts = now_ms()
    rows = conn.execute(
        "SELECT id FROM resource_leases WHERE request_id = ? AND holder_role = 'main_verify' AND status IN ('GRANTED','VERIFY_NEEDED','QUEUED')",
        (int(request_id),),
    ).fetchall()
    if not rows:
        return 0
    for r in rows:
        conn.execute(
            "UPDATE resource_leases SET status = 'RELEASED', released_at = ?, updated_at = ? WHERE id = ?",
            (ts, ts, int(r["id"])),
        )
    notify_waiters_after_release(conn, meta, int(rows[0]["id"]))
    return len(rows)


def notify_waiters_after_release(conn: sqlite3.Connection, meta: dict[str, Any], released_id: int) -> None:
    waiter = conn.execute(
        "SELECT id, branch, resource_kind FROM resource_leases WHERE status = 'QUEUED' ORDER BY requested_at ASC, id ASC LIMIT 1"
    ).fetchone()
    if not waiter:
        return
    ok, _ = can_grant_resource(conn, meta, str(waiter["resource_kind"]))
    if not ok:
        return
    wid = int(waiter["id"])
    key = f"res_lease:{wid}"
    ts = now_ms()
    conn.execute(
        "UPDATE wake_dedup SET status = 'HANDLED', delivery_token = NULL, suppress_reason = 'superseded_by_res_lease', handled_at = ?, updated_at = ? "
        "WHERE (dedup_key = ? OR dedup_key LIKE ? OR dedup_key LIKE ?) AND status != 'HANDLED'",
        (ts, ts, f"res_req:{wid}", f"res_ready:{wid}:%", f"res_freed:%:waiter:{wid}"),
    )
    existing = conn.execute(
        "SELECT status, suppress_reason, attempts FROM wake_dedup WHERE dedup_key = ?",
        (key,),
    ).fetchone()
    can_reopen = existing is None or (
        str(existing["status"]) == "SUPPRESSED"
        and str(existing["suppress_reason"] or "") in ("slots_busy", "awaiting_slot_change")
        and int(existing["attempts"] or 0) < 3
    )
    if not can_reopen:
        return
    enqueue_wake_dedup(
        conn,
        dedup_key=key,
        category="resource",
        target_role="main",
        summary=f"资源租约 #{released_id} 已归还，等待中的 {waiter['branch']} ({waiter['resource_kind']} #{wid}) 可发放授权。",
        payload={"released_lease_id": released_id, "lease_id": wid},
        force_pending=True,
    )


def register_main_verify_lease(
    conn: sqlite3.Connection,
    meta: dict[str, Any],
    *,
    worktree_key: str,
    branch: str,
    request_id: int,
    holder_pid: int | None,
) -> None:
    ok, reason = can_grant_resource(conn, meta, "main_verify")
    if not ok:
        raise RuntimeError(f"无法启动主分支验证构建：{reason}")
    ts = now_ms()
    conn.execute(
        "INSERT INTO resource_leases(resource_kind, holder_role, worktree_key, branch, request_id, holder_pid, status, note, requested_at, granted_at, updated_at) "
        "VALUES('main_verify', 'main_verify', ?, ?, ?, ?, 'GRANTED', '主分支合入构建门禁', ?, ?, ?)",
        (worktree_key, branch, int(request_id), holder_pid, ts, ts, ts),
    )


def build_observability_snapshot(
    conn: sqlite3.Connection,
    meta: dict[str, Any],
    merged_peers: list[dict[str, Any]],
) -> dict[str, Any]:
    ts = now_ms()
    occ = _resource_occupancy(conn)
    build_slots = int(meta.get("resource_build_slots", DEFAULT_RESOURCE_BUILD_SLOTS))

    collab_rows = conn.execute(
        "SELECT * FROM collab_requests WHERE status IN ('OPEN','REPLIED') ORDER BY requires_human DESC, updated_at DESC LIMIT 30"
    ).fetchall()
    collab_list = []
    for r in collab_rows:
        d = dict(r)
        d["payload"] = safe_json_loads(d.pop("payload_json", "{}"), {})
        d["requires_human"] = bool(d.get("requires_human"))
        collab_list.append(d)

    pending_collab_count = int(
        (conn.execute("SELECT COUNT(*) FROM collab_requests WHERE status = 'OPEN'").fetchone() or (0,))[0]
    )
    open_collabs = [c for c in collab_list if c["status"] == "OPEN"]

    suppressed_rows = conn.execute(
        "SELECT dedup_key, category, target_role, target_branch, status, attempts, next_eligible_at, suppress_reason, summary, updated_at "
        "FROM wake_dedup WHERE status IN ('SUPPRESSED','DELIVERED','HUMAN_GATED','PENDING') ORDER BY updated_at DESC LIMIT 20"
    ).fetchall()
    suppressed = [dict(r) for r in suppressed_rows]

    active_tasks_by_branch: dict[str, int] = {}
    for tr in conn.execute("SELECT id, assigned_branch FROM todo_tasks WHERE status IN ('ASSIGNED','IN_PROGRESS','IN_REVIEW','BLOCKED') AND assigned_branch != ''").fetchall():
        active_tasks_by_branch[str(tr["assigned_branch"])] = int(tr["id"])

    active_mrs_by_branch: dict[str, int] = {}
    for mr in conn.execute("SELECT id, source_branch FROM merge_requests WHERE status IN ('QUEUED','REVIEWING','CHANGES_REQUESTED','BLOCKED_HUMAN','APPROVED','MERGING','VERIFYING')").fetchall():
        active_mrs_by_branch[str(mr["source_branch"])] = int(mr["id"])

    peer_extra_rows = conn.execute("SELECT worktree_key, state_changed_at, last_turn_at, turn_seq, last_summary, standby_state, standby_reason FROM peers").fetchall()
    peer_extra = {str(r["worktree_key"]): dict(r) for r in peer_extra_rows}
    leases_by_branch: dict[str, list[str]] = {}
    for lr in occ["active_leases"]:
        leases_by_branch.setdefault(str(lr["branch"]), []).append(f"{lr['resource_kind']}:{lr['status']}")

    open_collab_by_branch: dict[str, int] = {}
    for cr in collab_list:
        if cr["status"] == "OPEN":
            open_collab_by_branch[str(cr["branch"])] = open_collab_by_branch.get(str(cr["branch"]), 0) + 1

    members = []
    for p in merged_peers:
        wk = str(p.get("worktree_key") or "")
        br = str(p.get("branch") or "")
        extra = peer_extra.get(wk, {})
        changed_at = int(extra.get("state_changed_at") or p.get("updated_at") or ts)
        members.append(
            {
                "worktree_key": wk,
                "branch": br,
                "role": p.get("role"),
                "agent": "agy" if str(p.get("session_id") or "").startswith("agy:") else ("omp" if p.get("session_id") else ""),
                "online": bool(p.get("online")),
                "agent_state": p.get("agent_state") or "offline",
                "state_changed_at": changed_at,
                "state_duration_sec": max(0, int((ts - changed_at) / 1000)) if changed_at else 0,
                "active_task_id": active_tasks_by_branch.get(br),
                "active_mr_id": active_mrs_by_branch.get(br),
                "held_resources": leases_by_branch.get(br, []),
                "open_collab_count": open_collab_by_branch.get(br, 0),
                "standby_state": str(extra.get("standby_state") or ""),
                "standby_reason": str(extra.get("standby_reason") or ""),
                "last_summary": str(extra.get("last_summary") or ""),
            }
        )

    last_watchdog_at = int(get_watchdog_state(conn, "last_watchdog_at", "0") or 0)
    last_wake_at = int(get_watchdog_state(conn, "last_wake_at", "0") or 0)
    last_wake_reason = get_watchdog_state(conn, "last_wake_reason", "")
    last_idle_reason = get_watchdog_state(conn, "last_idle_reason", "")

    why_not_waking = last_idle_reason
    if not why_not_waking:
        if meta.get("paused"):
            pr_txt = meta.get("pause_reason")
            why_not_waking = f"队列已暂停（{pr_txt}）" if pr_txt else "队列已暂停"
        elif not meta.get("todo_auto_dispatch") and not any(c["status"] == "OPEN" and not c["requires_human"] for c in collab_list):
            why_not_waking = "自动值守未开启"
        elif any(c["requires_human"] and c["status"] == "OPEN" for c in collab_list):
            why_not_waking = "存在等待人工介入的协作请求"
        elif any(m["role"] == "dev" and m["online"] and m["agent_state"] == "working" for m in members):
            why_not_waking = "进行中成员正在执行中 (working)"
        else:
            why_not_waking = "无待处理的合入单、协作请求或可派发任务"

    return {
        "auto_duty_enabled": (not bool(meta.get("paused"))) and bool(meta.get("todo_auto_dispatch")),
        "queue_paused": bool(meta.get("paused")),
        "pause_reason": str(meta.get("pause_reason") or ""),
        "watchdog_enabled": bool(meta.get("watchdog_enabled", True)),
        "watchdog_interval_sec": int(meta.get("watchdog_interval_sec", DEFAULT_WATCHDOG_INTERVAL_SEC)),
        "watchdog_stall_sec": int(meta.get("watchdog_stall_sec", DEFAULT_WATCHDOG_STALL_SEC)),
        "last_watchdog_at": last_watchdog_at,
        "last_wake_at": last_wake_at,
        "last_wake_reason": last_wake_reason,
        "why_not_waking": why_not_waking,
        "members": members,
        "pending_collab_count": pending_collab_count,
        "open_collabs": open_collabs,
        "collab_requests": collab_list,
        "resources": {
            "build_slots": build_slots,
            "build_occupied": occ["build_occupied"],
            "regression_exclusive": bool(meta.get("resource_regression_exclusive", True)),
            "regression_active": occ["regression_active"],
            "verify_needed_count": occ["verify_needed_count"],
            "active_leases": occ["active_leases"],
            "queued_leases": occ["queued_leases"],
        },
        "suppressed_events": suppressed,
    }


def compute_quality_stats(conn: sqlite3.Connection) -> dict[str, Any]:
    chains = [dict(r) for r in conn.execute("SELECT * FROM task_chains ORDER BY created_at ASC").fetchall()]
    mrs = [dict(r) for r in conn.execute("SELECT * FROM merge_requests ORDER BY id ASC").fetchall()]
    pre_reviews = [dict(r) for r in conn.execute("SELECT * FROM pre_reviews ORDER BY id ASC").fetchall()]
    events = [dict(r) for r in conn.execute("SELECT * FROM queue_events ORDER BY id ASC").fetchall()]

    total_chains = len(chains)
    completed_chains = [c for c in chains if c["status"] == "MERGED"]
    completed_count = len(completed_chains)
    formal_submissions = sum(1 for m in mrs if int(m.get("round") or 0) > 0 and str(m.get("summary") or "") != "预审阻断占位")

    first_pass = 0
    human_intervened_chains = 0
    auto_merged_chains = 0
    total_duration_ms = 0
    duration_samples = 0
    mrs_by_chain: dict[str, list[dict[str, Any]]] = {}
    for m in mrs:
        cid = str(m.get("chain_id") or f"mr:{m['id']}")
        mrs_by_chain.setdefault(cid, []).append(m)

    for c in completed_chains:
        cid = str(c["chain_id"])
        cmrs = mrs_by_chain.get(cid, [])
        if int(c.get("dev_reworks_used") or 0) == 0 and len([x for x in cmrs if x["status"] != "SUPERSEDED"]) <= 1 and all(int(x.get("round") or 1) == 1 for x in cmrs):
            first_pass += 1
        if all(not bool(x.get("human_override")) for x in cmrs):
            auto_merged_chains += 1
        if cmrs:
            dur = max(int(x.get("updated_at") or 0) for x in cmrs) - min(int(x.get("created_at") or 0) for x in cmrs)
            if dur >= 0:
                total_duration_ms += dur
                duration_samples += 1

    for c in chains:
        cid = str(c["chain_id"])
        cmrs = mrs_by_chain.get(cid, [])
        if c["status"] == "BLOCKED_HUMAN" or any(x["status"] == "BLOCKED_HUMAN" or bool(x.get("human_override")) for x in cmrs):
            human_intervened_chains += 1

    rework_reasons: dict[str, int] = {cat: 0 for cat in REWORK_CATEGORIES}
    rework_reasons["UNKNOWN"] = 0
    blocked_reasons: dict[str, int] = {br: 0 for br in BLOCKED_REASONS}
    blocked_reasons["UNKNOWN"] = 0

    for m in mrs:
        cat = str(m.get("rework_category") or "").strip().upper()
        if cat in rework_reasons:
            rework_reasons[cat] += 1
        elif m["status"] == "CHANGES_REQUESTED":
            rework_reasons["UNKNOWN"] += 1
        if m["status"] == "BLOCKED_HUMAN":
            br = str(m.get("blocked_reason") or "").strip().upper()
            blocked_reasons[br if br in blocked_reasons else "UNKNOWN"] += 1

    verify_passed = sum(1 for e in events if e.get("action") == "verify_passed")
    verify_failed = sum(1 for e in events if e.get("action") == "verify_failed")
    verify_total = verify_passed + verify_failed

    by_branch: dict[str, dict[str, Any]] = {}
    for c in chains:
        br = str(c.get("source_branch") or "unknown")
        st = by_branch.setdefault(br, {"branch": br, "completed_tasks": 0, "first_pass": 0, "repeat_defects": 0, "rework_sum": 0, "chain_count": 0})
        st["chain_count"] += 1
        rw = int(c.get("dev_reworks_used") or 0)
        st["rework_sum"] += rw
        if c["status"] == "MERGED":
            st["completed_tasks"] += 1
            cmrs = mrs_by_chain.get(str(c["chain_id"]), [])
            if rw == 0 and all(int(x.get("round") or 1) == 1 for x in cmrs):
                st["first_pass"] += 1
        open_f = safe_json_loads(c.get("open_findings_json"), [])
        if any(int(f.get("consecutive_unfixed") or 1) >= 2 for f in open_f if isinstance(f, dict)):
            st["repeat_defects"] += 1

    members_stats = []
    for br, st in sorted(by_branch.items()):
        cc = max(1, st["chain_count"])
        comp = st["completed_tasks"]
        members_stats.append(
            {
                "branch": br,
                "completed_tasks": comp,
                "first_pass_rate": round(st["first_pass"] / comp, 4) if comp > 0 else 0.0,
                "repeat_defect_rate": round(st["repeat_defects"] / cc, 4),
                "avg_rework_rounds": round(st["rework_sum"] / cc, 2),
            }
        )

    pre_blocking = 0
    for pr in pre_reviews:
        for f in safe_json_loads(pr.get("findings_json"), []):
            if isinstance(f, dict) and f.get("severity") != "advisory":
                pre_blocking += 1
    formal_escapes = sum(
        1
        for m in mrs
        if m.get("pre_review_id") is not None and m.get("status") in ("CHANGES_REQUESTED", "BLOCKED_HUMAN")
    )

    judge_outcomes = {"clear": 0, "evidence": 0, "fix": 0, "manual": 0, "invalid": 0, "infra_error": 0, "strict_shortfall": 0}
    for m in mrs:
        rd = safe_json_loads(m.get("review_detail_json"), None)
        if not isinstance(rd, dict) or rd.get("decision_source") != "judge":
            continue
        rr = str(rd.get("risk_route") or "")
        if rr in judge_outcomes:
            judge_outcomes[rr] += 1
        elif rd.get("outcome") == "APPROVED":
            judge_outcomes["clear"] += 1
        elif m.get("blocked_reason") == "INFRASTRUCTURE_FAILURE":
            judge_outcomes["infra_error"] += 1
        elif rd.get("judge_policy") == "strict" and rd.get("outcome") != "APPROVED":
            judge_outcomes["strict_shortfall"] += 1

    denom_chains = max(1, total_chains)
    return {
        "overall": {
            "completed_tasks": completed_count,
            "total_chains": total_chains,
            "formal_submissions": formal_submissions,
            "first_pass_approval_rate": round(first_pass / completed_count, 4) if completed_count > 0 else 0.0,
            "avg_formal_review_rounds": round(sum(int(c.get("total_formal_rounds") or 0) for c in chains) / denom_chains, 2) if total_chains else 0.0,
            "avg_dev_rework_rounds": round(sum(int(c.get("dev_reworks_used") or 0) for c in chains) / denom_chains, 2) if total_chains else 0.0,
            "avg_pre_review_rounds": round(sum(int(c.get("pre_reviews_used") or 0) for c in chains) / denom_chains, 2) if total_chains else 0.0,
            "avg_task_duration_ms": int(total_duration_ms / duration_samples) if duration_samples > 0 else 0,
            "human_intervention_rate": round(human_intervened_chains / denom_chains, 4) if total_chains else 0.0,
            "auto_merge_success_rate": round(auto_merged_chains / completed_count, 4) if completed_count > 0 else 0.0,
            "main_gate_failure_rate": round(verify_failed / verify_total, 4) if verify_total > 0 else 0.0,
        },
        "rework_reasons": rework_reasons,
        "blocked_reasons": blocked_reasons,
        "members": members_stats,
        "review_quality": {
            "pre_review_runs": len(pre_reviews),
            "pre_review_blocking_findings": pre_blocking,
            "formal_escapes_after_pre_review": formal_escapes,
            "main_reviewer_missed_count": sum(int(c.get("review_missed_used") or 0) for c in chains),
            "judge_outcomes": judge_outcomes,
        },
    }
