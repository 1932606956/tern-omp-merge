# `tern-omp-merge` 主分支 TODO.md 看板联动与全栈加固设计文档

- **日期**：2026-12-24
- **范围**：全栈一步到位（Python 单一 TODO 写内核 + SQLite Schema 扩展 + OMP 主分支命令/工具与值守调度 + P0 合入状态机加固 + Tern Luau 任务视图与弹窗交互 + 跨语言测试）
- **状态**：Builder Check 复核完成，待用户最终审批

---

## 1. 背景与核心意图（Intent & Why）

`tern-omp-merge` 目前已打通多 `git worktree` 并行 Agent 开发的「下游合入闭环」（子分支提单 → 主分支串行审校/返工 → 本地试合入与 `git reset --keep` 回滚），但缺少「上游任务入口与看板同步」：用户在 Tern 看板（`TODO.md`）记录 BUG/优化项，或在主分支直接口头统筹分派多个任务时，仍需手动在各终端切换传话并手工维护看板卡片状态。

本次扩展旨在围绕**单一写权（Single Writer）**建立完整的「看板 ↔ 主分支统筹 ↔ 开发 Worktree ↔ 合入队列」闭环，覆盖三类核心工作流：

1. **看板驱动派发（场景 1）**：用户在 `TODO.md` 的「待做」列填入 BUG 或优化项；主分支在合入队列空闲且开启自动值守时（防草稿冷却期后）自动认领并统筹分配给空闲干净的开发工作树，也可随时在主分支手动命令触发。
2. **主分支统筹建卡并派发（场景 2）**：用户在主分支通过命令或自然语言直接安排一个或多个任务；由主分支统一写入 `TODO.md` 看板，再按工作树池状态统筹分配到开发分支执行。
3. **严格单写权隔离（边界 3）**：开发工作树分支严禁读写或提交 `TODO.md`，所有看板状态流转全部由主分支统一落盘维护，彻底避免多工作树写冲突与 Git 脏树阻断。

---

## 2. 目标、非目标与反目标（Goals / Non-Goals / Anti-Goals）

### Goals
- **零 Git 污染的本地看板联动**：`TODO.md` 驻留主工作树根目录并写入 `<git-common-dir>/info/exclude`（仅当前开发机本地生效），绝不阻塞主分支干净合入与 `git reset --keep` 回滚。
- **无损增量改写**：适配 Tern 标准 Markdown 看板（`##` 分列 + `- [ ]`/`- [x]` 卡片），保留用户手写描述、缩进子项、卡片顺序与其他自定义列（如 `## Backlog`、`## 草稿`）。
- **严格工作树准入调度**：仅向满足「在线 `idle` + 工作树完全干净 + 无在途/待合入单据 + 无在途任务」的开发工作树派活；唤醒词要求开发分支开工前先同步最新 `main`。
- **值守防误触**：合入审校永远优先于领新活；自动派活有独立开关（联动队列暂停）和默认 20 秒文件静止冷却期，防止刚敲半行草稿被抢跑。
- **全生命周期自动回写**：派发、认领审校、打回返工、阻塞/驳回、本地 `MERGED` 全流程由主分支自动同步到 `TODO.md`；人类手动拖到已完成或删卡时自动解除托管。
- **P0 状态机加固与 Tern UI 全栈接通**：封堵前期审计确认的门禁跳步、终态篡改、验证期驳回污染主树、空 PID 僵尸锁与主分支越权漏洞；在 Tern 面板接入任务视图及基于 `WindowCx:prompt/pick` 的弹窗派发/建卡/解绑交互。

### Non-Goals
- 不自动执行 `git worktree add` 新建分支/目录，也不自动拉起新的 OMP 进程或终端窗口。
- 不支持将 `TODO.md` 作为跨人协同的 Git 远端追踪文档进行自动 `git commit` 或 `git push`。
- 不在开发工作树自动执行 `git rebase`/`git merge main`（仅在派活唤醒指令中要求开发分支 Agent 自行同步最新 `main`，保持主分支绝不触碰子工作树磁盘文件的隔离红线）。

### Anti-Goals（若出现即视为失败）
- 主分支改写 `TODO.md` 导致自身工作树变脏进而卡死本地合入，或覆盖丢失用户手写的卡片子项/其他列。
- 正在等待合并、处于返工中或有未提交改动的开发工作树被叠加派发第二个任务，导致两个任务的改动混入同一分支。
- `BLOCKED_HUMAN` 或 `REJECTED` 任务被自动退回「待做」引发无限重派死循环。
- 扩展功能时在 TS 与 Python 之间双写两套复杂 Markdown 解析逻辑，制造新的双引擎行为漂移。

---

## 3. 工程约束（Constraints）

