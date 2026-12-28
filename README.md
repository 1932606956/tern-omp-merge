# tern-omp-merge

面向多 `git worktree` 并行 Agent 开发工作流的 **OMP 串行代码审校与门禁合入队列 + 主分支 `TODO.md` 看板联动 + Tern 终端原生可视化插件**。

在单主树（挂载 IDE / 全量构建环境）+ 多并行开发工作树（多个 AI Coding Agent 并行编码）的本地研发架构下，`tern-omp-merge` 通过共享 `.git/omp-merge-queue/queue.sqlite`（SQLite WAL 模式，Schema v2）将上游任务看板与下游多分支合入打通为确定性闭环：**主分支单写权 `TODO.md` 看板派活 → 开发分支编码自测提单 → 主分支串行审校/返工 → 本地试合入与 `git reset --keep` 无损回滚 → 看板全生命周期自动回写**，同时严格保留人工推送远端（`git push`）与敏感路径的最终把关权。

## 核心特性

* **零常驻守护进程（Zero-Daemon SQLite WAL, Schema v2）**：所有合入单据、看板任务（`todo_tasks`）与唤醒信号均持久化在仓库共享 `<git-common-dir>/omp-merge-queue/` 下（`queue.sqlite` + `policy.json`），不污染 Git 版本历史，无需启动额外后台服务，支持 Schema v1 → v2 无损幂等迁移。

* **双运行时无缝协同 + 单一 TODO 写内核**：

  * **Python 单一写内核 (`scripts/merge_queue_cli.py` + `scripts/todo_board.py`)**：零第三方依赖（仅 Python 3.10+ 标准库），唯一负责 `TODO.md` 无损增量解析、原子写盘与 `todo_tasks` 写事务，内置 Windows `cp936` 管道 UTF-8 输出与 `core.quotepath=false` 兼容。

  * **OMP 扩展 (`omp-extension/`)**：运行在 `omp` 内置 Bun 运行时（`bun:sqlite`），提供进程心跳、2.5 秒零子进程热轮询与优先级值守（合入审校永远抢占 TODO 自动领任务）、16 个斜杠命令（11 个 `/merge-*` + 5 个 `/todo-*`）及 12 个 Agent 协作工具。

  * **Tern 原生插件 (`host.luau` + `window.luau`)**：基于 Tern Luau SDK 构建全双语（中/英）状态栏组件、4 标签页队列面板（`omp-merge.queue`：待处理 / 全部单据 / 看板任务 / 工作树）与原生精确范围差异审查块（`omp-merge.diff`），支持 `prompt_op` 弹窗建卡/派发/解绑/直通放行/驳回备注/主动返工/门禁配置，并自动将人类 UI 写操作路由至主工作树。

* **无损内存冲突预检与状态机安全门禁**：

  * 主分支认领单据前使用 `git merge-tree --write-tree --name-only` 执行只读三方合并预检，不触碰主工作树文件、不触发 IDE 工程重载；孤儿分支自动使用 Git 空树 OID 校验变更文件，杜绝敏感路径漏检。

  * 严格强制 `QUEUED -> claim -> REVIEWING -> verdict -> APPROVED -> MERGING -> VERIFYING -> MERGED` 状态链（禁止跳步审校与终态篡改、禁止驳回或重排 `MERGING`/`VERIFYING` 单据），并采用「PID 探活 + NULL-PID 租约 TTL」双轨僵尸锁回收。

* **结构化返工单与轮次熔断**：

  * 审校打回或门禁构建失败自动生成 `CHANGES_REQUESTED` 返工单并定向唤醒对应分支 OMP（发送失败自动回滚消费标记防止丢唤醒）；

  * 支持主分支通过 `/merge-rework`、`merge_issue_rework` 或 Tern 工作树页随时主动向任意子分支派发结构化返工单；

  * 连续打回超过上限（默认 `3` 轮）自动熔断为 `BLOCKED_HUMAN` 转交人工裁决。

* **敏感路径硬拦截与失败安全回滚**：

  * 默认拦截 `*security*`、`*secrets*`、`*auth*`、`*safety*`、`*interlock*` 等高风险路径变更，强制挂起由人工确认放行（支持普通放行重审或 `--direct` 直通 `APPROVED`）；

  * 本地试合入前记录 `pre_merge_main_sha`，归档通过时要求当前 HEAD 仍为该笔合入提交；门禁构建失败时仅在能安全回退时执行 `git reset --keep`；通过后止步于本地 `MERGED` 状态，绝不自动执行 `git push`。

