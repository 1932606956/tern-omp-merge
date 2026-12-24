# tern-omp-merge

面向多 `git worktree` 并行 Agent 开发工作流的 **OMP 串行代码审校与门禁合入队列 + Tern 终端原生可视化插件**。

在单主树（挂载 IDE / 全量构建环境）+ 多并行开发工作树（多个 AI Coding Agent 并行编码）的本地研发架构下，`tern-omp-merge` 通过共享 `.git/omp-merge-queue/queue.sqlite`（SQLite WAL 模式）将原本离散的跨终端口头/IRC 交接升级为**确定性的串行审校、自动返工单闭环、门禁构建校验与异常无损回滚**，同时严格保留人工推送远端（`git push`）与敏感硬件/安全路径的最终把关权。

## 核心特性

* **零常驻守护进程（Zero-Daemon SQLite WAL）**：所有状态与唤醒信号均持久化在仓库共享 `<git-common-dir>/omp-merge-queue/` 下（`queue.sqlite` + `policy.json`），不污染 Git 版本历史，无需启动额外后台服务。

* **双运行时无缝协同**：

  * **OMP 扩展 (`omp-extension/`)**：运行在 `omp` 内置 Bun 运行时（`bun:sqlite`），提供进程心跳、空闲 2.5 秒自动唤醒、9 个 `/merge-*` 斜杠命令及 7 个 Agent 协作工具。

  * **Tern 原生插件 (`host.luau` + `window.luau`)**：基于 Tern Luau SDK 构建全中文状态栏组件与双栏合入队列面板，调用零第三方依赖的 Python 3 标准库脚本 `scripts/merge_queue_cli.py`（内置 Windows `cp936` 管道 UTF-8 输出与 `core.quotepath=false` 兼容）。

* **无损内存冲突预检**：在主分支认领单据前使用 `git merge-tree --write-tree --name-only` 执行只读三方合并预检，不触碰主工作树文件、不触发 IDE 工程重载。

* **结构化返工单与轮次熔断**：

  * 审校打回或门禁构建失败自动生成 `CHANGES_REQUESTED` 返工单并定向唤醒对应分支 OMP；

  * 支持主分支通过 `/merge-rework` 或 `merge_issue_rework` 随时主动向任意子分支派发结构化返工单；

  * 内置 `wake_signals` 与原生 IRC（`write agent://<pid>`）双通道幂等消重，连续打回超过上限（默认 `3` 轮）自动熔断为 `BLOCKED_HUMAN` 转交人工裁决。

* **敏感路径硬拦截与失败安全回滚**：

  * 默认拦截 `*security*`、`*secrets*`、`*auth*`、`*safety*`、`*interlock*` 等高风险路径变更，强制挂起由人工确认放行；

  * 本地试合入前记录 `pre_merge_main_sha`，门禁构建失败时自动执行 `git reset --keep` 干净回滚主树；通过后止步于本地 `MERGED` 状态，绝不自动执行 `git push`。

* **可选：外部差异审查扩展（`~/.omp/omp-merge.json`）**：

  * **常规环境（未配置）**：零外部进程开销，`claim` 直接生成标准 `git diff <base>...<head>`，`verdict=approved` 无需额外校验，Tern 面板按 `d` 直接打开内置 Git 差异视图。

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

  * **Tern 视图路由**：`tern_diff_block` 为空或对应插件未加载时自动回退 Tern 内置 `cx.git:open`。

## 目录结构

```
tern-omp-merge/
├── plugin.toml                 # Tern 插件清单
├── host.luau                   # Tern Host 侧状态管理、CLI 桥接与双栏队列块渲染
├── window.luau                 # Tern Window 侧状态栏组件、快捷键与跨插件路由
├── omp-merge.css               # 队列面板样式表
├── locales/
│   ├── zh.toml                 # 简体中文界面文案
│   └── en.toml                 # 英文界面文案
├── scripts/
│   └── merge_queue_cli.py      # Python 3 标准库 SQLite WAL 队列引擎（供 Tern Host 调用）
├── omp-extension/
│   ├── package.json            # OMP 扩展包描述
│   ├── store.ts                # bun:sqlite 状态机、Git 预检、返工单与唤醒去重引擎
│   └── index.ts                # OMP 生命周期钩子、/merge-* 命令与 LLM 工具注册
└── tests/
    ├── test_merge_queue_cli.py # 多 Worktree 端到端审校/打回/合入/回滚单元测试
    ├── test_review_provider.py # 外部差异审查扩展契约测试（Python）
    └── review-provider.test.ts # 外部差异审查扩展契约测试（Bun）

```

