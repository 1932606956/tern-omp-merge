# `tern-omp-merge` TODO.md 看板联动与全栈加固实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 为 `tern-omp-merge` 实现主分支单写权 `TODO.md` 看板全生命周期联动（看板驱动值守派活 + 主分支建卡派发 + 自动回写）、封堵全部 P0 状态机漏洞，并同步升级 Python CLI、OMP 扩展与 Tern Luau 四标签交互面板。

**Architecture:** 采用「Python 单一 TODO 写内核 + TS 零子进程热轮询」架构：`scripts/todo_board.py`（挂入 `scripts/merge_queue_cli.py`）唯一负责 `TODO.md` 增量解析、原子改写与 `todo_tasks` 写事务；TS `omp-extension/store.ts` 与 Python 双端同步升级 SQLite Schema v2 并加固合入状态机，在 MR 事务内实时更新 `todo_tasks.status` + `board_dirty=1`，由主分支内联或 2.5s 热轮询零磁盘开销补刷 `TODO.md`；Tern `window.luau` + `host.luau` 通过 `tern-omp-merge:prompt_op` 桥接 `WindowCx:prompt/pick` 补齐看板视图与全套弹窗操作。

**Tech Stack:** Python 3.10+ (stdlib `sqlite3`/`json`/`subprocess`/`hashlib`/`tempfile`), Bun / TypeScript (`bun:sqlite`), Luau (Tern Plugin SDK), SQLite WAL (`BEGIN IMMEDIATE`), `unittest` + `bun test`.