* **原生精确范围差异审查块 (`omp-merge.diff`) + 可选外部差异审查扩展 (`~/.omp/omp-merge.json`)**：

  * **常规环境（未配置外部扩展）**：`claim` 直接生成标准 `git diff <base>...<head>`，`verdict=approved` 无需额外校验。在单据页或关联 MR 的任务页按 `d` 打开 **`omp-merge.diff`**，按单据锁定的 `base...head` 显示变更文件与补丁，提交列表取 `base..head`。即使单据已不在当前列表内，任务仍可查看原范围；源工作树已删除时从主工作树读取提交。范围视图不可用时会报错，不会把工作区改动当成提交差异。

  * **按需挂载**：可在 `~/.omp/omp-merge.json`（或环境变量 `OMP_MERGE_CONFIG`；设为 `off`/`none`/`0` 可临时禁用）中声明：

    ```json
    {
      "schema": 1,
      "review_provider": ["python", "-B", "-E", "/path/to/custom_review_provider.py"],
      "tern_diff_block": "custom-diff.review"
    }
    ```

  * **JSON CLI 契约（Fail-Closed）**：仅在 `claim` 和 `verdict=approved` 两个低频节点调用外部扩展（状态轮询零调用）：
    * `plan --cwd <dir> --base <sha> --head <sha>`：输出 `{"ok": true, "mode": "plain"|"custom"|"blocked", "cmd": "...", "argv": [[...]], "commits": [...], "provider": {...}|null, "reason": "...", "message": "..."}`。
    * `verify --cwd <dir> --base <sha> --head <sha>`：通过时退出码 `0` 并输出 `{"ok": true}`；阻断或失败时退出码非 `0` 并输出 `{"ok": false, "error": "..."}`。
    * 配置文件非法/缺失、扩展启动失败、返回非零或输出非有效 JSON 时，一律 Fail-Closed 阻断为 `mode: "blocked"` 并拒绝自动 `approved`，应改用 `blocked_human` 交人工处理。

  * **Tern 视图路由优先级**：
    1. 若配置了外部 `tern_diff_block` 且插件已加载，保持严格单参 `{ worktree_path }` 向后兼容；
    2. 否则若存在精确 `head_sha`（单据页或关联了 MR 的看板任务页），打开原生 `omp-merge.diff` 精确范围差异块；
    3. 否则（工作树页或未关联 MR 的任务卡），打开 Tern 内置 `cx.git:open` 工作树视图。

## 主分支 `TODO.md` 看板联动（Single Writer）

### 1. 本地隔离与单写权硬边界

* **零 Git 污染**：`TODO.md` 位于主工作树根目录，初始化或写看板时自动幂等写入 `<git-common-dir>/info/exclude`（不修改仓库 `.gitignore`）。若检测到 `TODO.md` 已被 Git 追踪，立即 Fail-Closed 报错并提示 `git rm --cached TODO.md`，绝不弄脏主树。
* **严格单写权**：所有 `/todo-add`、`/todo-dispatch`、`/todo-auto`、`/todo-sync` 命令与 `todo_create_and_assign`、`todo_assign_existing`、`todo_sync_board`、`todo_unbind` 工具**仅允许在主集成分支执行**，开发工作树分支调用直接拒绝；开发分支提交若修改了 `TODO.md`（不区分大小写）会在 `submit` 阶段被硬拦截。
* **两阶段同步与非致命刷盘**：MR 状态变更在同一个 SQLite 写事务内实时更新 `todo_tasks.status` 并置 `board_dirty = 1`；主分支写操作提交后立即非致命刷盘 `TODO.md`（若遇并发人工编辑冲突等失败仅返回告警，绝不回滚已合入 MR），并由主分支 2.5 秒热轮询无条件补刷（即使队列暂停或未开自动值守）。

### 2. 看板列映射与无损卡片格式