- **运行环境**：Windows PowerShell 5.1 / macOS / Linux；Git `>= 2.38`；Python `>= 3.10`（严格零第三方依赖，仅标准库）；OMP 内置 Bun 运行时（`bun:sqlite`）；UTF-8 无 BOM 读写与 `core.quotepath=false` 中文路径兼容。
- **Tern Luau SDK 硬预算**：Window 半区（`window.luau`）单次回调预算 50ms（状态栏格式化 4ms），持有 `WindowCx:prompt` / `cx:pick` / `cx.hosts:send`；Host 半区（`host.luau`）单次预算 2s，通过 `tern.process.run` 调用 Python CLI。
- **单写权物理约束**：所有对 `TODO.md` 的写入必须经主分支工作树路径校验（`current_branch == target_branch` 且位于 `target_branch` 对应的主工作树根目录）；开发分支提单时若 `changed_files` 含 `TODO.md` 直接拒绝。

---

## 4. 实现架构方案比选（Approaches）

| 方案 | 架构形态 | 权衡与取舍 | 结论 |
| :--- | :--- | :--- | :--- |
| **方案 A（已选定）** | **Python 单一 TODO 写内核 + TS 零子进程热轮询**：`scripts/todo_board.py`（挂入 `merge_queue_cli.py`）作为唯一 `TODO.md` 解析/增量改写与 `todo_tasks` 写事务引擎；OMP 扩展 2.5s 热轮询直读 `bun:sqlite` + `fs.statSync(TODO.md).mtimeMs`（零子进程开销），仅低频写命令/状态回写调用同一 Python 内核；既有合入队列双端同步修复 P0 漏洞并补跨语言契约测试。 | 彻底避免最易漂移的 Markdown 增量改写出现双写分叉，维护成本最低；低频写操作 ~100ms Python 子进程开销在人机交互与单次派活场景下完全可接受（且仓库本身已硬依赖 Python `>= 3.10`）。 | **采用（用户选定）** |
| **方案 B** | **TS/Python 对称双写内核**：在 `omp-extension/todo.ts` 与 `scripts/todo_board.py` 各写一套完整等价的 Markdown 解析器与 `todo_tasks` 状态机，用黄金契约测试强对齐。 | OMP 写操作零子进程延迟，但双语言维护两套无损 Markdown 增量改写与并发 mtime 防踩踏逻辑，长期极易再次漂移。 | 放弃 |
| **方案 C** | **全切 Bun/TS 废除 Python CLI**：让 `host.luau` 改为调用 `bun` 执行 TS 引擎。 | 破坏既有 `merge_queue_cli.py` CLI 契约与 Python 测试，且强假设宿主机 `PATH` 安装了独立 `bun` 可执行文件。 | 排除 |

---

## 5. 详细设计

### 5.1 P0 合入队列状态机加固（双引擎对齐与安全底线）

在接入 TODO 联动前，先同步加固 `omp-extension/store.ts` 与 `scripts/merge_queue_cli.py` 的以下 8 项不变量：

1. **封堵门禁跳步**：
   - `executeLocalMerge` / `cmd_begin_merge` 状态守卫严格收紧为 **`status === "APPROVED"`**（移除 `"REVIEWING"`），禁止跳过 `recordVerdict` / `cmd_verdict` 中的 `review_provider verify`。
   - `recordVerdict` / `cmd_verdict` 状态守卫严格收紧为 **`status === "REVIEWING"`**（禁止未经 `claim` 的 `QUEUED`/`BLOCKED_HUMAN` 单据直接提交结论）。
2. **主分支身份硬校验**：
   - `claim`、`verdict`、`rework` 及全部 `todo` 写操作在引擎层强制校验 `current_branch === meta.target_branch`，子分支调用直接报错；`/merge-run` 补充主分支校验与异常捕获，并在暂停态给出明确提示（支持显式 `--force` 或引导 `/merge-resume`）。
3. **终态保护与主树防残留**：
   - TS `humanGateOverride` 对齐 Python 终态拦截（`MERGED` 不可再 `approve`/`reject`/`requeue`），且 **TS 与 Python 双端禁止对 `MERGING` / `VERIFYING` 单据执行 `reject` 或 `requeue`**（必须先通过 `finalizeVerification(passed=false)` 触发 `git reset --keep` 回滚主树）。
   - Tern `host.luau` 的 `x` 键/驳回按钮同步隐藏或拦截 `MERGING`/`VERIFYING` 单据。
4. **解除 `human_override` 与外部审查死锁**：
   - TS `humanGateOverride` 新增 `directMerge?: boolean`（支持 `/merge-approve --direct <单号> [备注]`），置为 `APPROVED` + `human_override = 1` 并保留 `note` 至 `review_feedback`；非直通放行回到 `QUEUED` 时，`merge_claim_next` 返回文本显式透传 `human_override=true` 与人工备注。