**Spec:** [docs/superpowers/specs/2026-12-24-todo-kanban-design.md](file:///C:/Users/19326/Desktop/tern-omp-merge/docs/superpowers/specs/2026-12-24-todo-kanban-design.md)

## Global Constraints

- Git `>= 2.38`（支持 `git merge-tree --write-tree`），所有子进程均使用 UTF-8 与 `core.quotepath=false` 兼容 Windows `cp936` 与中文路径。
- Python `>= 3.10`，严格零第三方依赖（仅标准库），文件写入统一 UTF-8 无 BOM 并保留原文件换行符风格（`\r\n` / `\n`）。
- `TODO.md` 位于主工作树根目录且不得纳入 Git 追踪（幂等写入 `<git-common-dir>/info/exclude`）；若已被 Git 追踪则 Fail-Closed 拒绝写入；开发分支提交若修改 `TODO.md` 在 `submit` 硬拦截。
- 严格单写权：开发工作树分支禁止读写 `TODO.md`；Python CLI 写看板/`rework` 硬校验 `--cwd` 必须位于 `target_branch` 主工作树（Tern Host 人类 UI 自动解析主工作树路径路由，开发分支 OMP Agent 传自身 `ctx.cwd` 被物理封锁）。
- SQLite 时间戳列（含 `todo_tasks.created_at`、`updated_at`、`completed_at`）统一使用 `INTEGER`（Unix 毫秒时间戳），与既有表保持一致；`queue.sqlite` 必须支持 Schema v1 → v2 无损幂等迁移。
- 外部 `tern_diff_block` 保持仅传 `{ worktree_path }` 向后兼容；Window 半区单次回调 ≤50ms（状态栏格式化 ≤4ms），Host 半区 ≤2s。
- 双语国际化文件 `locales/zh.toml` 与 `locales/en.toml` 键名与插值变量必须 100% 对称，源码零硬编码中文。

## Review Focus

- **并发人工编辑 `TODO.md` 与 CRLF/缩进子项保真**：主分支刷盘前检测到文件 `(mtime_ns, sha256)` 变化须重读合并一次，仍冲突则返回可重试错误且不损坏原文件缩进子项、`## Backlog` 自定义列与 `\r\n` 换行符（由 Task 2 `test_concurrent_edit_retry_and_crlf_preservation` 锁定）。
- **无 `## 审校中` 列的三列看板与带计数后缀标题（如 `## 待做 (3)`）**：当仓库 `TODO.md` 仅有三列（待做/进行中/已完成）或标题带数量后缀时，认领审校应留在 `进行中` 并更新标签 `· 审校中`，不得误建重复列或丢失卡片（由 Task 2 `test_three_column_and_counted_heading_mapping` 锁定）。
- **已合入 `MERGED` 后 `TODO.md` 刷盘失败的非致命降级**：当主分支刚完成 `git merge` 写入 `MERGED` 后遇到 `TODO.md` 被追踪或写入失败时，`finalizeVerification` 必须返回成功并保留 `board_dirty = 1` + 告警，绝不回滚已合入提交，随后由主分支 2.5s 热轮询无条件补刷成功（由 Task 3 `test_merged_flush_failure_is_nonfatal_and_recovers_via_poll` 锁定）。
- **开发分支有未跟踪新建文件或待合入单据时的准入拦截**：工作树即使 `git status --untracked-files=no` 干净，但存在未跟踪文件或存在 `QUEUED`/`CHANGES_REQUESTED`/`BLOCKED_HUMAN` 单据时，`dispatchable` 必须为 `false` 且给出明确 `ineligible_reason`（由 Task 2 `test_eligibility_blocks_untracked_files_and_pending_mr` 锁定）。
- **短进程 Python CLI 无 `--pid` 认领不被 2.5s 轮询误杀且超时可回收**：Python CLI 不传 `--pid` 执行 `claim`/`begin-merge` 后立刻调用 `reconcile_stale_locks` 不得回退状态；仅当 `updated_at` 超过 `stale_lock_ttl_sec` 时才按 TTL 回收（由 Task 1 `test_null_pid_ttl_lease_does_not_prematurely_reap` 锁定）。

---

## File Structure & Parallel Ownership Map

| 模块 | 文件 | 职责边界 |
| :--- | :--- | :--- |
| **Python 核心队列** | `scripts/merge_queue_cli.py` | Schema v2 迁移、P0 状态机加固、MR→`todo_tasks` 阶段一 SQLite 同步、`rework`/`todo` CLI 路由与 `status` 快照扩展 |
| **Python 看板内核** | `scripts/todo_board.py`（新建） | `TODO.md` 增量解析/无损写回、`.git/info/exclude` 与未追踪守卫、5 条件工作树准入、`todo` 全套写事务与阶段二刷盘 |
| **TS 核心引擎** | `omp-extension/store.ts` | Schema v2 迁移、P0 状态机加固、`requeue`/`config` 补齐、阶段一 SQLite 同步、Python `todo` 薄封装、2.5s 优先级值守与 `board_dirty` 补刷 |
| **OMP 交互层** | `omp-extension/index.ts` | `/todo-*` 与 P0 补齐斜杠命令、`todo_*` LLM 工具（含批量建卡派发）、单写权护栏与唤醒退避 |
| **Tern 插件 UI** | `host.luau`, `window.luau`, `omp-merge.css`, `locales/zh.toml`, `locales/en.toml` | 四标签面板（含看板任务页）、主工作树自动路由、`prompt_op` 弹窗输入桥接、`a` 键直通选择、`d` 键内置范围 Diff、状态栏同步与 i18n 清零 |
| **测试与文档** | `tests/test_merge_queue_cli.py`, `tests/test_todo_board.py`（新建）, `tests/store-core.test.ts`（新建）, `tests/cross-engine-todo.test.ts`（新建）, `tests/omp-extension-commands.test.ts`（新建）, `tests/test_luau_i18n_parity.py`（新建）, `README.md` | 单元、P0 回归、跨语言契约、命令工具契约与 i18n 对齐验证 |

---

### Task 1: SQLite Schema v2 迁移与 Python 合入状态机 P0 加固

**Files:**
- Modify: `scripts/merge_queue_cli.py`
- Test: `tests/test_merge_queue_cli.py`

**Interfaces:**
- Consumes: 既有 `scripts/merge_queue_cli.py` SQLite schema 与 `run_git` / `list_git_worktrees` 工具函数。
- Produces:
  - `SCHEMA_VERSION = "2"`，表 `todo_tasks(..., board_dirty INTEGER NOT NULL DEFAULT 0, created_at INTEGER, updated_at INTEGER, completed_at INTEGER)`，列 `merge_requests.todo_task_id INTEGER`，以及 `ensure_schema_migrations(conn)`（幂等兼容 v1 旧库）。
  - `get_meta(conn)` 新增返回字段：`todo_auto_dispatch: bool`、`todo_cooldown_sec: int`、`todo_file: str`、`todo_columns: dict[str, list[str]]`、`stale_lock_ttl_sec: int`。
  - `sync_todo_task_on_mr_change(conn, req_id: int, new_status: str, round_num: int, note: str = "") -> int | None`（同事务更新关联 `todo_tasks.status` 并置 `board_dirty = 1`）。
  - `cmd_rework(args)` 子命令（`rework --branch <b?> --feedback <text>`）及 P0 守卫（主分支校验、严禁 `REVIEWING` 直接合入、严禁 `MERGING`/`VERIFYING` 被 `reject`/`requeue`、孤儿分支空树 OID、NULL-PID TTL 租约、`submit` 拦截 `TODO.md`）。

- [ ] **Step 1: 在 `tests/test_merge_queue_cli.py` 编写 P0 回归与 Schema v2 失败测试**

新增 6 个测试方法：
1. `test_p0_state_machine_guards_and_branch_enforcement`：断言子分支调 `claim`/`verdict`/`rework` 失败；未 `claim` 的 `QUEUED` 单据调 `verdict` 失败；`REVIEWING` 单据跳过 `verdict` 直接调 `begin-merge` 失败；`VERIFYING` 单据调 `reject`/`requeue` 失败；`verdict` 完成后 `claimed_by_pid` 为 `None`；`heartbeat --state offline` 清空 `omp_pid`。
2. `test_null_pid_ttl_lease_does_not_prematurely_reap`：不传 `--pid` 执行 `claim`，立刻执行 `status`（触发 `reconcile_stale_locks`）断言状态仍为 `REVIEWING`；将 `updated_at` 回拨超过 `stale_lock_ttl_sec`（1800s）后再次 `status`，断言自动回收为 `QUEUED`。
3. `test_orphan_branch_sensitive_path_is_detected`：在无共同祖先的 `--orphan` 分支提交 `auth_secret.txt`，执行 `submit` 断言 `changed_files` 包含 `auth_secret.txt` 且被拦截为 `BLOCKED_HUMAN`。
4. `test_submit_blocks_todo_md_and_links_active_todo_task`：在开发分支提交修改 `TODO.md` 后调 `submit`，断言返回 `ok=False` 且错误含 `TODO.md`；去掉 `TODO.md` 后为该分支在 `todo_tasks` 预置 `IN_PROGRESS` 任务，再 `submit` 断言 `merge_requests.todo_task_id` 与 `todo_tasks.merge_request_id` 双向绑定。
5. `test_rework_subcommand_round_melt_boundary`：验证 `rework` 在 `max_rounds=3` 时 R2→R3 仍保持 `CHANGES_REQUESTED`（不提前熔断），第 4 轮才入 `BLOCKED_HUMAN`。
6. `test_schema_v1_migrates_idempotently_to_v2`：手工构造无 `todo_tasks` 表且无 `todo_task_id` 列的 v1 SQLite，调用 `open_db(..., create=True)` 断言迁移成功且重复调用幂等。

- [ ] **Step 2: 运行测试确认失败**

Run: `python -B -E -m unittest tests.test_merge_queue_cli -v`
Expected: 新增的 6 个用例全部 FAIL / ERROR（原 3 个用例保持 PASS）。

- [ ] **Step 3: 实现 `scripts/merge_queue_cli.py` Schema v2 迁移与全部 P0 加固**

在 `scripts/merge_queue_cli.py` 中实现：
- 更新 `SCHEMA_VERSION = "2"` 与 `SCHEMA_SQL`（追加 `todo_tasks` 表、`idx_todo_status`、`idx_todo_branch`、`idx_todo_dirty` 索引，并在 `merge_requests` 增加 `todo_task_id INTEGER`）。
- 新增 `ensure_schema_migrations(conn)` 并在 `open_db`（含 `create=False` 打开已存在库时用只读检测按需升级，或写连接自动补齐缺失表/列）中幂等执行。
- 扩展 `get_meta`、`set_meta`、`sync_policy_file` 支持 `todo_auto_dispatch`、`"20"` 默认 `todo_cooldown_sec`、`"TODO.md"` 默认 `todo_file`、`todo_columns_json`、`"1800"` 默认 `stale_lock_ttl_sec`。
- 加固 `compute_changed_files`：当 `base_sha == ""` 时改用 `git diff --name-only 4b825dc642cb6eb9a060e54bf8d69288fbee4904 <head_sha>`。
- 加固 `reconcile_stale_locks`：同时查询 `claimed_by_pid IS NOT NULL`（PID 探活）与 `claimed_by_pid IS NULL`（`now_ms() - updated_at > stale_lock_ttl_sec * 1000`）。
- 加固 `cmd_submit`：检测 `changed_files` 中存在规范化路径等于 `todo_file`（忽略大小写）则报错拒绝；提交前清理该分支旧未消费 `dev` 信号；自动关联该分支活跃 `todo_tasks.id`（仅更新 SQLite）。
- 加固 `cmd_claim` / `cmd_verdict` / `cmd_begin_merge` / `cmd_human_gate` / `cmd_heartbeat`：主分支校验、`REVIEWING`→`verdict`→`APPROVED`→`begin-merge` 严格状态链、`verdict` 清空 `claimed_by_pid`、`reject`/`requeue` 拒绝 `MERGING`/`VERIFYING`、`heartbeat --state offline` 清空 `omp_pid`。
- 新增 `sync_todo_task_on_mr_change` 并在 `cmd_claim`/`cmd_verdict`/`cmd_begin_merge`/`cmd_finish_verify`/`cmd_human_gate`/`cmd_rework` 事务内调用；新增 `cmd_rework` 与 parser 注册。

- [ ] **Step 4: 运行 Python 单元测试验证全部通过**

Run: `python -B -E -m unittest discover -s tests -v`
Expected: `test_merge_queue_cli`（9 个用例）+ `test_review_provider`（5 个用例）全部 OK。

- [ ] **Step 5: 提交 Task 1**

```powershell
git add scripts/merge_queue_cli.py tests/test_merge_queue_cli.py
git commit -m "fix(queue): harden Python state machine P0 guards and migrate schema to v2"
```

---

### Task 2: Python 单一 `TODO.md` 写内核（`scripts/todo_board.py`）与 CLI 集成

**Files:**
- Create: `scripts/todo_board.py`
- Modify: `scripts/merge_queue_cli.py`
- Test: `tests/test_todo_board.py`

**Interfaces:**
- Consumes: Task 1 的 `open_db`、`get_meta`、`set_meta`、`sync_policy_file`、`resolve_repo_paths`、`list_git_worktrees`、`current_branch_and_head`、`is_pid_alive`、`log_event`、`enqueue_wake`、`now_ms`、`run_git`、`sync_todo_task_on_mr_change`。
- Produces:
  - `scripts/todo_board.py` 导出：
    - `DEFAULT_COLUMN_ALIASES: dict[str, list[str]]`
    - `ensure_todo_excluded(common_dir: str, todo_file: str) -> None`
    - `assert_todo_untracked(main_toplevel: str, todo_file: str) -> None`
    - `parse_todo_markdown(text: str, custom_columns: dict[str, list[str]] | None = None) -> dict[str, Any]`
    - `evaluate_worktree_eligibility(conn, cwd: str, meta: dict[str, Any]) -> list[dict[str, Any]]`
    - `cmd_todo_status(cwd: str) -> dict[str, Any]`
    - `cmd_todo_sync(cwd: str, init_board: bool = False) -> dict[str, Any]`
    - `cmd_todo_add(cwd: str, title: str, body: str = "", branch: str = "", assign: bool = False) -> dict[str, Any]`
    - `cmd_todo_assign(cwd: str, task_id: int | None, card_line: int | None, branch: str, note: str = "") -> dict[str, Any]`
    - `cmd_todo_unbind(cwd: str, task_id: int, requeue_board: bool = False, note: str = "") -> dict[str, Any]`
    - `cmd_todo_auto(cwd: str, enabled: bool | None, cooldown_sec: int | None) -> dict[str, Any]`
    - `try_flush_board_nonfatal(cwd: str) -> str | None`（仅当 `cwd` 位于主分支且 `TODO.md` 存在/有脏任务时尝试刷盘，失败返回告警文本而不抛异常）
  - `scripts/merge_queue_cli.py` 新增子命令 `todo {status|sync|add|assign|unbind|auto}`，在主分支写命令（`claim`/`verdict`/`begin-merge`/`finish-verify`/`approve`/`reject`/`requeue`/`rework`）后调用 `try_flush_board_nonfatal` 并附加 `todo_sync_warning`（如有），且 `cmd_status` 返回 `todo` 聚合块。

- [ ] **Step 1: 创建 `tests/test_todo_board.py` 编写全套看板引擎与 CLI 失败测试**

覆盖以下测试方法：
1. `test_exclude_and_tracked_file_fail_closed`：初始化后 `.git/info/exclude` 幂等包含 `TODO.md`；若 `TODO.md` 被 `git add && git commit` 追踪，调用 `todo add`/`todo sync` 必须 Fail-Closed 报错且不写入文件。
2. `test_parse_and_lossless_lifecycle_roundtrip`：构造含自定义列 `## Backlog`、四列中文标题、缩进多行子项的 `TODO.md`，验证完整流转：`todo add` → `todo assign`（移入进行中 + 写 `[T1 @feat/a]` + 写 `wake_signals(kind='task_assigned')` + 返回 `dev_omp_pid` + 保留缩进子项与 `## Backlog`）→ `feat/a` `submit`（不碰 `TODO.md`）→ `main` `claim`（移入 `## 审校中` + `· 审校中`）→ `verdict changes_requested`（退回 `## 进行中` + `· 返工R1`）→ 重提并 `MERGED`（勾 `[x]` 移入 `## 已完成`）。
3. `test_three_column_and_counted_heading_mapping`（Review Focus）：仅含 `## 待做 (2)` / `## 进行中` / `## 已完成` 三列时，`claim` 保留卡片在 `## 进行中` 并带 `· 审校中`，不新建重复列。
4. `test_blocked_and_rejected_stay_in_place_and_free_worktree_on_reject`：`BLOCKED_HUMAN` 打 `⚠ 待人工裁决` 且锁定分支；`REJECTED` 打 `✕ 已驳回` 留在原列不退回待做，且释放分支可重新分配。
5. `test_human_drag_to_done_and_delete_card_detaches_without_recreating`：人工在 `TODO.md` 将托管卡移至 `## 已完成` 或直接删除该卡后调 `todo sync`，断言 SQLite 置 `DONE`/`CANCELLED` 且已删卡片绝不被重建。
6. `test_eligibility_blocks_untracked_files_and_pending_mr`（Review Focus）：逐一验证 5 条准入条件（非主分支、OMP 在线且 `idle`、无已跟踪修改且**无未跟踪文件**、无活跃 MR、无在途任务），返回准确 `dispatchable` 与 `ineligible_reason`；开发分支调 `todo add`/`assign`/`unbind`/`auto` 硬拒绝。
7. `test_concurrent_edit_retry_and_crlf_preservation`（Review Focus）：使用 CRLF（`\r\n`）文件验证写后仍保持 `\r\n`；模拟写入前并发修改文件哈希时触发一次重读合并成功，连续冲突时安全报错且保留人类修改内容。
8. `test_todo_unbind_requeue_and_status_payload`：验证 `todo unbind --requeue-board` 退回待做列并清除 `@branch`、`todo auto --on --cooldown 15` 写入策略，以及 `merge_queue_cli.py status` 返回 `todo` 块与 `requests[*].todo_task_id`。

- [ ] **Step 2: 运行测试确认失败**

Run: `python -B -E -m unittest tests.test_todo_board -v`
Expected: FAIL (`ModuleNotFoundError: No module named 'todo_board'`).

- [ ] **Step 3: 实现 `scripts/todo_board.py` 并接入 `scripts/merge_queue_cli.py`**

- 在 `scripts/merge_queue_cli.py` 顶部确保 `os.path.dirname(os.path.abspath(__file__))` 位于 `sys.path`，以支持 `python -B -E scripts/merge_queue_cli.py` 零配置导入同目录 `todo_board`。
- 实现 `scripts/todo_board.py` 完整解析、增量行级移动/标签替换、原子 temp+`os.replace` 写盘（含 mtime/sha256 重试一次）、5 条件工作树准入计算、唤醒 Prompt 构造（含同步 `main`、禁碰 `TODO.md`、`/merge-ready` 交付四项规范）、单写权校验（校验当前 `--cwd` 处于 `target_branch` 且位于对应主工作树）。
- 在 `scripts/merge_queue_cli.py` 注册 `todo` 子命令组（`status`/`sync`/`add`/`assign`/`unbind`/`auto`），在 `cmd_init` 幂等调用 `ensure_todo_excluded`，在主分支写命令后调用 `try_flush_board_nonfatal` 并附带 `todo_sync_warning`，在 `cmd_status` 挂载 `todo` 快照。

- [ ] **Step 4: 运行全量 Python 测试验证通过**

Run: `python -B -E -m unittest discover -s tests -v`
Expected: `test_merge_queue_cli` + `test_review_provider` + `test_todo_board` 全部 OK。

- [ ] **Step 5: 提交 Task 2**

```powershell
git add scripts/todo_board.py scripts/merge_queue_cli.py tests/test_todo_board.py
git commit -m "feat(todo): add single-writer Python TODO.md board engine and CLI subcommands"
```

---

### Task 3: TS 核心引擎 P0 加固、Schema v2、Python 看板桥接与 2.5s 优先级值守

**Files:**
- Modify: `omp-extension/store.ts`
- Test: `tests/store-core.test.ts`（新建）
- Test: `tests/cross-engine-todo.test.ts`（新建）

**Interfaces:**
- Consumes: Task 2 的 `scripts/merge_queue_cli.py todo {status|sync|add|assign|unbind|auto}` JSON CLI 契约。
- Produces:
  - `omp-extension/store.ts` 更新/新增导出：
    - `SCHEMA_VERSION = "2"`，`QueueMeta` 扩展 `todo_auto_dispatch` / `todo_cooldown_sec` / `todo_file` / `todo_columns` / `stale_lock_ttl_sec`，`MergeRequestRecord` 扩展 `todo_task_id: number | null`。
    - `humanGateOverride(cwd, id, action: "approve" | "reject" | "requeue", note?, directMerge?)`
    - `updateQueueConfig(cwd, patch)`（同步 `policy.json`）
    - `todoStatus(cwd)`、`todoSync(cwd, initBoard?)`、`todoAdd(cwd, title, body?, branch?, assign?)`、`todoAssign(cwd, opts: { id?: number; cardLine?: number; branch: string; note?: string })`、`todoUnbind(cwd, id, requeueBoard?, note?)`、`todoAuto(cwd, enabled?: boolean, cooldownSec?: number)`（薄封装调 Python CLI，严格透传错误与 JSON）。
    - `pollWakeAndPendingWork(cwd)` 升级返回 `{ shouldWake, role, branch, prompt, kind?: "merge" | "rework" | "task_assigned" | "todo_dispatch", signalId?: number, todoSyncWarning?: string }`，并在消费子分支信号前支持投递失败安全回滚（或提供 `ackWakeSignal(cwd, signalId)` / 内置异常回退）。
    - 主分支写函数（`claimNextRequest`、`recordVerdict`、`executeLocalMerge`、`finalizeVerification`、`humanGateOverride`、`issueReworkOrder`）返回可选 `todoSyncWarning?: string`。

- [ ] **Step 1: 创建 `tests/store-core.test.ts` 与 `tests/cross-engine-todo.test.ts` 编写失败测试**

1. `tests/store-core.test.ts` 覆盖：
   - TS 状态机全链路（`initQueue` → `submitMergeRequest` → `claimNextRequest` → `recordVerdict` → `executeLocalMerge` → `finalizeVerification` 含失败 `git reset --keep` 回滚与成功 `MERGED`）；
   - 全部 P0 回归：子分支 `claim`/`verdict` 拒绝、`REVIEWING` 直接 `executeLocalMerge` 拒绝、`QUEUED` 跳步 `recordVerdict` 拒绝、`humanGateOverride` 拦截 `MERGED` 及 `MERGING`/`VERIFYING`、`humanGateOverride("approve", ..., true)` 直通 `APPROVED`、`humanGateOverride("requeue")`、孤儿分支敏感路径拦截、`submitMergeRequest` 拦截 `TODO.md`、`issueReworkOrder` 轮次边界、`updateQueueConfig` 热更新、`reconcileStaleLocks` PID 回收与 NULL-PID TTL 回收。
2. `tests/cross-engine-todo.test.ts` 覆盖：
   - 场景 1 & 2 跨语言端到端流转：TS `todoAdd` 写卡 → `todoAssign` 派发给干净空闲 `feat/a` → `feat/a` 侧 `pollWakeAndPendingWork` 收到 `task_assigned` 唤醒（含同步 `main` & 禁碰 `TODO.md` 指引）→ `feat/a` 提交并通过 TS `submitMergeRequest` 绑定 `todo_task_id`（不碰 `TODO.md`）→ 主分支 TS `claim` / `verdict` / `executeLocalMerge` / `finalizeVerification` 自动刷盘更新 `TODO.md` 至 `## 已完成`；
   - `test_merged_flush_failure_is_nonfatal_and_recovers_via_poll`（Review Focus）：合入 `MERGED` 时模拟刷盘失败，断言 `finalizeVerification` 返回成功且带 `todoSyncWarning`、`board_dirty=1`，修复冲突后主分支 `pollWakeAndPendingWork` 无条件补刷成功并清零 `board_dirty`；
   - 主分支 2.5s 值守优先级与冷却期测试：`todo_auto_dispatch=true` 时，合入队列有 `QUEUED` 单据则优先唤醒审校；队列清空后若 `TODO.md` mtime < `cooldown_sec` 则不唤醒；超过冷却期且存在干净空闲分支时唤醒主分支统筹派发，且重复轮询受退避保护不刷屏。

- [ ] **Step 2: 运行 Bun 测试确认失败**

Run: `bun test --timeout 60000 tests/store-core.test.ts tests/cross-engine-todo.test.ts`
Expected: FAIL（新增导出与 P0 守卫尚未实现）。

- [ ] **Step 3: 实现 `omp-extension/store.ts` 升级与跨引擎桥接**

- 同步 Schema v2（`todo_tasks` 表 + `ensureSchemaMigrations` + `merge_requests.todo_task_id`）。
- 逐项落实 P0 加固（与 Task 1 完全等价），在每处 MR 写事务内调用 `syncTodoTaskOnMrChange`。
- 实现 `resolvePythonBin()`（`OMP_MERGE_PYTHON` → `python` → `python3`）与 `runMergeCli(cwd, args)`（定位 `path.resolve(import.meta.dir, "..", "scripts", "merge_queue_cli.py")`，设置 `PYTHONUTF8=1`，解析 JSON），封装 `todoStatus` / `todoSync` / `todoAdd` / `todoAssign` / `todoUnbind` / `todoAuto` 及 `tryFlushTodoBoardNonFatal(cwd)`。
- 升级 `pollWakeAndPendingWork`：先无条件检查主分支 `board_dirty=1` 触发非阻塞补刷；再按「合入队列 > TODO 空闲值守（mtime 冷却 + 纯内存快速预筛 + 退避）」优先级决定唤醒；子分支投递前提供 `markWakeConsumed` / 失败回滚机制。

- [ ] **Step 4: 运行全部 Bun + Python 测试验证通过**

Run: `bun test --timeout 60000 tests/review-provider.test.ts tests/store-core.test.ts tests/cross-engine-todo.test.ts`
Expected: 全部 PASS，0 fail。

- [ ] **Step 5: 提交 Task 3**

```powershell
git add omp-extension/store.ts tests/store-core.test.ts tests/cross-engine-todo.test.ts
git commit -m "feat(omp-store): harden TS engine P0 guards, add TODO CLI bridge and priority watchdog"
```

---

### Task 4: OMP 主分支 `/todo-*` 命令、批量派发 Agent 工具与交互加固

**Files:**
- Modify: `omp-extension/index.ts`
- Test: `tests/omp-extension-commands.test.ts`（新建）

**Interfaces:**
- Consumes: Task 3 的 `omp-extension/store.ts` 全部导出（含 `todoStatus` / `todoSync` / `todoAdd` / `todoAssign` / `todoUnbind` / `todoAuto` / `humanGateOverride(..., directMerge)` / `updateQueueConfig`）。
- Produces:
  - 斜杠命令：`/todo-status`、`/todo-add`、`/todo-dispatch`、`/todo-auto`、`/todo-sync`、`/merge-requeue`、`/merge-config`（及加固后的 `/merge-run`、`/merge-approve [--direct]`、`/merge-reject`、`/merge-status`）。
  - LLM 工具：`todo_list_board`、`todo_create_and_assign`（支持单条与批量 `items[]`）、`todo_assign_existing`、`todo_sync_board`、`todo_unbind`（全部包 `try/catch`，写工具严禁开发分支执行）。

- [ ] **Step 1: 创建 `tests/omp-extension-commands.test.ts` 编写命令与工具契约失败测试**

通过轻量 mock `ExtensionAPI`（捕获 `registerCommand`、`registerTool`、`on`、`sendUserMessage`）在真实临时 Git 多 worktree 仓库上验证：
1. 注册的命令清单包含全部 9 个既有 `/merge-*` + `/merge-requeue` + `/merge-config` + 5 个 `/todo-*`（共 16 个命令），工具清单包含 7 个既有 `merge_*` + 5 个 `todo_*`（共 12 个工具）。
2. 在开发分支调用 `/todo-add`、`/todo-dispatch`、`/todo-auto`、`/todo-sync`、`/merge-run` 及 `todo_create_and_assign` / `todo_assign_existing` / `todo_unbind` 全部返回明确中文拒绝提示且不触碰 `TODO.md`；调用 `/todo-status` 与 `todo_list_board` 只读成功。
3. 在主分支调用 `todo_create_and_assign` 批量传入 2 个任务并分别指派给 2 个空闲干净开发分支，断言原子写入 `TODO.md` 两张卡片并返回两个分支的派发结果与 `devOmpPid`；传入非数字后缀单号（如 `/merge-approve 12abc`）被严格正整数校验拦截；`merge_submit` 重复提单明确提示 `duplicate`；`merge_claim_next` 暴露 `human_override`、`source_worktree` 与 `todo_task_id`；`merge_finalize_verify` 输出 `devOmpPid` 与 `todoSyncWarning`。

- [ ] **Step 2: 运行测试确认失败**

Run: `bun test --timeout 60000 tests/omp-extension-commands.test.ts`
Expected: FAIL（新增命令与工具尚未注册）。

- [ ] **Step 3: 实现 `omp-extension/index.ts` 新增命令、工具与加固**

- 新增严格正整数解析 helper `parsePositiveIntId(raw)`（正则 `/^[1-9]\d*$/`，拦截 `"12abc"` 与负数）。
- 为全部 12 个工具的 `execute` 包裹 `try/catch`，返回结构化中文错误与下一步行动指引。
- 注册 `/todo-status`、`/todo-add`、`/todo-dispatch`、`/todo-auto`、`/todo-sync`、`/merge-requeue`、`/merge-config`；升级 `/merge-approve` 支持 `--direct`，升级 `/merge-run` 校验主分支并支持 `--force` / 暂停提示，升级 `formatSummaryMarkdown` 展示 `pause_reason` 与任务编号 `[T<id>]`。
- 注册 `todo_list_board`、`todo_create_and_assign`、`todo_assign_existing`、`todo_sync_board`、`todo_unbind`；升级 `tryAutoWake` 在 `sendUserMessage` 失败时回滚消费标记并记录退避状态。

- [ ] **Step 4: 运行全部 Bun 测试验证通过**

Run: `bun test --timeout 60000 tests/review-provider.test.ts tests/store-core.test.ts tests/cross-engine-todo.test.ts tests/omp-extension-commands.test.ts`
Expected: 全部 PASS，0 fail。

- [ ] **Step 5: 提交 Task 4**

```powershell
git add omp-extension/index.ts tests/omp-extension-commands.test.ts
git commit -m "feat(omp): add main-branch /todo-* commands, batch dispatch tools, and P0 guards"
```

---

### Task 5: Tern Luau 四标签看板面板、弹窗输入桥接与全量 UI/i18n 修复

**Files:**
- Modify: `host.luau`
- Modify: `window.luau`
- Modify: `omp-merge.css`
- Modify: `locales/zh.toml`
- Modify: `locales/en.toml`
- Test: `tests/test_luau_i18n_parity.py`（新建）

**Interfaces:**
- Consumes: Task 2 的 `merge_queue_cli.py status`（含 `todo` 块与 `todo_task_id`）、`todo {add|assign|unbind|auto|sync}`、`rework`、`approve --direct-merge`、`reject --note`、`config --verify-cmd`。
- Produces:
  - `window.luau` 链接路由 `tern-omp-merge:prompt_op?op=<op>&...`（支持 `todo_add`、`todo_assign`、`todo_unbind`、`approve_pick`、`reject_note`、`rework_peer`、`config_verify`）及 Host ↔ Window 状态栏推送同步。
  - `host.luau` 四标签视图（`1` 待处理 / `2` 全部 / `3` 看板任务 / `4` 工作树）、主工作树写路由 `resolve_main_worktree_cwd(state)`、防抖 `refresh_dir`、`d` 键向后兼容外部 `tern_diff_block` + 内置精确范围 Diff，以及全量多语言键与 `locale` 事件重绘。

- [ ] **Step 1: 创建 `tests/test_luau_i18n_parity.py` 编写静态契约与 i18n 失败测试**

验证：
1. `locales/zh.toml` 与 `locales/en.toml` 的全部 section + key 集合、插值占位符 `{...}` 100% 一致，且无未引用的悬空 key。
2. `host.luau` 与 `window.luau` 中所有 `t("...")` 引用键均存在于双语文件中；非注释/非类型代码行中**零硬编码中文字符串**（允许 `tern.i18n.t` 注释除外，静态正则扫描字符串字面量拦截残留中文）。
3. `host.luau` 与 `window.luau` 包含预期的 `prompt_op` 全部操作码（`todo_add`/`todo_assign`/`todo_unbind`/`approve_pick`/`reject_note`/`rework_peer`/`config_verify`）、4 个标签页（`active`/`all`/`todo`/`peers`）、`resolve_main_worktree_cwd` 主工作树路由及 `tern.on("locale")` 监听。

- [ ] **Step 2: 运行静态测试确认当前存在失败项**

Run: `python -B -E -m unittest tests.test_luau_i18n_parity -v`
Expected: FAIL（检出 13 处硬编码中文、4 个悬空 key、缺少 `prompt_op` 与 `todo` 标签页）。

- [ ] **Step 3: 更新 `locales/zh.toml`、`locales/en.toml`、`omp-merge.css`、`window.luau` 与 `host.luau`**

- `locales/zh.toml` & `locales/en.toml`：清理/启用原有 4 个悬空 key，补齐原 13 处硬编码中文对应的双语 key 及所有看板任务页、弹窗提示、快捷键提示栏、直通放行选择的新增 key。
- `window.luau`：
  - 在 `tern.route.link` 实现 `prompt_op`（`todo_add` 用 `cx:prompt`；`todo_assign` 先通过 `cx.hosts:send(nil, { kind = "get_dispatchable_peers", cwd = cwd })` 取回实时 `dispatchable == true` 工作树列表再用 `cx:pick` 选择；`todo_unbind` 用 `cx:pick` 选退回待做或取消托管；`approve_pick` 用 `cx:pick` 选 `QUEUED` 或 `--direct-merge`；`reject_note` / `rework_peer` / `config_verify` 用 `cx:prompt`），收集结果后通过 `cx.hosts:send(nil, { kind = "prompt_result", ... })` 回传 Host，并依据回包中的最新 `chip` 更新 `cached_chip` 与调用 `tern.chrome.refresh()`。
  - `open_worktree_diff`：外部 `tern_diff_block` 严格保持 `cx:new_block(custom_block, { cwd }, "glimpse")`；内置路径读取 `base` & `head` 查询参数，打开 `cx.git:open(cwd, { how = "glimpse" })` 后在 `base ~= "" and head ~= ""` 且 `cx.git.annotate` 可用时调用范围批注（`pcall` 兜底兼容）。
  - `toggle_pause` 回包、`prompt_result` 回包及 `tern.on("locale")` 均主动同步 `cached_chip`（`notify_host_cwd`）并刷新状态栏。
- `host.luau`：
  - 扩展类型与快照解析（`TodoTaskItem`、`TodoCardItem`、`TodoSummary`、`todo_task_id`）。
  - 实现 `resolve_main_worktree_cwd(state)`：从快照 `peers` 定位 `role == "main"` 工作树，看板写操作与 `rework`/`config` 自动以该路径作为 `--cwd` 调用 Python CLI（无主工作树时 toast 明确提示）。
  - 扩展左栏为 4 标签页（`1` 待处理、`2` 全部、`3` 看板任务、`4` 工作树），新增 `build_todo_table` 与 `build_todo_detail`；单据表与详情展示 `[T<id>]`；工具栏新增「新建任务 (`n`)」「自动值守 (`t`)」「配置门禁」按钮；状态栏卡片保持单点普通 `approve`，主面板 `a` 键走 `prompt_op?op=approve_pick`，`x` 键在单据页拦截 `MERGING`/`VERIFYING` 并走 `reject_note`，`u` 键补入底部 dock 提示。
  - 为 `refresh_dir` 增加按目录 `in_flight` + 防抖合并（覆盖 `command_finished`）；监听 `tern.on("locale")` 刷新 widget 与全部已挂载 blocks；同步 `cached_chip` 至 Window；消除全部 13 处硬编码中文。
- `omp-merge.css`：为任务徽章、自动值守状态芯片与四标签条补充对齐 Geist Glass 的轻量样式。

- [ ] **Step 4: 运行静态检查与 Tern 插件加载检查**

Run:
```powershell
python -B -E -m unittest tests.test_luau_i18n_parity -v
tern plugin list
```
Expected: `test_luau_i18n_parity` 全部 OK，`tern plugin list` 显示 `omp-merge 0.1.0 ... 就绪`（零语法/加载错误）。

- [ ] **Step 5: 提交 Task 5**

```powershell
git add host.luau window.luau omp-merge.css locales/zh.toml locales/en.toml tests/test_luau_i18n_parity.py
git commit -m "feat(tern-ui): add 4-tab TODO kanban view, prompt_op bridge, main-worktree routing and full i18n"
```

---

### Task 6: 文档同步与全栈端到端验收

**Files:**
- Modify: `README.md`

**Interfaces:**
- Consumes: Task 1–5 最终落盘的全部命令、工具、快捷键与 `TODO.md` 格式契约。
- Produces: 与代码 100% 对齐的 `README.md` 与全绿验证证据。

- [ ] **Step 1: 更新 `README.md`**

补充：
- 主分支 `TODO.md` 看板联动章节（`.git/info/exclude` 本地隔离、中英文列映射、卡片标签格式 `[T12 @feat/a #MR3]`、5 条工作树准入条件、主分支单写权与 20 秒草稿冷却期）。
- OMP 斜杠命令表新增 `/todo-status`、`/todo-add`、`/todo-dispatch`、`/todo-auto`、`/todo-sync`、`/merge-requeue`、`/merge-config` 及 `/merge-approve --direct`，并修正既有命令说明。
- OMP Agent 工具表新增 `todo_list_board`、`todo_create_and_assign`、`todo_assign_existing`、`todo_sync_board`、`todo_unbind`。
- Tern 队列面板快捷键表更新为 4 标签页（`1`/`2`/`3`/`4`）及 `n`（新建任务）、`g`（派发任务）、`t`（切换自动值守）、`a`（放行/直通选择）。
- 测试命令补充新测试套件。

- [ ] **Step 2: 运行全栈测试套件与环境校验**

Run:
```powershell
python -B -E -m unittest discover -s tests -v
bun test --timeout 60000 tests/review-provider.test.ts tests/store-core.test.ts tests/cross-engine-todo.test.ts tests/omp-extension-commands.test.ts
bun -e "import ext from 'C:/Users/19326/.omp/agent/extensions/omp-merge.ts'; console.log('omp-ext:', typeof ext);"
tern plugin list
git status --short
```
Expected:
- Python unittest 全部 OK（0 failures / 0 errors）
- Bun test 全部 PASS（0 fail）
- `omp-ext: function`
- `tern plugin list` 显示 `omp-merge 0.1.0 ... 就绪`
- `git status --short` 仅余待提交文档改动（或提交后干净）

- [ ] **Step 3: 提交 Task 6**

```powershell
git add README.md
git commit -m "docs: document TODO.md kanban integration, new commands, tools and Tern UI shortcuts"
```