* 解析所有二级标题 `## <列名>`（自动忽略大小写与括号计数后缀如 `## 待做 (3)`，支持通过 `todo_columns_json` 自定义）：
  * `todo`：`待做`、`待办`、`Todo`、`To Do`、`Ready`
  * `in_progress`：`进行中`、`处理中`、`In Progress`、`Doing`
  * `in_review`（可选列）：`审校中`、`待审校`、`审核中`、`In Review`、`Review`（三列看板无此列时，审校中卡片保留在「进行中」并更新后缀）
  * `done`：`已完成`、`完成`、`Done`、`Completed`
* 未映射的自定义列（如 `## Backlog`、`## 草稿`）、卡片下的缩进子项与文件原换行符风格（`CRLF` / `LF`）均原样保留。
* 托管卡片行尾状态标签流转示例：
  * 未派发：`- [ ] 修复登录空指针 [T12]`
  * 开发进行中：`- [ ] 修复登录空指针 [T12 @feat/a]`
  * 主分支审校中：`- [ ] 修复登录空指针 [T12 @feat/a #MR5 · 审校中]`
  * 审校/构建打回：`- [ ] 修复登录空指针 [T12 @feat/a #MR5 · 返工R1]`
  * 待人工裁决：`- [ ] 修复登录空指针 [T12 @feat/a #MR5 ⚠ 待人工裁决]`（停留原列，不退回待做）
  * 已驳回：`- [ ] 修复登录空指针 [T12 @feat/a #MR5 ✕ 已驳回]`（停留原列，释放分支锁定）
  * 本地合入完成：`- [x] 修复登录空指针 [T12 @feat/a #MR5]`（移入已完成列，释放分支锁定）
* 人类在 `TODO.md` 手动勾选 `[x]` / 拖入已完成列，或直接删除卡片时，下次同步自动解除托管（已删卡片绝不重建）。

### 3. 开发工作树 5 条派发准入条件与 20 秒草稿冷却期

仅当开发工作树**同时满足以下 5 条**时才标记为 `dispatchable = true`：
1. 非主集成分支且非 detached HEAD；
2. OMP 进程在线且处于 `idle` 状态；
3. 工作树完全干净（实时 `git status --porcelain` 为空，**包含未跟踪新建文件**）；
4. 该分支无未完结合入单据（`QUEUED` / `REVIEWING` / `CHANGES_REQUESTED` / `BLOCKED_HUMAN` / `APPROVED` / `MERGING` / `VERIFYING`）；
5. 该分支无在途看板任务（`ASSIGNED` / `IN_PROGRESS` / `IN_REVIEW` / `BLOCKED`）。

* **优先级值守与冷却期**：主分支开启 `/todo-auto on [冷却秒数]`（默认关闭，默认冷却 `20` 秒防刚敲半行草稿被抢跑）后，2.5 秒热轮询仅在**队列未暂停、无待审/待合入单据、且 `TODO.md` 静止超过冷却期**时，纯内存预筛待做卡片与空闲分支并唤醒主分支统筹分配（附带退避去重避免刷屏）。

## 目录结构

```
tern-omp-merge/
├── plugin.toml                           # Tern 插件清单（声明 queue 与 diff 两个块）
├── host.luau                             # Tern Host 侧状态管理、主树路由、CLI 桥接、4 标签队列面板与原生范围 Diff 块
├── window.luau                           # Tern Window 侧状态栏组件、Ctrl+Alt+Shift+Q 快捷键、prompt_op 弹窗桥接与 Diff 路由
├── omp-merge.css                         # 队列与看板面板样式表
├── locales/
│   ├── zh.toml                           # 简体中文界面文案
│   └── en.toml                           # 英文界面文案
├── scripts/
│   ├── merge_queue_cli.py                # Python 3 标准库 SQLite WAL 队列引擎（Schema v2）
│   └── todo_board.py                     # Python 3 单一 TODO.md 看板解析/无损写回与工作树准入引擎
├── omp-extension/
│   ├── package.json                      # OMP 扩展包描述
│   ├── store.ts                          # bun:sqlite 状态机、P0 加固、Python 看板桥接与优先级值守引擎
│   └── index.ts                          # OMP 生命周期钩子、16 个斜杠命令与 12 个 LLM 工具注册
└── tests/
    ├── test_merge_queue_cli.py           # Python 队列端到端与 P0 回归测试
    ├── test_todo_board.py                # Python TODO.md 看板引擎、并发冲突与准入测试
    ├── test_review_provider.py           # 外部差异审查扩展契约测试（Python）
    ├── test_luau_i18n_parity.py          # Luau 插件静态契约与中英文 i18n 对齐测试
    ├── review-provider.test.ts           # 外部差异审查扩展契约测试（Bun）
    ├── store-core.test.ts                # TS 核心引擎 Schema v2 与 P0 回归测试（Bun）
    ├── cross-engine-todo.test.ts         # TS + Python 跨引擎 TODO.md 全生命周期与值守测试（Bun）
    └── omp-extension-commands.test.ts    # OMP 16 命令 / 12 工具与唤醒回滚契约测试（Bun）
```

