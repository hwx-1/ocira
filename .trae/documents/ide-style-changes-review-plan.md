# IDE 式代码变更审阅实施方案

## 目标与范围

把图一 Git 页、图二任务「代码更改」面板统一升级为 DeepSeek Harness Forge / TRAE 式体验：

- 顶部显示分支、变更文件数、总增删行、刷新与视图控制；
- 左侧可搜索、可折叠的目录树，文件带 `M/A/D/R/U` 状态色与 `+N -N`；
- 右侧按文件展示 Monaco 左右对比 / 行内 Diff，支持文件标签、上下文件跳转；
- 点击行或拖选行添加批注，按 `文件:行号 + 原文 + 意见` 回灌当前 Agent；
- 已查看文件标记在本次变更快照内保留，目录显示完成度；
- 本地仓库支持暂存 / 取消暂存、单文件与全部丢弃、提交、推送、AI 起草、PR；
- 隔离 worktree 继续支持相对任务基线的完整 Diff、应用回主工作区、丢弃与回灌；
- 任务执行中禁用会改写工作树或回灌的操作，避免与 Agent 并发写冲突。

不做 PR 行级评论发布、分支图、提交历史图、stash/tag/merge 等超出本次确认范围的能力；现有 PR 状态读取和失败检查/评审意见回灌保留。

## 仓库调研结论

### 已有可复用能力