## 安装与接入

### 环境要求

* Git `>= 2.38`（支持 `git merge-tree --write-tree`）

* Python `>= 3.10`（仅使用标准库 `sqlite3`、`json`、`subprocess`，无需 `pip install`）

* Tern 终端与 OMP（`@oh-my-pi/pi-coding-agent`）

### 1. 链接 Tern 终端插件

在 PowerShell 或终端中执行：

```
tern plugin link "<path-to-tern-omp-merge>"
tern plugin types "<path-to-tern-omp-merge>"
tern plugin list

```

链接成功后，Tern 底部状态栏与左侧文件/Git 栏顶部会自动出现 **OMP 合入队列** 入口，也可随时按 `Ctrl+Alt+Shift+M` 唤起队列面板。

### 2. 全局挂载 OMP 扩展（跨 Worktree 自动生效）

由于单个开发分支位于独立的 `git worktree` 目录，推荐在用户全局扩展目录创建单行转发入口（本扩展采用懒激活机制，未初始化合入队列的普通仓库零数据库创建、零轮询开销）：

**Windows PowerShell：**

```
mkdir -Force "$env:USERPROFILE\.omp\agent\extensions" | Out-Null
Set-Content -Encoding UTF8 "$env:USERPROFILE\.omp\agent\extensions\omp-merge.ts" 'export { default } from "<path-to-tern-omp-merge>/omp-extension/index.ts";'

```

**macOS / Linux：**

```
mkdir -p ~/.omp/agent/extensions
echo 'export { default } from "<path-to-tern-omp-merge>/omp-extension/index.ts";' > ~/.omp/agent/extensions/omp-merge.ts

```

已打开的 `omp` 实例可通过 `omp --continue` 重进一次以加载扩展。

## 标准多分支协作流程

假设当前仓库包含主集成分支 `main` 以及两个并行开发工作树 `feat/agent-a`、`feat/agent-b`：

1. **初始化仓库队列**

   * 在 Tern 中按 `Ctrl+Alt+Shift+M` 打开面板点击初始化按钮，或在 `main` 工作树的 OMP 中执行：

     ```
     /merge-init cmake --build build --config Release
     
     ```

2. **并行工作树开发与提单**

   * 子分支完成编码自测并执行 `git commit` 后，在子分支 OMP 中输入 `/merge-ready 完成模块改造与自测`，或直接让 Agent 调用 `merge_submit`。

   * 队列锁定当前精确 `HEAD SHA` 并执行三方冲突与敏感路径预检，入队状态设为 `QUEUED`（若命中保护路径则直接挂起为 `BLOCKED_HUMAN`）。

3. **主分支串行认领与代码审校**

   * `main` 工作树的 OMP 处于空闲态时，2.5 秒内自动消费唤醒信号并调用 `merge_claim_next` 认领队首单据（状态进入 `REVIEWING`）。

   * 主分支审校 Diff 后调用 `merge_review_verdict`：

     * 存在缺陷：`changes_requested` -> 生成结构化返工单自动唤醒原开发分支修复重提（轮次递增 `R1/3 -> R2/3`）；

     * 涉及高风险改动：`blocked_human` -> 挂起等待人工在 Tern 面板按 `a` 放行或 `x` 驳回；

     * 审校通过：`approved` -> 进入本地试合入。

4. **门禁构建验证与自动回滚**

   * 主分支调用 `merge_execute_local` 合入精确 SHA 并运行配置的 `verify_cmd` 构建命令，随后调用 `merge_finalize_verify`：

     * 构建失败（非 0 退出或存在编译错误）：自动 `git reset --keep <pre_merge_main_sha>` 无损回滚主树，并将编译报错作为返工单打回开发分支；

     * 构建通过：单据归档为 `MERGED`，等待开发者人工核验后执行 `git push`。