## 安装与接入

### 环境要求

* Git `>= 2.38`（支持 `git merge-tree --write-tree`）
* Python `>= 3.10`（仅使用标准库 `sqlite3`、`json`、`subprocess`，无需 `pip install`）
* Tern 终端与 OMP（`@oh-my-pi/pi-coding-agent`）

### 1. 链接 Tern 终端插件

在 PowerShell 或终端中执行：

```powershell
tern plugin link "<path-to-tern-omp-merge>"
tern plugin types "<path-to-tern-omp-merge>"
tern plugin list
```

链接成功后，Tern 底部状态栏与左侧文件/Git 栏顶部会自动出现 **OMP 合入队列** 入口，也可随时按 `Ctrl+Alt+Shift+Q` 唤起队列面板。

### 2. 全局挂载 OMP 扩展（跨 Worktree 自动生效）

由于单个开发分支位于独立的 `git worktree` 目录，推荐在用户全局扩展目录创建单行转发入口（本扩展采用懒激活机制，未初始化合入队列的普通仓库零数据库创建、零轮询开销）：

**Windows PowerShell：**

```powershell
mkdir -Force "$env:USERPROFILE\.omp\agent\extensions" | Out-Null
Set-Content -Encoding UTF8 "$env:USERPROFILE\.omp\agent\extensions\omp-merge.ts" 'export { default } from "<path-to-tern-omp-merge>/omp-extension/index.ts";'
```

**macOS / Linux：**

```bash
mkdir -p ~/.omp/agent/extensions
echo 'export { default } from "<path-to-tern-omp-merge>/omp-extension/index.ts";' > ~/.omp/agent/extensions/omp-merge.ts
```

已打开的 `omp` 实例可通过 `omp --continue` 重进一次以加载扩展。

## 标准多分支协作流程

假设当前仓库包含主集成分支 `main` 以及两个并行开发工作树 `feat/agent-a`、`feat/agent-b`：

1. **初始化仓库队列**
   * 在 Tern 中按 `Ctrl+Alt+Shift+Q` 打开面板点击初始化按钮，或在 `main` 工作树的 OMP 中执行：

     ```
     /merge-init cmake --build build --config Release
     ```

2. **上游任务入口（看板驱动或主分支直接布置）**
   * **看板驱动**：首次在主分支执行 `/todo-sync`（或点击面板「同步看板」）若尚无 `TODO.md` 会自动创建标准四列模板；在 `## 待做` 列写下 `- [ ] 任务描述`（或在 Tern 面板按 `n` 建卡），执行 `/todo-dispatch` 或开启 `/todo-auto on 20` 让主分支在空闲时自动统筹分配给干净空闲的开发分支。
   * **主分支自然语言布置**：直接在主分支 OMP 中交代多个任务，Agent 自动调用 `todo_create_and_assign` 批量写入 `TODO.md` 并派发唤醒对应开发分支（唤醒指令固定要求先同步最新 `main`、严禁修改 `TODO.md`、完成后调用 `merge_submit`）。

3. **并行工作树开发与提单**
   * 子分支完成编码自测并执行 `git commit` 后，输入 `/merge-ready 完成模块改造与自测` 或由 Agent 调用 `merge_submit`。传递自测说明请用 `--test-notes`；JSON 仅接受 `summary` 和可选的 `test_notes`，未知字段会在入队前报错。
   * 队列锁定当前精确 `HEAD SHA`，自动在 SQLite 中绑定该分支活跃的 `todo_task_id`（不触碰 `TODO.md`），并执行三方冲突与敏感路径预检。

