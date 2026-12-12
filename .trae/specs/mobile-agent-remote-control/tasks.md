# 移动端完整 Agent 远程操控 - 实施计划

## Task 1: 扩展协议契约、数据库迁移与远程权限边界
- **Status**: `completed`
- **Priority**: high
- **Depends On**: None
- **Description**:
  - 在 `protocol-sdk` 与移动端 `types.ts` 同步任务标题、计划审批、队列管理、事件分页、附件和远程电脑动作所需的可选类型与方法名。
  - 数据库以可重复迁移方式增加 `tasks.title`、`tasks.require_plan_approval`；保留原始 `prompt` 作为续跑上下文。
  - 扩展远控能力位与白名单：新增任务配置/归档、队列编辑、工作树应用/丢弃、附件上传和明确的电脑动作；继续执行 dispatch/approval/terminal/allowedProjects 限制，电脑动作同时受桌面 `computerUse` 开关、应用白名单和强制审批约束。
  - 所有新参数保持可选，旧客户端请求路径不变。
- **Acceptance Criteria Addressed**: AC-1, AC-10
- **Test Requirements**:
  - `rule` TR-1.1: 旧数据库连续执行两次初始化不报错，新增列存在且旧任务默认 `title=null`、`require_plan_approval=0`；证据为隔离 HOME 初始化与 PRAGMA 输出。
  - `rule` TR-1.2: 远程白名单单测或隔离 RPC 实测覆盖关闭 dispatch/approvals/terminal、非允许项目、未知方法和伪造电脑方法，全部按预期拒绝；证据为请求与错误清单。
  - `rule` TR-1.3: `pnpm --filter @myagent/protocol-sdk build`、全仓 typecheck 与移动端 `npm run typecheck` 通过；证据为命令输出。
- **Notes**: 不把 `settings.update`、任意 shell、fs 写入或未声明电脑动作加入远程白名单。
- **Completion Evidence**:
  - protocol-sdk 构建通过；移动端 `tsc --noEmit` 通过；桌面端 typecheck/build 通过。
  - 新增 `task-control.test.ts`、`remote-scope.test.ts`，验证迁移、队列、分页、项目范围与开关。
  - 真实隔离 RPC 冒烟 7 组通过：标题/计划开关、队列 CRUD、事件分页、归档恢复、附件拒绝、电脑开关拒绝。
  - 全量 daemon `typecheck` 仍被并行开发的 `src/plugin-kernel/*` 阻塞；排除这些无关模块后，本次相关文件 0 诊断。

## Task 2: 任务事件分页与移动端会话归并器
- **Status**: `completed`
- **Priority**: high
- **Depends On**: Task 1
- **Description**:
  - `task.events` 增加 `tail`、`beforeSeq`、`hasMore/nextBeforeSeq`；不带新参数时保持原升序行为。
  - 抽取可测试的移动端任务事件 reducer，统一处理原始需求、追问、计划、节点输出、审批、命令、工作树、终态和 seq 去重。
  - 任务详情改为会话流：最近事件首屏、加载更早、节点输出增量追加/折叠、当前节点自动展开；实时事件与补拉共用 reducer。
  - 调整远控刷新策略，高频 `dag.node_update/pty.stdout` 不触发任务列表全量刷新，仅任务行变化时同步。
- **Acceptance Criteria Addressed**: AC-2, AC-11, AC-12
- **Test Requirements**:
  - `rule` TR-2.1: 事件分页在 `tail` 与 `beforeSeq` 下无重叠、无遗漏，`hasMore` 正确；证据为跨 3 页的隔离 RPC 测试。
  - `rule` TR-2.2: reducer 对重复 seq、迟到的旧 seq、跨轮同节点 ID、连续输出 chunk、审批解决和终态的测试全部通过；证据为 `npm test`。
  - `rubric` TR-2.3: 长任务信息层级；scale 1-5；1 = 原始流水账，3 = 可阅读但长输出淹没重点，5 = 用户/计划/当前步骤/结果层次清楚且长输出默认折叠；阈值 >= 4；证据为组件渲染或真机走查与截图。