5. **消除空 PID 僵尸锁与残留锁（我方架构裁决）**：
   - Python `cmd_claim` / `cmd_begin_merge` 保持 `--pid` 可选（**严禁**填入短生命周期 CLI 子进程的 `os.getpid()`，否则子进程退出后 2.5s 内会被 `reconcile_stale_locks` 立即误杀刚认领/正在构建的单据）。
   - `reconcile_stale_locks` 采用双轨回收：① `claimed_by_pid IS NOT NULL` 时按 `is_pid_alive(claimed_by_pid)` 秒级探活回收（OMP 长生命周期进程）；② `claimed_by_pid IS NULL` 时按 `updated_at` 超过租约 TTL（`queue_meta.stale_lock_ttl_sec`，默认 `1800` 秒 / 30 分钟）自动回收，既 100% 兼容既有短命 CLI 调用与单元测试，又根除永久 NULL-PID 僵尸锁。
   - 双端 `verdict` 落盘时统一清空 `claimed_by_pid = NULL`；Python `cmd_heartbeat --state offline` 同步将 `omp_pid` 置 `NULL`。
6. **修复孤儿分支敏感路径漏检**：
   - 双端 `computeChangedFiles` 当 `baseSha === ""` 时改用 `git diff --name-only 4b825dc642cb6eb9a060e54bf8d69288fbee4904 <headSha>`（Git 标准空树 OID），避免单参 `git diff <headSha>` 恒返回空数组绕过敏感路径硬拦截。
7. **修复 `issueReworkOrder` 熔断偏差与补齐双端缺口**：
   - `issueReworkOrder` 已有单据返工时按 `roundNum > max_rounds` 判定熔断（与 `submitMergeRequest` 一致，避免提前吞掉最后一轮），新建返工单同样执行变更与敏感路径检查。
   - Python CLI 补齐 `rework` 子命令；TS `store.ts` 补齐 `requeue`、`config` 及 `merge_submit` 重复提单提示与 `merge_finalize_verify` 的 `devOmpPid` 回显；TS 端在 `submitMergeRequest` 校验 `changed_files` 时，若包含 `TODO.md`（不区分大小写规范化路径）直接报错拒绝入队。
8. **唤醒可靠性加固（我方架构决策）**：
   - `omp-extension/index.ts` 对主分支按同一 `(request_id, status)` 或同一 `(todo_mtime_ns, eligible_signature)` 增加内存态退避冷却（例如失败未推进时 15s→30s→60s 退避，状态变化即清零），避免配额/错误导致的 2.5s 无限刷屏；子分支轮询除消费 `wake_signals` 外，若检测到自身分支存在未消费唤醒或新派发 `ASSIGNED` 任务在发送失败时回滚消费标记（改为发送成功后再标记或捕获异常保留），降低丢唤醒概率。

---

### 5.2 `TODO.md` 文件位置、Git 隔离与格式契约

#### 1. 路径与 Git 隔离
- 默认路径：主工作树根目录 `<main-worktree>/TODO.md`（路径由 `queue_meta.todo_file` 可配，默认 `"TODO.md"`，且强制解析在主工作树内防止路径穿越）。
- **自动本地忽略**：在 `init` 或首次 `todo` 写操作时，自动检查 `<git-common-dir>/info/exclude`，若尚未包含 `TODO.md`（或配置的 `todo_file`）则幂等追加一行（不修改仓库 `.gitignore`，不污染 Git 工作区）。
- **已追踪冲突硬保护**：执行任何 `todo` 写操作前检查 `git ls-files --error-unmatch <todo_file>`；若发现该文件已被 Git 追踪，立即 Fail-Closed 报错并指引用户 `git rm --cached TODO.md` 移除追踪，绝不静默弄脏主工作树。

#### 2. 看板列映射（Column Mapping）
- 解析所有二级标题 `^##\s+(.+?)\s*$` 作为看板列；三级及以下标题或文件头 frontmatter/说明文字原样保留。
- 4 个逻辑列角色及默认中英文别名匹配（不区分大小写、忽略首尾空白与括号计数后缀如 `待做 (3)`，可通过 `queue_meta.todo_columns_json` 覆盖）：
  - `todo`：`待做`、`待办`、`Todo`、`To Do`、`Ready`
  - `in_progress`：`进行中`、`处理中`、`In Progress`、`Doing`
  - `in_review`：`审校中`、`待审校`、`审核中`、`In Review`、`Review`（**可选列**：若 `TODO.md` 中不存在该列，审校中卡片保留在 `in_progress` 列仅更新状态后缀）
  - `done`：`已完成`、`完成`、`Done`、`Completed`
- **未映射列保护**：如 `## Backlog`、`## 草稿`、`## 归档` 等未命中上述 4 角色的列，原样保留且**永不被自动值守领走**。
- 若 `TODO.md` 尚不存在且执行 `/todo-add` 或 `/todo-sync --init-board`：自动创建标准三列或四列模板（默认 `## 待做`、`## 进行中`、`## 审校中`、`## 已完成`）。