4. **主分支串行认领、审校与门禁合入**
   * `main` 工作树的 OMP 空闲时，2.5 秒内自动认领队首单据（合入审校永远优先于领新任务），调用 `merge_claim_next` → 审查 Diff → `merge_review_verdict` → `merge_execute_local` → 运行 `verify_cmd` → `merge_finalize_verify`。
   * 审校/返工/阻断/合入全流程由主分支自动同步回写 `TODO.md`；验证失败自动 `git reset --keep` 回滚主树并唤醒原分支修复；验证通过止步于本地 `MERGED`，等待人工核验后 `git push`。

## 命令、工具与快捷键速查

### OMP 斜杠命令（共 16 个）

| 命令 | 适用分支 | 说明 |
| :--- | :--- | :--- |
| `/merge-init [验证命令]` | `main` | 初始化合入队列、写入 `.git/info/exclude` 并可选配置门禁构建命令 |
| `/merge-status` | 任意工作树 | 查看队列单据（含 `[T<id>]` 关联与暂停原因）、看板值守状态与在线工作树 |
| `/merge-ready [摘要]` | 开发工作树 | 校验工作区干净且未改动 `TODO.md`，锁定 `HEAD SHA` 并提单入队 |
| `/merge-run [--force]` | `main` | 立即触发主分支认领并审校/合入下一条单据（暂停态须显式 `--force`） |
| `/merge-rework <分支> <要求>` | `main` | 主动向指定开发分支派发 `CHANGES_REQUESTED` 返工单并唤醒对端 |
| `/merge-approve [--direct] <单号> [备注]` | 任意工作树 | 人工放行阻断单据（默认重入 `QUEUED`；`--direct` 跳过审校直达 `APPROVED`） |
| `/merge-reject <单号> [原因]` | 任意工作树 | 人工驳回单据并释放对应看板任务锁定（禁止驳回 `MERGING`/`VERIFYING` 单据） |
| `/merge-requeue <单号> [备注]` | 任意工作树 | 将已驳回或中断的单据重新置为 `QUEUED` 待审 |
| `/merge-config <key=value ...>` | 任意工作树 | 热更新门禁命令、轮次上限、合入策略、冷却期等配置并同步 `policy.json` |
| `/merge-pause [原因]` | 任意工作树 | 暂停自动审校、合入与看板自动领任务流转 |
| `/merge-resume` | 任意工作树 | 恢复队列自动流转并立即触发空闲检查 |
| `/todo-status` | 任意工作树（只读） | 查看 `TODO.md` 待做卡、托管任务、关联单号及各开发工作树 5 条件准入状态 |
| `/todo-add <任务标题> [\| 说明]` | `main` | 向主分支 `TODO.md`「待做」列新增任务卡片并入库 |
| `/todo-dispatch [T单号 分支名]` | `main` | 定向派发任务至合格空闲分支；不带参数时唤醒主分支 Agent 统筹分配所有待做卡 |
| `/todo-auto [on\|off] [冷却秒数]` | `main` | 开关主分支空闲值守自动领任务及配置防草稿冷却期（默认 20 秒） |
| `/todo-sync [--init-board\|--no-init]` | `main` | 双向校准 `TODO.md` 与 SQLite；默认在文件缺失时创建四列模板，`--no-init` 禁止创建 |

### OMP Agent 工具（共 12 个，供 LLM 自动调用）

| 工具名 | 权限 | 职责 |
| :--- | :--- | :--- |
| `merge_queue_status` | 全分支只读 | 读取队列状态快照、门禁配置与在线工作树节点 |
| `merge_submit` | 开发分支 | 提交代码后锁定 `HEAD SHA` 入队（自动绑定活跃 `todo_task_id`、识别重复提单） |
| `merge_claim_next` | 主分支 | 原子认领下一条单据，返回 Diff 命令、`human_override`、`source_worktree` 与 `[T<id>]` |
| `merge_review_verdict` | 主分支 | 提交审校结论（`approved` / `changes_requested` / `blocked_human`）并回写看板 |
| `merge_execute_local` | 主分支 | 对 `APPROVED` 单据在干净主工作树执行本地合入并记录回滚基线 |
| `merge_finalize_verify` | 主分支 | 归档门禁构建结果（输出 `devOmpPid` 与非致命 `todoSyncWarning`），失败自动回滚主树 |
| `merge_issue_rework` | 主分支 | 主动向指定并行开发分支下发结构化返工单 |
| `todo_list_board` | 全分支只读 | 读取 `TODO.md` 待做卡片、托管任务及各开发工作树实时准入池与不可用原因 |
| `todo_create_and_assign` | 仅主分支 | 单条或批量（`items[]`）写入 `TODO.md` 并可选一步统筹派发至多个合格开发分支 |
| `todo_assign_existing` | 仅主分支 | 将 `TODO.md` 已有待做卡片（已编号卡用 `task_id`；手填卡传 `card_line`，并将 `todo_list_board` 返回的 `fingerprint` 传入 `card_fingerprint`，位置或内容变化后请刷新）分配给合格空闲开发分支 |
| `todo_sync_board` | 仅主分支 | 触发主分支 `TODO.md` 与 SQLite 双向校准同步 |
| `todo_unbind` | 仅主分支 | 解绑看板任务（可选退回「待做」列或取消托管），释放开发工作树锁定 |