- **Notes**: 单节点渲染文本设上限，加载更早时保持当前阅读位置，不强制跳到底部。
- **Completion Evidence**:
  - 分页 RPC 实测 tail=2 与 beforeSeq 翻页无重叠；DB 测试覆盖 5 条事件跨 3 页。
  - `task-timeline.test.ts` 7 项通过，覆盖 seq、跨轮节点、计划/审批、job、终态和 64k 输出裁剪。
  - 会话页已接入最近事件、加载更早、节点折叠、用户气泡和实时追加；真机完整长任务视觉走查仍待执行。

## Task 3: 审批反馈、任务重命名/归档与工作树操作
- **Status**: `completed`
- **Priority**: high
- **Depends On**: Task 1, Task 2
- **Description**:
  - 审批解决支持 `feedback` 透传与最终状态展示；拒绝理由进入下一轮任务提示，重复/过期审批返回明确状态。
  - 新增 `task.rename`、`task.setPlanApproval`、`task.archive/unarchive` 的移动端接入；归档仅允许已结束任务。
  - 工作树 Diff 页增加应用/丢弃及二次确认，处理重复操作与状态同步。
  - 任务列表和详情优先显示自定义标题，并展示等待审批/计划、失败、中断等需要注意的状态。
- **Acceptance Criteria Addressed**: AC-3, AC-7, AC-11
- **Test Requirements**:
  - `rule` TR-3.1: 手机允许、带反馈拒绝、桌面先处理、重复解决四种场景只产生一次有效决策；证据为 RPC 响应、审批表和事件序列。
  - `rule` TR-3.2: 重命名后列表/详情一致；运行中归档被拒绝，结束后归档/恢复成功；工作树重复应用或丢弃被拒绝；证据为状态迁移实测。
  - `rule` TR-3.3: 拒绝反馈能在下一轮 `buildFollowUpContext` 或等效执行提示中查到，且不覆盖原始需求；证据为事件/提示构造测试或日志。
  - `rubric` TR-3.4: 危险操作反馈与可撤销感；scale 1-5；1 = 一点即执行且无状态，3 = 有确认但错误不清，5 = 二次确认、进行中/成功/失败和过期状态均明确；阈值 >= 4；证据为移动端走查。
- **Notes**: 应用/丢弃属于工作树写操作，必须经过 dispatch 范围校验和移动端确认弹窗。
- **Completion Evidence**:
  - 审批 `feedback` 已进入持久化事件与续跑上下文，并与历史追问分开，避免 `followUps.pop()` 误删。
  - 重命名、计划开关、归档/恢复通过真实 RPC；活动任务归档由宿主拒绝。
  - 工作树应用/丢弃按钮、二次确认和状态刷新已接入；重复迁移/状态由现有 RPC 校验。
  - 桌面端审批卡支持计划完整步骤、远程电脑动作详情及计划驳回理由。

## Task 4: 执行前计划批准全链路
- **Status**: `completed`
- **Priority**: high
- **Depends On**: Task 1, Task 2, Task 3
- **Description**:
  - `task.start` 与后续轮次接受 `requirePlanApproval`，任务级保存；新任务页和详情提供开关，默认关闭。
  - DAG 在 `dag.plan_created` 后调用可等待的 `plan.review` 审批；批准后才初始化执行工具和调度节点，驳回携带反馈并结束本轮且不运行节点，取消可中断等待。
  - 桌面任务线程/审批面板增加计划完整内容、允许、驳回及理由；移动端计划卡片展示目标、节点、依赖、专家和验证标记。
  - 宿主重启时使遗留计划审批失效并把等待任务恢复为 `interrupted`，不得继续执行。
  - 计划审批强制人工处理，不受审批策略 always/by-risk 自动放行影响，也不能被远程审批开关以外的来源绕过。