#### 3. 卡片语法与无损标签绑定
- 一张卡片由顶行复选框列表项 `^(\s*)-\s+\[([ xX])\]\s+(.+)$` 及其后所有**缩进更深的续行/子列表**组成，直到遇到下一个同级列表项、标题行或连续空行外的块边界（保留卡片紧随的缩进子项作为 `body`）。
- 托管卡片在顶行末尾附加单一可读方括号元数据段（正则锚定行尾，解析与替换均只操作该段，不动标题与缩进子项）：
  - 未派发（由主分支创建）：`- [ ] 修复登录空指针 [T12]`
  - 已派发/进行中：`- [ ] 修复登录空指针 [T12 @feat/a]`
  - 提单审校中：`- [ ] 修复登录空指针 [T12 @feat/a #MR5 · 审校中]`
  - 审校/构建打回返工：`- [ ] 修复登录空指针 [T12 @feat/a #MR5 · 返工R1]`
  - 人工阻断：`- [ ] 修复登录空指针 [T12 @feat/a #MR5 ⚠ 待人工裁决]`
  - 人工驳回：`- [ ] 修复登录空指针 [T12 @feat/a #MR5 ✕ 已驳回]`
  - 本地合入完成：`- [x] 修复登录空指针 [T12 @feat/a #MR5]`
- **人工新填的无 ID 卡片**：用户在 `## 待做` 中直接写 `- [ ] 优化导出耗时`（不带 `[T...]`）即可被 `todo status` / 自动值守发现；在被主分支认领派发或显式建档时才分配递增 `T<id>` 并写入行尾标签（未认领的普通待做卡不主动改写文件，避免打扰用户输入）。

#### 4. 并发安全与原子写盘
- `scripts/todo_board.py` 读写 `TODO.md` 统一在 SQLite `BEGIN IMMEDIATE` 锁内执行，利用数据库写锁天然串行化多个 CLI/OMP 进程。
- 修改前读取原文并记录 `(mtime_ns, sha256)`，仅定位目标卡片起止行做精确行级移动/标签替换；写入先落同目录临时文件 `.TODO.md.omp.tmp.<pid>`（UTF-8 无 BOM，保留原文件换行符风格 `\r\n` 或 `\n`），校验原文件未在计算期间被人工修改后执行 `os.replace` 原子替换（若检测到并发人工修改则自动重试一次重读合并，仍冲突则返回可重试错误而不覆盖用户编辑）。

---

### 5.3 SQLite 数据模型扩展

沿用 `<git-common-dir>/omp-merge-queue/queue.sqlite`（`schema_version` 升级至 `"2"`，并支持从 `"1"` 自动无损迁移）：

1. **新增表 `todo_tasks`**：
   ```sql
   CREATE TABLE IF NOT EXISTS todo_tasks (
       id INTEGER PRIMARY KEY AUTOINCREMENT,
       title TEXT NOT NULL,
       body TEXT NOT NULL DEFAULT '',
       status TEXT NOT NULL,            -- PENDING | ASSIGNED | IN_PROGRESS | IN_REVIEW | BLOCKED | REJECTED | DONE | CANCELLED
       source_column TEXT NOT NULL DEFAULT 'todo',
       assigned_branch TEXT NOT NULL DEFAULT '',
       assigned_worktree TEXT NOT NULL DEFAULT '',
       merge_request_id INTEGER,
       card_fingerprint TEXT NOT NULL DEFAULT '',
       origin TEXT NOT NULL DEFAULT 'board', -- board | main_command
       note TEXT NOT NULL DEFAULT '',
       board_dirty INTEGER NOT NULL DEFAULT 0, -- 1 表示 SQLite 状态已变更待主分支刷盘回写 TODO.md
       created_at TEXT NOT NULL,
       updated_at TEXT NOT NULL,
       completed_at TEXT NOT NULL DEFAULT ''
   );
   CREATE INDEX IF NOT EXISTS idx_todo_status ON todo_tasks(status, created_at);
   CREATE INDEX IF NOT EXISTS idx_todo_branch ON todo_tasks(assigned_branch, status);
   CREATE INDEX IF NOT EXISTS idx_todo_dirty ON todo_tasks(board_dirty) WHERE board_dirty = 1;
   ```
2. **扩展表 `merge_requests`**：
   - 自动迁移增加 `todo_task_id INTEGER` 列（`PRAGMA table_info(merge_requests)` 检测缺失时 `ALTER TABLE merge_requests ADD COLUMN todo_task_id INTEGER`）。
   - 子分支提单（`submit`）时自动查找当前 `source_branch` 唯一活跃的 `todo_tasks`（`status IN ('ASSIGNED', 'IN_PROGRESS')`），在 SQLite 内绑定 `merge_requests.todo_task_id` 与 `todo_tasks.merge_request_id`（**严禁碰 `TODO.md`**）。