工具执行失败时，OMP 会收到 `isError=true` 及错误详情。批量建卡逐项执行；若部分失败，已成功的卡片仍然有效，请仅处理失败项，不要重发整批。

### Tern 队列面板快捷键

队列面板随窗格宽度自动切换：宽窗格左右分栏，窄窗格上方显示列表、下方显示详情。拖动分隔线可调整比例，窄窗格的调整不影响宽窗格。列表优先保留单号、分支名或任务标题，选中行即可在详情查看其余信息。

| 快捷键 | 功能 |
| :--- | :--- |
| `Ctrl+Alt+Shift+Q` | 打开或聚焦 OMP 合入队列面板，已聚焦时再次按下关闭 |
| `j` / `k` 或 `↓` / `↑` | 上下切换合入单据、看板任务或工作树条目 |
| `1` / `2` / `3` / `4` | 切换「待处理 / 全部单据 / 看板任务 / 工作树」4 个视图标签页 |
| `Enter` | 一键聚焦跳转至选中单据/任务/工作树对应的 Tern 终端窗格 |
| `d` | 打开差异审查视图（优先外接 `tern_diff_block`；单据与关联 MR 任务打开原生 `omp-merge.diff` 精确 `base...head` 范围块；工作树页打开内置 `cx.git:open`） |
| `n` | 弹窗新建看板任务（写入主工作树 `TODO.md` 待做列） |
| `g` | 在看板任务页弹窗选择满足准入条件的干净空闲分支并派发选中任务 |
| `t` | 一键开启 / 关闭主分支空闲自动值守派活 |
| `a` | 单据页弹窗选择「普通放行重审 (`QUEUED`)」或「人工已审直通合入 (`APPROVED`)」 |
| `x` | 单据页弹窗填原因驳回（拦截 `MERGING`/`VERIFYING`）；看板任务页弹窗选择解绑方式 |
| `u` | 将已驳回或中断的单据重新入队 |
| `p` | 暂停 / 恢复队列与看板自动流转 |
| `r` / `F5` | 立即刷新队列、看板与工作树心跳快照 |
| `q` / `Esc` | 关闭合入队列浮层 |

### 原生范围差异块 (`omp-merge.diff`) 快捷键

| 快捷键 | 功能 |
| :--- | :--- |
| `j` / `k` 或 `↓` / `↑` | 切换变更文件并按需拉取该文件补丁 |
| `m` | 切换差异渲染模式（自动 `auto` / 统一 `unified` / 分栏 `split`） |
| `g` | 打开对应工作树的 Tern 内置 Git 视图 |
| `r` / `F5` | 清空补丁缓存并刷新当前提交范围差异 |
| `q` / `Esc` | 关闭范围差异浮层 |

## 运行测试

```powershell
# Python 单元测试（队列引擎 P0 回归 + TODO.md 看板引擎 + 外部审查扩展 + Luau i18n 静态契约）
python -B -E -m unittest discover -s tests -v

# Bun / TypeScript 测试（外部审查扩展 + TS 核心引擎 + 跨引擎 TODO 闭环 + OMP 16命令/12工具契约）
bun test --timeout 60000 tests/review-provider.test.ts tests/store-core.test.ts tests/cross-engine-todo.test.ts tests/omp-extension-commands.test.ts

# 验证 OMP 扩展模块可直接导入
bun -e "import ext from './omp-extension/index.ts'; console.log('loaded:', typeof ext);"
```

## 许可证

MIT License