- **Acceptance Criteria Addressed**: AC-4, AC-5, AC-3, AC-11
- **Test Requirements**:
  - `rule` TR-4.1: 开启后，在批准前只有 planner/plan/plan.approval 相关事件，无专家节点、无工具写入；批准后执行原计划，驳回后零执行节点；证据为事件序列与临时工作区文件检查。
  - `rule` TR-4.2: 手机、桌面任一终局决策只生效一次；取消会拒绝等待并结束任务；证据为并发解决与取消测试。
  - `rule` TR-4.3: 隔离宿主在等待计划时重启，任务为 `interrupted`、审批为 expired，重启后无专家执行；证据为重启前后 DB 与事件记录。
  - `rubric` TR-4.4: 计划可审查性；scale 1-5；1 = 只显示“等待计划”，3 = 能看目标和节点名，5 = 能看清步骤、依赖、专家、验证节点并直接批准/驳回；阈值 >= 4；证据为双端截图或走查。
- **Notes**: 高风险计划审批不设自动超时拒绝；任务取消和宿主重启是明确的例外终局。

## Task 5: 持久化追问队列管理
- **Status**: `completed`
- **Priority**: medium
- **Depends On**: Task 1, Task 2
- **Description**:
  - DB/RPC 增加排队追问列表、编辑、删除、移到队首；校验记录属于指定任务且仍在队列。
  - `task.followUp` 在运行中仍入队，空闲时直接执行；队列变更广播轻量事件并同步手机。
  - 移动端展示待执行队列，支持编辑、删除、置顶和发送中状态；明确“置顶不会打断当前步骤”。
- **Acceptance Criteria Addressed**: AC-6, AC-12
- **Test Requirements**:
  - `rule` TR-5.1: A/B/C 三条追问经编辑 B、删除 C、置顶 B 后，实际执行顺序为 B/A，且被删除内容不出现；证据为 DB 与 `task.follow_up` 事件。
  - `rule` TR-5.2: 跨任务操作不存在的队列 ID、空内容、已取出记录均失败且不影响其他任务；证据为负向 RPC 测试。
  - `rule` TR-5.3: 空闲任务追问直接启动，运行中任务才入队，取消后普通队列清空；证据为两类任务状态与事件。
- **Notes**: 不提供“立即打断并插入”语义，避免与 worker instruction override 混淆。

## Task 6: 手机图片选择与 E2EE 附件上传
- **Status**: `completed`
- **Priority**: medium
- **Depends On**: Task 1, Task 5
- **Description**:
  - 使用 Expo 官方图片选择能力，配置相册用途说明；新增依赖与原生配置后重新 prebuild。
  - 新任务和追问 composer 支持最多 4 张图片、缩略图、移除、上传进度与失败重试。
  - 上传沿用 `attachment.upload`，在创建任务/追问前完成；附件 ID 加入现有 `attachmentIds`，事件显示数量。
- **Acceptance Criteria Addressed**: AC-8, AC-11
- **Test Requirements**:
  - `rule` TR-6.1: PNG/JPEG/WebP/GIF、8 MiB 边界、超过 4 张、非支持类型和读取失败均有正确处理；证据为输入校验测试与真机选择走查。
  - `rule` TR-6.2: 上传失败时不调用 `task.start/task.followUp`，成功时任务 round 的 attachmentIds 与上传记录一致；证据为 RPC  mock/隔离实例记录。
  - `rule` TR-6.3: 检查云中继日志和消息只含密文/转发元数据，不含图片 base64；证据为日志检查。
- **Notes**: 不扩展任意文件类型；如新增原生依赖，必须同步 iOS/Android 配置并记录真机构建要求。

## Task 7: 远程看屏、触控与逐项审计
- **Status**: `completed`
- **Priority**: high
- **Depends On**: Task 1, Task 3
- **Description**:
  - 在宿主电脑操控模块增加供远程调用的单步能力：采集压缩 JPEG 与屏幕尺寸、点击、文本、组合键、滚动；复用 `assertSupported/assertFrontAppAllowed` 和系统权限。
  - 每个请求创建 `computer.*` 强制人工审批，审批载荷包含应用、动作、坐标/文本/按键和 remote 来源；不提供任意 AppleScript/shell 入口。
  - 新增手机“电脑屏幕”页：请求最新截图、缩放显示、点按映射、文本/按键/滚动操作、拒绝与错误状态；明确每次操作都需确认。
  - 抽取并测试“显示尺寸 → 图片像素 → 桌面逻辑坐标”的纯函数，覆盖 Retina、等比缩放和留白。