3. **新增 `queue_meta` 策略键**（同步写入 `policy.json` 镜像）：
   - `todo_auto_dispatch`：`"0"` / `"1"`（默认 `"0"`，需用户显式 `/todo-auto on` 或在 Tern 面板开启）
   - `todo_cooldown_sec`：默认 `"20"`（正整数秒，最小 0）
   - `todo_file`：默认 `"TODO.md"`
   - `todo_columns_json`：自定义列名映射 JSON（默认 `{}` 使用内置中英文别名集）
   - `stale_lock_ttl_sec`：默认 `"1800"`（NULL-PID CLI 锁租约超时秒数，我方架构裁决）
4. **新增 `wake_signals.kind`**：
   - `task_assigned`：`target_role = 'dev'`，`target_branch = <branch>`，`request_id = NULL`（或在 `message` 中携带 `[T<id>]` 与完整任务标题/子项描述及作业规范）。

---

### 5.4 工作树准入判定与统筹调度

#### 1. 开发工作树可分配准入条件（严格 5 条，缺一不可）
在 `todo status` / `todo assign` / 自动值守前实时结合 `git worktree list --porcelain` 与 SQLite 计算每个工作树的 `dispatchable` 布尔值及不可分配原因 `ineligible_reason`：
1. **非主分支**：`role == "dev"` 且 `branch != target_branch`（排除 detached HEAD）。
2. **OMP 在线且空闲**：`peers.omp_pid` 进程存活且 `agent_state == "idle"`。
3. **工作树完全干净**：实时执行 `git status --porcelain`（**包含未跟踪文件**，不加 `--untracked-files=no`）输出为空，避免覆盖开发者未暂存的新建文件。
4. **无待合入/返工中单据**：`merge_requests` 中该分支不存在 `status IN ('QUEUED', 'REVIEWING', 'CHANGES_REQUESTED', 'BLOCKED_HUMAN', 'APPROVED', 'MERGING', 'VERIFYING')` 的记录。
5. **无在途看板任务**：`todo_tasks` 中该分支不存在 `status IN ('ASSIGNED', 'IN_PROGRESS', 'IN_REVIEW', 'BLOCKED')` 的记录。

> **架构裁决（离线/忙碌处理）**：不自动创建新 worktree；当没有满足全部 5 条的开发工作树时，`todo_assign_existing` 直接拒绝并返回每个现有工作树的具体不可用原因（如 `等待合并 #MR4` / `工作区有未提交修改` / `OMP 忙碌中` / `OMP 离线`），自动值守则静默跳过，待已有分支完成合入释放后再派发。

#### 2. 派活唤醒契约（发往开发分支）
主分支调用 `todo assign` 后，事务内完成：更新 `todo_tasks` 为 `IN_PROGRESS` → 改写 `TODO.md` 移入 `进行中` 并写 `[T<id> @<branch>]` → 写入 `queue_events` → 写入 `wake_signals(kind='task_assigned')` → 返回目标 `devOmpPid` 供主分支双通道即时唤醒。

唤醒 Prompt 固定包含 4 项约束：
1. 任务编号 `[T<id>]`、标题及完整缩进描述正文；
2. **同步最新基线**：开工前先在当前开发分支同步最新 `<target_branch>`（如 `git merge <target_branch>` 或 `git rebase <target_branch>`）；
3. **严禁修改 `TODO.md`**：看板状态由主分支全权维护，严禁读写或提交 `TODO.md`；
4. **交付出口**：完成实现与本地自测后提交 Commit，调用 `merge_submit`（或 `/merge-ready`）提单入队。

---

### 5.5 主分支空闲值守优先级与热轮询设计（零子进程冷启动）

在 `omp-extension/store.ts` 的 `pollWakeAndPendingWork(cwd)`（每 2.5 秒触发）中按严格优先级执行：

1. **前置检查与无条件看板补刷（我方架构裁决）**：
   - 若 `queue.sqlite` 不存在直接返回；执行 `reconcileStaleLocks`。
   - **主分支无条件 `board_dirty` 补刷**：当 `role === "main"` 时，无论 `meta.paused` 或 `meta.todo_auto_dispatch` 是否开启，先做一次零磁盘 I/O 的索引查询 `SELECT 1 FROM todo_tasks WHERE board_dirty = 1 LIMIT 1`；若命中（例如此前从开发分支执行了 `/merge-reject` 或上次刷盘遇并发冲突），直接在后台调用 `merge_queue_cli.py todo sync` 将待刷盘变更落盘至 `TODO.md` 并清零 `board_dirty`（失败则静默退避重试，不影响轮询主流程）。
   - 若 `meta.paused === true` 直接返回（队列暂停时，合入审校与 TODO 自动领任务**同步暂停**）。