- [GitPanel.tsx](file:///Users/hhhwenxin/XORE/my-agent-platform/apps/desktop/src/components/git/GitPanel.tsx)：仓库/工作树选择、状态、AI 提交信息、提交、推送、PR 草稿/创建、PR 检查与意见回灌。
- [ChangesPanel.tsx](file:///Users/hhhwenxin/XORE/my-agent-platform/apps/desktop/src/components/ChangesPanel.tsx)：任务 worktree 信息、应用/丢弃、审批卡片、`DiffAnnotator`。
- [DiffAnnotator.tsx](file:///Users/hhhwenxin/XORE/my-agent-platform/apps/desktop/src/components/DiffAnnotator.tsx) 与 [unified-diff.ts](file:///Users/hhhwenxin/XORE/my-agent-platform/apps/desktop/src/lib/unified-diff.ts)：多文件 patch 行解析、批注与结构化反馈。
- [ProposalReview.tsx](file:///Users/hhhwenxin/XORE/my-agent-platform/apps/desktop/src/components/editor/ProposalReview.tsx)：已有 Monaco DiffEditor 用法、主题和左右/行内切换。
- [integration.ts](file:///Users/hhhwenxin/XORE/my-agent-platform/packages/agent-daemon/src/git/integration.ts)：`git.status` / `git.diff` / commit / push / PR；全部使用参数数组，禁止 force push。
- [git-worktree.ts](file:///Users/hhhwenxin/XORE/my-agent-platform/packages/agent-daemon/src/sandbox/git-worktree.ts)：`worktree.diff` 已能合并已提交、未提交与未跟踪文件，但返回整段 patch 且最多 200k 字符。

### 当前缺口

1. `git.status` 只有两位状态和路径，没有暂存区/工作区分离、重命名原路径、冲突标记和逐文件增删统计。
2. `git.diff` 只有 12k 字符整段文本，未跟踪文件只列文件名；无法可靠支持逐文件大 Diff。
3. 任务 worktree 与本地 Git 使用两套数据源，UI 无法共用文件树。
4. 现有 Diff 是简单红绿文本，不是 Monaco；批注仅支持单行点击，没有拖选、跨文件草稿和已查看进度。
5. 没有 stage/unstage/discard RPC，也没有保存查看状态或自动刷新。
6. 任务右侧栏宽约 380px，不适合「树 + Diff」；需要提供宽屏审阅模式，并保留审批信息。

### DeepSeek Harness 参考要点

官方 `packages/experimental/client-ui-forge` 的实现采用：文件树与 Diff 分离、搜索过滤、目录折叠、文件查看标记、统一/分栏切换、hunk 懒渲染、行选择评论、审阅队列和本地 Git 写操作后的状态重载。本次借鉴这些交互，但直接复用项目现有 React + Monaco + JSON-RPC 架构，不引入 DSH 插件运行时或新的 Diff 依赖。

## 数据契约与后端步骤

### 1. 扩展 Git 类型（`packages/protocol-sdk/src/git.ts`、`rpc.ts`）

新增/扩展：

- `GitFileChange`：`status`、`indexStatus`、`worktreeStatus`、`path`、`oldPath?`、`staged`、`conflict`、`additions`、`deletions`、`binary`、`truncated?`。
- `GitStatusResult`：保留原字段，增加 `stagedFiles`、`unstagedFiles`、`untrackedFiles` 分组所需信息，以及 `ahead`、`behind`、`headSha?`、`truncated?`。
- `GitDiffScope = "working" | "staged" | "base"`；`base` 仅用于 worktree/基线对比。
- `GitChangesResult`：`repoRoot`、`branch`、`baseRef?`、`scope`、`files`、`totalAdditions`、`totalDeletions`、`diffTruncated`、`generatedAt`。
- `GitFileDiffResult`：`path`、`oldPath?`、`status`、`oldText`、`newText`、`patch`、`language?`、`binary`、`truncated`、`additions`、`deletions`。
- `GitStageParams` / `GitDiscardParams` 的结果类型；RPC 枚举增加 `git.fileDiff`、`git.stage`、`git.unstage`、`git.discard`。

保留 `git.diff` 给模型起草使用，避免放大提交信息/PR 的上下文。

### 2. 实现可靠的状态与逐文件 Diff

修改 `packages/agent-daemon/src/git/integration.ts`：

- 用 `git status --porcelain=v1 -z` 解析，避免路径前导空格、中文/特殊字符和重命名路径错位；正确处理 `XY` 两列。
- 用 `git diff --numstat`、`git diff --cached --numstat`、`git diff <base> --numstat` 合并每个文件的增删行；未跟踪文件按文本行数统计，二进制标记 `-`。
- `git.fileDiff` 按 `cwd + path + scope + base?` 只读取一个文件：
  - working：分别处理已暂存与未暂存，默认展示 `HEAD → 工作区` 的累计结果；
  - staged：展示 `HEAD → index`；
  - base：展示 `baseRef → 工作树`，覆盖任务分支已提交与未提交改动；
  - 未跟踪文件读取磁盘文本，旧侧为空；删除文件新侧为空；重命名保留 `oldPath`。
- 旧/新文本通过 `git show <rev>:<path>` 或工作区文件读取，设置单文件大小上限（建议 1 MiB）与 patch 上限（建议 2 MiB），超限返回 `truncated`/明确提示，不拖垮 UI。
- 路径参数统一校验为仓库内相对路径，禁止 `..`、绝对路径和绕过仓库根；Git 调用继续使用参数数组。
- `git.stage` / `git.unstage` 支持 `paths` 或 `all`；`git.discard` 支持单文件/多文件/全部，并区分：
  - 已跟踪文件：工作区恢复使用 `git restore --worktree`，取消暂存使用 `git restore --staged`；
  - 未跟踪文件：仅在用户明确确认后删除，使用 `git clean -f -- <path>`，禁止 `git clean -fdx` 和递归删除未知目录；
  - 冲突文件不提供一键丢弃/合并猜测，只提示用户手工解决。
- 写操作完成后广播 `git.changed`（补充 `kind: "stage" | "unstage" | "discard"`），并返回最新状态；所有操作仍需用户显式触发，不自动 stash、不 force push。

### 3. worktree 适配同一契约

修改 `sandbox/git-worktree.ts` 与 `worktree.diff` RPC：

- 保留 `worktree.diff` 的汇总字段以兼容现有任务事件和列表；
- 新增 `worktree.fileDiff`（或让通用 `git.fileDiff` 接受 `base` + 已注册 taskId），优先采用 `worktree.fileDiff`，避免调用方传入任意 base；
- 将 `worktree.diff` 的文件列表扩展为与 `GitFileChange` 兼容的逐文件统计，`diff` 字段可继续保留给旧客户端，但标记弃用；
- 任务运行中允许只读刷新，禁止 discard/apply；回灌仍走现有 `task.followUp`。

### 4. 远端与兼容

- `system/remote.ts` 只读白名单加入 `git.fileDiff`、`worktree.fileDiff`；stage/unstage/discard 不加入只读远控，沿用本地桌面显式操作边界。
- 检查 Web 端对 `git.diff` / `worktree.diff` 的使用，保持旧字段不删除；新字段均为可选或新增方法，避免破坏移动端协议。

## 桌面端实现步骤

### 5. 抽出共享变更数据层

新增 `apps/desktop/src/lib/changes-types.ts`（仅 UI 视图模型）与 `useRepoChanges.ts`：

- 统一 `local`（项目仓库）和 `worktree`（任务基线）两种数据源；
- 管理 `status/loading/error/selectedPath/query/scope`；
- 打开面板、手动刷新、窗口重新获得焦点、`git.changed` / `fs.changed` / 任务状态变化时刷新；
- 自动刷新最小间隔 2–3 秒，仅在变更视图可见时启用，请求竞态用序号丢弃旧结果；
- 选中文件被删除或过滤后自动选择下一个可见文件；
- 仓库/任务切换时清空旧选中与临时批注，避免把 A 仓反馈发到 B 任务。

### 6. 构建共享文件导航与状态工具

新增：

- `components/changes/change-file-tree.ts`：把文件路径折叠为目录树、搜索过滤、目录排序、状态聚合、扁平化键盘导航。
- `components/changes/ChangesFileTree.tsx`：搜索框、「已更改 N 个文件」、全部折叠/展开、复选框或查看标记、目录行、文件状态字母与颜色、`+N -N`；复用现有 lucide 图标和 Codex 主题变量。
- `components/changes/ChangesToolbar.tsx`：仓库/分支或任务分支选择、变更范围（工作区/已暂存/任务基线）、总统计、刷新、左右/行内切换、树显隐、展开所有 hunk、在编辑器打开、更多 Git 操作。
- `components/changes/ChangesSummary.tsx`：分支、ahead/behind、远端链接、查看进度与任务运行提示。

### 7. Monaco 逐文件 Diff 与行级批注

新增 `components/changes/FileDiffViewer.tsx`（或目录下拆分）：

- 根据选中文件调用 `git.fileDiff` / `worktree.fileDiff`，缓存最近文件结果，切换时保留旧内容并显示轻量加载态；
- 使用 Monaco `createDiffEditor`，按路径选择语言，支持 `renderSideBySide`、`diffWordWrap`、`ignoreTrimWhitespace: false`、主题跟随；
- 大文件/二进制/截断状态明确展示；删除文件、新文件、重命名显示对应头部；
- 默认只加载选中文件，避免一次渲染整个仓库 patch；
- 增加「上/下一个文件」、文件 tab/路径、`+N -N`、复制路径、在普通编辑器打开；
- 行号/选区评论：优先使用 Monaco 原生 `onDidContentMouseDown`/装饰与 view zone 实现；若选区 API 成本过高，保留现有文本行模式作为「批注模式」，但必须支持跨 hunk、点击行和拖选起始/结束行，不阻塞主 Diff 交付；
- 批注草稿按 `file + side + startLine + endLine` 保存在当前视图 state，切换文件不丢失；提交后汇总为现有 `buildReviewFeedback` 的结构化格式；
- 「回灌给 Agent」调用现有 `task.followUp`；Git 页有工作树任务时回灌到对应任务，否则使用当前选中任务并明确显示目标；没有可回灌任务时禁用并提示先打开任务。

### 8. 本地 Git 写操作与提交区

新增/重构 `components/changes/GitActions.tsx`（提交与 PR 区可复用折叠面板）：

- 文件行 hover 显示暂存/取消暂存/丢弃；组标题提供全部暂存/取消暂存；
- 丢弃使用项目现有确认弹层/内联二次确认，明确「未跟踪文件删除后不可恢复」，不使用裸 `window.confirm` 作为主要交互（若现有统一确认组件可复用则直接复用）；
- 提交信息、AI 生成、提交全部/已暂存、推送、PR 草稿与创建从 `GitPanel.tsx` 迁移为可折叠底部区域或右侧 `...` 面板，避免挤占 Diff；
- 保留 PR 检查、评审意见和一键回灌；
- 操作中显示 busy 与结果提示；commit 成功但 push 失败时保留已提交事实并分别提示。

### 9. 两个入口统一，并提供宽屏审阅

- 重构 `components/git/GitPanel.tsx`：使用共享 `ChangesWorkspace`，保留仓库下拉与完整 Git/PR 操作；布局为「头部 + 可调整宽度文件树 + Diff 主区 + 可折叠提交/PR 抽屉」。
- 重构 `components/ChangesPanel.tsx`：
  - 窄侧栏保留任务摘要、worktree 应用/丢弃、审批卡片入口和「打开完整审阅」；
  - 点击后在工作区主区域打开宽屏 `ChangesWorkspace`（复用 `shell` 的 diff pane 或新增 `changes` view），不再把整段多文件 patch 塞在 380px 侧栏；
  - 宽屏模式保留审批列表/数量和回灌目标，关闭后回到任务对话。
- 扩展 `components/shell/DiffPane.tsx` 为同一共享组件的 worktree 实例，保留现有分屏能力；`Workspace.tsx` 负责把当前任务、仓库根、回灌回调和审批数量传入。
- `RightRail.tsx` 的「代码更改」保持切换侧栏/宽屏状态；`TaskThread.tsx` 的入口行为一致；窄窗口下文件树可隐藏，Diff 保持可用。
- 不改变左侧任务列表和中央对话结构，不引入新路由。

## 测试与验证

### 10. 自动化

- `unified-diff.test.ts` 增补：多文件、重命名、含空格/中文路径、CRLF、`\ No newline`、删除/新增文件、旧/新行号与跨文件反馈。
- 新增文件树/统计纯函数测试：目录折叠、过滤、排序、查看进度、状态字母与增删合计。
- Daemon 新增临时 Git 仓库测试：
  - staged + unstaged + untracked + rename + delete 的状态解析；
  - 单文件 working/staged/base diff；
  - stage/unstage/discard 仅影响指定路径；
  - 路径穿越与不存在文件被拒绝；
  - 二进制和大文件截断标记。
- 运行：protocol SDK 构建/类型检查、daemon typecheck 与测试、desktop typecheck 与测试、`pnpm --filter @myagent/desktop build`。

### 11. 手工/端到端验收

使用当前 `my-agent-platform` 仓库和隔离临时仓库验证，不拿用户未提交改动做 discard 测试：

1. Git 页与任务「代码更改」均出现一致的文件树、统计和 Monaco Diff。
2. 搜索、目录折叠、文件切换、上下文件、左右/行内、主题切换正常。
3. 行批注跨文件保留，回灌文本包含正确文件与行号；运行中禁用回灌。
4. stage/unstage/discard 在临时仓库符合预期；真实仓库只做只读验证，提交/推送需用户另行明确授权。
5. worktree 任务能看到相对 baseRef 的已提交和未提交改动，应用/丢弃流程不受影响。
6. PR 草稿、创建入口和原有失败检查/评论回灌不回归。
7. 窗口缩放至约 1024px 与宽屏均无横向页面溢出，Monaco 自适应尺寸。
8. 验证后关闭启动的 daemon/dev server 端口，不执行 Git commit、push 或清理用户文件。

## 风险与处理

- **Git 状态/Diff 路径解析复杂**：使用 `-z` 和专门解析测试，禁止用 trim 后的 porcelain 文本切路径。
- **大仓库性能**：按文件读取与缓存、限制大小、可见时才轮询；不自动加载所有文件全文。
- **批注定位漂移**：以当前 diff 的 side + 行号 + 原文保存；文件刷新后原文不匹配时标记失效，不把意见挂到错误行。
- **worktree 与本地模型混用**：视图显式区分 `working/staged/base`，所有请求携带 cwd/taskId 与 scope，切换时竞态隔离。
- **丢弃/未跟踪删除不可恢复**：二次确认、限定路径、禁止递归清理整个仓库；冲突和运行中任务禁止破坏性操作。
- **旧客户端兼容**：保留现有 RPC 与字段，新方法只增不改；协议枚举和移动端类型同步检查。
- **Monaco 选区批注交互复杂**：先保证单行/拖选文本模式可用，再以 Monaco 装饰增强；不因为编辑器内部 API 阻塞主流程。

## 建议实施顺序

1. 协议类型 + Git 解析/逐文件 RPC + 临时仓库测试；
2. 共享数据模型、文件树与统计纯函数；
3. Monaco Diff、搜索、查看标记与批注回灌；
4. stage/unstage/discard 与提交/PR 操作整合；
5. Git 页、任务侧栏、分屏/宽屏入口统一；
6. 自动化测试、桌面构建、真实仓库只读验收与临时仓库写操作验收。