- **Acceptance Criteria Addressed**: AC-9, AC-10, AC-11, AC-12
- **Test Requirements**:
  - `rule` TR-7.1: 关闭电脑操控、前台应用不在白名单、缺权限、审批拒绝均不执行；批准后仅执行对应一次截图/动作；证据为负向与正向隔离测试、审批/审计记录。
  - `rule` TR-7.2: 坐标测试覆盖 scale=1/2、图片 letterbox/pillarbox、边界与非法负数/超界坐标；证据为 `npm test`。
  - `rule` TR-7.3: 截图经压缩后小于中继 8 MiB 限制，返回尺寸与图片一致；证据为真实/模拟截图响应大小和 `sips` 信息。
  - `rubric` TR-7.4: 手机看屏可控感；scale 1-5；1 = 不知道是否在监控或误触，3 = 能看能点但映射/确认反馈弱，5 = 明确单步模式、每次审批、坐标反馈和错误原因，无误触暗示；阈值 >= 4；证据为真机走查或受限环境截图。
- **Notes**: 不做连续视频流；无法获得桌面逻辑尺寸时停止点击映射并报错，不猜测坐标。

## Task 8: 导航、通知与整体状态打磨
- **Status**: `completed`
- **Priority**: medium
- **Depends On**: Task 4, Task 5, Task 6, Task 7
- **Description**:
  - 任务列表突出“待审批/待批准计划/运行中/失败”，提供电脑屏幕和终端入口；通知点击导航到任务或审批。
  - 统一离线、重连、宿主不支持、权限不足、上传中、审批处理中和操作过期的反馈；下拉刷新与自动恢复并存。
  - 补齐中英文案策略（至少中文现有文案风格）、深色/浅色、安全区、键盘避让和无障碍 label。
  - 桌面端设置若需要展示新增计划/远程能力说明，复用现有 Codex 风格组件，不新增独立设计体系。
- **Acceptance Criteria Addressed**: AC-11, AC-12, AC-1
- **Test Requirements**:
  - `rule` TR-8.1: 审批/计划/任务结束通知的 data 可定位到原任务，未知或已归档任务有降级页；证据为通知路由测试或导航走查。
  - `rule` TR-8.2: 旧宿主能力位缺失时，新增入口隐藏或显示“需升级桌面端”，基础任务、审批、终端不崩溃；证据为模拟旧 capabilities 渲染测试。
  - `rubric` TR-8.3: 视觉与交互一致性；scale 1-5；1 = 新页面像临时 demo，3 = 功能可用但样式不统一，5 = 与现有移动端主题、图标、动效和安全区一致且键盘/长文本下无遮挡；阈值 >= 4；证据为双主题截图/真机走查。

## Task 9: 全量验证、隔离端到端与交付证据
- **Status**: `completed`
- **Priority**: high
- **Depends On**: Task 8
- **Description**:
  - 运行 protocol/daemon/relay/desktop/mobile 类型检查、现有单测、移动端新增测试和桌面构建。
  - 用隔离 HOME、临时端口和 mock 模型/上游验证：配对连接、跨页历史、审批反馈、计划允许/驳回/重启、队列、归档/工作树、附件、远程电脑负向路径。
  - 检查未提交改动范围与旧客户端兼容；关闭所有临时进程和端口，不执行 Git 提交。
- **Acceptance Criteria Addressed**: AC-1 ~ AC-12
- **Test Requirements**:
  - `rule` TR-9.1: 所有自动化命令退出码为 0，无新增 TypeScript 错误；证据为命令与摘要。
  - `rule` TR-9.2: AC-1 至 AC-10 每条均有独立实测或自动化证据，未执行的真实系统权限/真机项明确标为限制，不得谎称通过；证据为验收矩阵。
  - `rubric` TR-9.3: 核心流程端到端演示；scale 1-5；1 = 主流程中断，3 = 多数路径可用但需绕过错误，5 = 从手机派发→实时进度→计划/审批→追问→Diff/归档形成闭环，异常路径可恢复；阈值 >= 4；证据为完整走查记录。