2. **第一优先级（合入审校队列）**：若存在未消费 `main` `wake_signals` 或 `APPROVED`/`QUEUED` 状态的 `merge_requests`（且无正在 `REVIEWING`/`MERGING`/`VERIFYING` 的在途单据），立即唤醒主分支处理合入审校——**永远抢占 TODO 派活**。
3. **第二优先级（TODO 空闲值守，仅当 `role === "main"` 且队列完全空闲）**：
   - 检查 `meta.todo_auto_dispatch === true`。
   - 检查 `<main-worktree>/<todo_file>` 是否存在，调用 `fs.statSync` 校验静止冷却期：`Date.now() - stat.mtimeMs >= cooldownSec * 1000`；未满冷却期直接跳过（防草稿抢跑）。
   - **纯内存快速预筛（零 Python 子进程）**：
     - 轻扫 `TODO.md` 文本判断 `todo` 列是否存在至少 1 条未勾选 `- [ ]` 卡片（排除已绑定且非 `PENDING` 的卡片）；
     - 轻查 `peers` + `merge_requests` + `todo_tasks` 判断是否存在至少 1 个在线 `idle` 且无活跃 MR/任务的 `dev` 分支；
     - 仅当两条件同时满足、且 `(mtimeMs, eligiblePeerSig)` 相对上次唤醒已变化或超过退避间隔时，才唤醒主分支 OMP。
   - **唤醒主分支执行统筹分配**：向主分支 Agent 注入结构化指令，要求其调用 `todo_list_board` 核实实时干净工作树池与待做卡片，结合分支职责与任务内容调用 `todo_assign_existing` 分配任务（最多不超过当前可用空闲干净工作树数量）。

---

### 5.6 全生命周期自动回写、双阶段同步与失败语义

**双阶段状态同步与非致命刷盘契约（我方架构裁决）**：
1. **阶段一（SQLite 事务内实时原子更新，全引擎通用）**：无论 MR 状态变更来自 TS `store.ts` 还是 Python `merge_queue_cli.py`（包括在开发分支终端执行 `/merge-approve` / `/merge-reject` / `/merge-requeue`），均在**同一个 SQLite 写事务内**同步更新关联的 `todo_tasks.status` 并将 `board_dirty = 1`。这保证了工作树准入条件 #5（无在途看板任务）在毫秒级内保持强一致，即使 `todo_auto_dispatch = off` 也不会出现已驳回/已合入分支被残留任务状态锁死。
2. **阶段二（`TODO.md` 磁盘刷盘，严格主分支单写权）**：
   - 若当前操作发生在主分支工作树（含 Tern 面板自动路由到主工作树的 CLI 写操作），事务提交后立即内联触发 `todo sync` 刷盘并清零 `board_dirty`；
   - 若操作发生在开发分支，绝不触碰 `TODO.md`，由主分支 2.5s 热轮询监测到 `board_dirty = 1` 后在主工作树自动补刷（见 §5.5）；
   - **跨进程刷盘失败语义（非致命告警）**：一旦 MR 事务（尤其是已完成本地 `git merge` 的 `MERGED` 状态）已落盘成功，后续 `TODO.md` 刷盘若因并发人工编辑冲突或文件被 Git 追踪而失败，**绝不使已提交的 MR 操作报错回滚**——保持 `board_dirty = 1`，MR 工具/命令照常返回成功并附带明确告警（提示可稍后自动补刷或手工执行 `/todo-sync`）。

| 触发事件（均在主分支） | `todo_tasks.status` | `TODO.md` 动作 |
| :--- | :--- | :--- |
| 场景 2 主分支新建但不派发 | `PENDING` | 追加 `- [ ] <title> [T<id>]` 到 `待做` 列 |
| 派发给 `feat/a` | `IN_PROGRESS` | 移入 `进行中` 列，标签更新为 `[T<id> @feat/a]` |
| 主分支 `claim` 认领关联单据 `#MRk` | `IN_REVIEW` | 若存在 `审校中` 列则移入，否则留 `进行中`；标签 `[T<id> @feat/a #MRk · 审校中]` |
| 审校打回 / 主动返工 / 构建失败回滚 | `IN_PROGRESS` | 退回 `进行中` 列；标签 `[T<id> @feat/a #MRk · 返工R<n>]` |
| 单据进入 `BLOCKED_HUMAN` | `BLOCKED` | 留在当前列不退回待做；标签 `[T<id> @feat/a #MRk ⚠ 待人工裁决]` |
| 单据被人工 `REJECTED` | `REJECTED`（终态） | 留在当前列不退回待做；标签 `[T<id> @feat/a #MRk ✕ 已驳回]`，释放工作树锁定 |
| 单据验证通过本地 `MERGED` | `DONE`（终态） | 勾选 `- [x]` 并移入 `已完成` 列，标签 `[T<id> @feat/a #MRk]`，释放工作树锁定 |
| 人工在 `TODO.md` 将托管卡勾 `[x]` 或拖入 `已完成` | `DONE`（解除托管） | 保持用户结果，不再覆盖，释放工作树任务绑定 |
| 人工在 `TODO.md` 删除托管卡 | `CANCELLED`（解除托管） | **绝不自动重建已删卡片**，仅在 SQLite 解除绑定 |
| 人工解绑（`/todo-unbind` 或 Tern 按钮） | `CANCELLED`（或重置 `PENDING`） | 移除 `@branch` 绑定并按参数回退 `待做` 或保持原位去托管，释放工作树锁定 |