5. **主分支主动下发返工单（无需前置排队单）**

   * 主分支在集成联调时若发现某个并行工作树需要返工，可直接执行：

     ```
     /merge-rework feat/agent-a 修复边界空指针并补充单元测试
     
     ```

   * 或直接用自然语言让主分支 OMP 调用 `merge_issue_rework`，返工单会同步呈现在 Tern 队列面板并自动唤醒目标分支 OMP。

## 命令、工具与快捷键速查

### OMP 斜杠命令

| 命令 | 适用分支 | 说明 | 
| ----- | ----- | ----- | 
| `/merge-init [验证命令]` | `main` | 初始化当前仓库合入队列并可选配置门禁构建命令 | 
| `/merge-status` | 任意工作树 | 查看队列单据列表、门禁策略与各工作树 OMP 在线 PID | 
| `/merge-ready [摘要]` | 开发工作树 | 校验工作区干净、锁定 `HEAD SHA` 并提单入队 | 
| `/merge-run` | `main` | 立即触发主分支认领并处理下一条待办单据 | 
| `/merge-rework <分支> <要求>` | `main` | 主动向指定开发分支派发 `CHANGES_REQUESTED` 返工单并唤醒对端 | 
| `/merge-approve <单号> [备注]` | 任意工作树 | 人工放行 `BLOCKED_HUMAN` 单据并授权当前 SHA 入队 | 
| `/merge-reject <单号> [原因]` | 任意工作树 | 人工驳回指定单据并通知对应开发分支 | 
| `/merge-pause [原因]` | 任意工作树 | 暂停主分支自动认领与合入流转 | 
| `/merge-resume` | 任意工作树 | 恢复队列自动流转并触发空闲检查 | 

### OMP Agent 工具（供 LLM 自动调用）

| 工具名 | 职责 | 
| ----- | ----- | 
| `merge_queue_status` | 读取队列状态快照、门禁配置与在线节点 | 
| `merge_submit` | 开发分支提交代码后锁定 `HEAD SHA` 入队并唤醒空闲主分支 | 
| `merge_claim_next` | 主分支原子认领下一条单据并返回代码审查 Diff 命令 | 
| `merge_review_verdict` | 提交审校结论（`approved` / `changes_requested` / `blocked_human`） | 
| `merge_execute_local` | 在干净主工作树执行本地合入并记录回滚基线 | 
| `merge_finalize_verify` | 归档门禁构建结果，失败时自动无损回滚主树并打回开发分支 | 
| `merge_issue_rework` | 主分支主动向指定并行分支下发结构化返工单 | 

### Tern 队列面板快捷键

| 快捷键 | 功能 | 
| ----- | ----- | 
| `Ctrl+Alt+Shift+M` | 全局打开 / 聚焦 OMP 合入队列面板 | 
| `j` / `k` 或 `↓` / `↑` | 上下切换合入单据或工作树条目 | 
| `1` / `2` / `3` | 切换「待处理 / 全部单据 / 工作树」视图标签页 | 
| `Enter` | 一键聚焦跳转至该单据所属工作树的 Tern 终端窗格 | 
| `d` | 打开目标工作树的差异审查视图（支持通过 `tern_diff_block` 路由至自定义插件） | 
| `a` / `x` | 人工放行（Approve）/ 驳回（Reject）当前选中单据 | 
| `u` | 将已驳回或中断的单据重新入队 | 
| `p` | 暂停 / 恢复队列自动流转 | 
| `r` / `F5` | 立即刷新队列与工作树心跳快照 | 
| `q` / `Esc` | 关闭合入队列浮层 | 

## 运行测试

```
python -B -E -m unittest discover -s tests -v
bun test --timeout 60000 tests/review-provider.test.ts

```

测试套件会在临时目录自动初始化主树与两个并行 `git worktree`，覆盖完整生命周期：初始化门禁、正常提单、审校打回返工、重提放行、门禁失败自动 `git reset --keep` 回滚、敏感路径硬拦截与三方冲突检测。

## 许可证

MIT License