- **Notes**: 真实截图/触控需要用户授予 macOS 屏幕录制与辅助功能权限；无真机时只报告可在当前环境验证的部分。

## Review Remediation R1

## Task 10: 修复远程项目范围与审批归属绕过
- **Status**: `completed`
- **Priority**: high
- **Depends On**: Task 1
- **Review Finding**: R1-1（P1）
- **Description**: `approval.resolve` 必须按审批所属任务校验 allowedProjects；`task.enqueue` 必须按 taskId 校验；`task.start` 的 extraRoots 必须全部在允许范围内，无法确定归属时默认拒绝。
- **Test Requirements**:
  - `rule` TR-10.1: 非允许项目的 approval.resolve、task.enqueue、extraRoots 均被拒绝，允许项目正常；证据为 remote-scope 负向测试。
- **Completion Evidence**: `remote-scope.test.ts` 通过；覆盖审批所属任务、电脑审批无归属、task.start/enqueue、extraRoots、未知 taskId 与无 taskId 写操作默认拒绝。

## Task 11: 消除计划批准前的视觉分析与 MCP 初始化
- **Status**: `completed`
- **Priority**: high
- **Depends On**: Task 4
- **Review Finding**: R1-2（P1）
- **Description**: 图片视觉分析和 pluginRuntime.sync 移到计划批准之后；批准前不启动 MCP 子进程、不调用视觉模型。
- **Test Requirements**:
  - `rule` TR-11.1: requirePlanApproval 任务等待期间视觉分析/MCP sync 调用为 0，批准后才调用；证据为调用顺序测试或可执行路径验证。
- **Completion Evidence**: 新增 `execution-preparation.ts` 统一环境/视觉/MCP 顺序；`execution-preparation.test.ts` 验证 defer 初始阶段零调用、beforeTools 阶段按 env→vision→mcp 执行，普通任务仍在规划前完成。

## Task 12: Bot/worker 路径延迟工作树创建
- **Status**: `completed`
- **Priority**: high
- **Depends On**: Task 4
- **Review Finding**: R1-3（P1）
- **Description**: 所有执行入口（含 worker/Bot）在计划批准任务上不得提前 createWorktree；批准后由统一 prepareExecution 创建并回写任务/worker 上下文。
- **Test Requirements**:
  - `rule` TR-12.1: worker 入口开启计划批准时，批准前 worktree 为空，批准后路径与分支正确；证据为代码路径测试或隔离 RPC/DB 实测。
- **Completion Evidence**: `worker-plan-worktree.test.ts` 驱动真实 `createWorkerAndLaunch`：批准前 createWorktree=0、task/worker 路径为空；批准后统一 prepare 回写 task/worker 路径与分支。

## Task 13: 修复大流缺口循环补拉
- **Status**: `completed`
- **Priority**: high
- **Depends On**: Task 2
- **Review Finding**: R1-4（P1）
- **Description**: remote.stream_gap 后循环 sinceSeq 分页，直到追上 gapTo/headSeq；每页推进 ack，失败保留可重试状态。
- **Test Requirements**:
  - `rule` TR-13.1: 模拟 >500 条缺口时连续补拉至 unfreeze，不重复、不永久 paused；证据为分页循环纯逻辑测试或脚本实测。
- **Completion Evidence**: `event-backfill.test.ts` 覆盖 1201 条 / 3 页、逐页 ack、短页/空页与游标停滞；远程状态层强制每页 ack，并区分 replay 与实时通知/刷新。

## Task 14: 修复拒绝反馈与计划必填理由
- **Status**: `completed`
- **Priority**: high
- **Depends On**: Task 3
- **Review Finding**: R1-5（P1）
- **Description**: 审批拒绝必须打开可填写反馈的弹窗；plan.review 必填，普通审批可留空直接提交或确认跳过。
- **Test Requirements**:
  - `rule` TR-14.1: 列表和详情的计划空理由不能提交，普通审批可拒绝；证据为组件交互/纯函数测试与类型检查。