---

### 5.7 三层对外接口契约

#### A. Python CLI（`scripts/merge_queue_cli.py` + `scripts/todo_board.py`）
新增顶层子命令：
- `rework --cwd <dir> --branch <branch> --feedback <text>`：拉齐 TS `issueReworkOrder`。
- `todo status --cwd <dir>`：返回 `todo_meta`、解析后的 `board_columns`、`untracked_pending_cards`（尚未入库的手填待做卡）、`tasks`（含关联 `merge_request` 摘要）、`eligible_worktrees` 与全部工作树不可用原因。
- `todo sync --cwd <dir> [--init-board]`：执行主分支双向校准（识别人工拖卡/删卡 + 将已变更的关联 MR 状态回写 `TODO.md`）。
- `todo add --cwd <dir> --title <text> [--body <text>] [--branch <branch>] [--assign]`：主分支新建卡片，指定 `--assign --branch` 时一步完成建卡 + 派发 + 唤醒。
- `todo assign --cwd <dir> (--id <tid> | --card-line <line_no>) --branch <branch> [--note <text>]`：支持按已有 `T<id>` 或手填待做卡片行号/指纹认领并派发给指定合格工作树，返回 `task` 与 `dev_omp_pid`。
- `todo unbind --cwd <dir> --id <tid> [--requeue-board] [--note <text>]`：解除托管或退回待做列。
- `todo auto --cwd <dir> (--on | --off) [--cooldown <sec>]`：切换自动值守开关与冷却期。
- 原有 `status` 子命令响应扩展：`todo` 摘要块（`exists`, `tracked_warning`, `auto_dispatch`, `cooldown_sec`, `counts`, `tasks`, `pending_cards`, `eligible_worktrees`）以及每条 `request` 附带 `todo_task_id`。

#### B. OMP 扩展层（`omp-extension/index.ts` + `omp-extension/store.ts`）
- **新增斜杠命令**（所有写命令强制校验主分支，开发分支直接提示错误拒绝）：
  - `/todo-status`（任意分支只读）：展示待做卡片、在途任务、关联单号及各开发工作树是否空闲干净可派发。
  - `/todo-add <任务标题>`（仅主分支）：向 `TODO.md`「待做」列追加卡片（支持 `| 描述` 分隔正文）。
  - `/todo-dispatch [T单号] [分支名]`（仅主分支）：有参时直接定向派发；无参时注入主分支统筹提示，让 Agent 调用 `todo_list_board` 查看所有待做卡与合格空闲工作树并自主合理分派。
  - `/todo-auto [on|off] [冷却秒数]`（仅主分支）：启停空闲值守自动领任务及调整冷却期。
  - `/todo-sync`（仅主分支）：立即校准 `TODO.md` 与 SQLite 状态。
  - 顺带补齐 P0 缺失命令：`/merge-requeue <单号> [备注]`、`/merge-config <key=value ...>`、`/merge-approve [--direct] <单号> [备注]`。
- **新增 LLM Agent 工具**（全部加 `try/catch` 返回结构化错误与引导；写工具严格校验主分支）：
  - `todo_list_board`（只读）：返回看板全部待做卡、在途任务与合格空闲干净工作树池（含不可用原因）。
  - `todo_create_and_assign`（仅主分支，支持单条或批量 `items[]`）：直接支撑**场景 2**——用户在主分支自然语言布置多个任务时，Agent 可一次建卡写入 `TODO.md` 并统筹派发到多个合格开发分支，自动返回每个目标的 `devOmpPid` 供双通道唤醒。
  - `todo_assign_existing`（仅主分支）：将 `TODO.md` 中已有待做卡片（按 `task_id` 或 `card_line`）分配给指定合格空闲分支并移入「进行中」。
  - `todo_sync_board`（仅主分支）：触发同步校准。
  - `todo_unbind`（仅主分支）：解绑/退回/取消托管任务。