- **Completion Evidence**: 列表按 actionType 判定 plan.review；普通审批直接提交拒绝，计划/详情必须填写非空理由；`tsc --noEmit` 通过。

## Task 15: 修复重启计划失效与旧历史竞态
- **Status**: `completed`
- **Priority**: medium
- **Depends On**: Task 2, Task 4
- **Review Finding**: R1-6、R1-7（P2）
- **Description**: 启动清理遗留计划时持久化 expired/interrupted 事件；移动端依据任务终态与审批缺失降级计划状态；历史请求增加 taskId/代次 guard。
- **Test Requirements**:
  - `rule` TR-15.1: 重启后历史计划显示已失效且不可批准；快速切换任务旧响应不污染新任务；证据为 reducer/请求代次测试与重启 DB 事件检查。
- **Completion Evidence**: `startup-recovery.test.ts` 验证过期/中断事件落库、queued 不受影响、重复执行幂等；timeline 测试覆盖 expired 与终态降级；任务详情增加 taskId/代次 guard，replay 按 seq 排序整体重建。

## Task 16: 强化附件服务端校验
- **Status**: `completed`
- **Priority**: medium
- **Depends On**: Task 6
- **Review Finding**: R1-8（P2）
- **Description**: task.start/followUp 强制附件 ID 数组最多 4 个且去重；附件上传校验规范 Base64、大小和真实图片 magic bytes。
- **Test Requirements**:
  - `rule` TR-16.1: 5 个/重复/非规范 base64/伪装 MIME 被拒绝，合法 PNG/JPEG/GIF/WebP 通过；证据为附件校验测试。
- **Completion Evidence**: `attachments.test.ts` 覆盖四种 magic bytes、dataURL、伪装 MIME、损坏图片、非规范/非零尾部 Base64、4 张上限、去重与未知 ID；start/followUp/worker 入口统一调用 `parseTaskAttachmentIds`。

## Task 17: 修复节点展开状态
- **Status**: `completed`
- **Priority**: medium
- **Depends On**: Task 2
- **Review Finding**: R1-9（P2）
- **Description**: 节点首次运行自动展开，完成/失败后长输出自动收起；用户手动展开后不被状态更新强制覆盖。
- **Test Requirements**:
  - `rubric` TR-17.1: 长输出不干扰终态阅读，当前运行输出可见，手动展开保持；阈值 >=4；证据为组件逻辑/渲染检查。
- **Completion Evidence**: NodeCard 跟随 running 状态自动展开/收起，用户首次手动切换后不再被状态更新覆盖；最终视觉评分仍待真机走查。

## R2 Verification Notes
- 移动端 `npm run typecheck` 通过；`npm test` 改为执行全部 lib 测试，最终 25/25 通过。
- daemon `pnpm exec tsc --noEmit --pretty false` 通过；8 个专项测试文件、13/13 测试通过（task-control、remote-scope、attachments、startup-recovery、execution-preparation、worker-plan-worktree、plan-review、approval-feedback）。
- iOS 重新 `expo prebuild -p ios` + pod install 成功；`UIBackgroundModes` 未额外开启。Debug 模拟器构建成功、安装并加载最新 JS 到登录页；entitlement 文件包含 `aps-environment=development`，模拟器签名产物为空 entitlements（模拟器不使用该签名能力），启动日志未见此前通知 registration 持久化错误。APNs 真机推送仍未验证。
- 并行开发的 `plugin-runtime/manager.ts` 曾出现回调括号语法错误并阻塞测试；仅做最小括号修复，未改变插件逻辑。R2 全量 daemon typecheck 已通过。

## Review Remediation R2
- R2 发现的 enqueue 默认 cwd、symlink realpath、初始 gapTo 提前停止、queue/jobs 竞态均已修复；R3 定向复审 pass。
- 额外补齐 job output 与 changes/diff 的任务代次 guard。新增 cwd/symlink 与“超过原 gapTo 继续补拉”回归，最终移动端 25/25。
- 代码审查闭环不等于现场验收：真机、macOS 授权看屏触控、真实断网/重启/E2EE 完整回环与 APNs 仍待演示。