#### C. Tern Luau 插件层（`host.luau` / `window.luau` / `omp-merge.css` / `locales/*.toml`）
1. **左栏扩展为 4 标签页**：`1` 待处理单据 / `2` 全部单据 / `3` 看板任务（`todo`）/ `4` 工作树（`peers`）；单据行与详情页透出关联 `[T<id>]` 徽章，任务行与详情页透出关联 `#MR<id>` 与绑定分支。
2. **跨窗格主工作树自动路由（单写权人类 UI 兼容）**：
   - Tern 面板是全仓共享浮层，用户常在开发分支窗格按 `Ctrl+Alt+Shift+M` 打开。`host.luau` 执行任何写看板/`rework` 操作时，自动从快照工作树列表中解析 `role == "main"` 的主工作树路径作为 `--cwd` 传给 Python CLI（若当前仓库未检出主工作树则给出明确错误提示）；Python CLI 依然对 `--cwd` 硬校验必须位于 `target_branch` 主工作树，从而继续物理封锁开发分支 OMP Agent（OMP Agent 固定传入自身 `ctx.cwd`）。
3. **通用弹窗输入桥接（`tern-omp-merge:prompt_op`）**：
   - 在 `window.luau` 的 `tern.route.link` 中新增 `prompt_op` 路由，利用 `WindowCx:prompt`（单行输入）与 `WindowCx:pick`（选择器）收集用户输入后通过 `cx.hosts:send(nil, payload)` 回传 `host.luau` 调 `run_cli` 并刷新视图。
   - 基于此统一桥接解锁以下 Tern UI 交互：
     - **新建看板任务**（工具栏按钮 / 任务页按 `n` → `cx:prompt` 输入标题 → 调 `todo add`）；
     - **派发任务到空闲分支**（任务页选中待做卡按 `g` / 按钮 → `cx:pick` 仅列出 `dispatchable == true` 的干净空闲工作树 → 调 `todo assign`）；
     - **解绑任务**（任务页选中在途卡按 `x` / 按钮 → `cx:pick` 选择「退回待做」或「取消托管」 → 调 `todo unbind`）；
     - **放行单据（`a` 键 / 详情页按钮）**：弹 `cx:pick` 二选一——「放行并重新审校 (`QUEUED`)」或「人工已审直通合入 (`APPROVED` / `--direct-merge`)」，一次解决外部审查阻断死锁；底部状态栏悬停小卡片保留单点普通放行（`QUEUED`）防误触；
     - **切换自动值守**（工具栏按钮 / 快捷键 `t` → 调 `todo auto --on/--off`）；
     - **顺带补齐高频缺口**：在工作树页支持主动派发返工单（`rework`）、单据驳回弹窗填原因（`reject --note`）、配置 `verify_cmd`（`config`）。
4. **顺带修复前期审计出的 UI 缺陷**：
   - **`d` 键差异路由与向后兼容契约**：`build_diff_href` 补齐 `base` & `head` 查询参数；若配置了外部 `tern_diff_block` 且对应插件已加载，**保持仅传递 `{ worktree_path }` 向后兼容不破坏外部插件 ABI**；走 Tern 内置差异视图路径时，利用 `base` & `head` 升级为精确提交范围展示（如 `cx.git:open` + `cx.git:annotate` 范围批注，无 `base` 或工作树页按 `d` 时平滑回退）；
   - Host 更新快照后推送同步 `window.luau` 的 `cached_chip`，消除状态栏脱节；
   - `command_finished` 触发 `refresh_dir` 增加合并防抖（`in_flight` + 节流），消除子进程风暴；
   - 清理 13 处硬编码中文，补齐 `locales/zh.toml` 与 `locales/en.toml` 全部新增 key 及 `tern.on("locale")` 刷新。

---

## 6. 留给实施者的边界与自主决策项（Left to the Builder）

以下细节无需再次回问用户，由实施计划与编码阶段按既有工程惯例自决：
- `scripts/todo_board.py` 内部模块拆分方式（独立模块被 `merge_queue_cli.py` 导入，确保 `python -B -E` 直接运行 `scripts/merge_queue_cli.py` 时 `sys.path` 正确定位同目录模块）。
- `omp-extension/store.ts` 调用 Python CLI 的可执行文件探测顺序（优先 `OMP_MERGE_PYTHON` 环境变量 → `python` → `python3`，Windows 下兼容 `.exe` 与 UTF-8 环境变量 `PYTHONUTF8=1`）。
- Tern 面板新标签页 CSS 视觉微调、快捷键键帽排布与精确截断长度（遵循既有 `omp-merge.css` Geist Glass 令牌与 `tern.d.luau` 卡片行数限制）。
- 测试用例组织方式：除覆盖 `todo_board.py` 单元测试（中英文列映射、保留缩进子项、人工改卡/删卡、并发 mtime 保护、5 条件工作树准入、单写权拦截）外，**必须补充 TS `store.ts` 与 Python `merge_queue_cli.py` 交替读写同一 `queue.sqlite` + `TODO.md` 的跨语言端到端契约测试**，以及 P0 漏洞回归测试。
