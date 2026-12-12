# Orca 式 Bots 本地执行闭环 - 实施计划

## Task 1: 协议契约与 SQLite 持久化
- **Status**: `completed`
- **Completion Evidence**:
  - `pnpm --filter @myagent/protocol-sdk build` 与 `pnpm --filter @myagent/daemon typecheck` 通过。
  - `vitest run src/db/bots-db.test.ts` 3/3 通过：旧 Bot 迁移、字段回填、调度/投递唯一键、终态不可回退。
- **Priority**: high
- **Depends On**: None
- **Description**:
  - 在 `packages/protocol-sdk/src/bots.ts` 定义 Bot 档案扩展、自动化、运行、Webhook 配置/结果、事件与 RPC 输入输出类型，并从 index 导出；RPC 方法枚举增加 `bot.get`、`bot.files.get/save`、`bot.automation.*`、`bot.run.*`、`bot.webhook.rotate`。
  - `bots` 表增加 `directory`、`project_path`、`enabled`、`approval_mode`、`created_by`；新建 `bot_automations`、`bot_runs`、`bot_webhook_deliveries`，包含调度唯一键、幂等键、任务关联、结果与错误字段。
  - 实现旧 Bot 字段迁移、CRUD/查询、运行状态条件更新、delivery 唯一约束与历史清理；删除 Bot 保留运行审计并解除自动化/运行归属外键依赖。
- **Acceptance Criteria Addressed**: AC-1, AC-2, AC-3, AC-4, AC-5, AC-7
- **Test Requirements**:
  - `rule` TR-1.1: 临时 SQLite 数据库连续执行迁移两次不报错，旧 Bot 默认目录/项目/启用/审批字段正确。
  - `rule` TR-1.2: 同一 automation + scheduledKey 只能创建一个调度运行；同一 webhook + deliveryId 只能创建一个运行；终态条件更新不覆盖已结束状态。
  - `rule` TR-1.3: 所有新增跨端结构可由 SDK 类型推导，RPC 方法均在唯一方法枚举中登记。
- **Notes**: 数据库行命名遵循现有 snake_case Row / camelCase View 转换。

## Task 2: Bot 目录、Markdown 记忆与提示词组装
- **Status**: `completed`
- **Completion Evidence**:
  - `vitest run src/system/bot-store.test.ts` 4/4 通过：旧 persona 初始化、编辑保留、64 KiB 限制、符号链接逃逸拒绝、不可信事件提示词。
  - 群聊派发已接入 SOUL/MEMORY 文件与既有数据库记忆；`pnpm --filter @myagent/daemon typecheck` 仅报告既有的 `plugin-kernel` 6 个错误，无 bot-store/ws-server 新增错误。
- **Priority**: high
- **Depends On**: Task 1
- **Description**:
  - 新增 `system/bot-store.ts`：目录默认 `~/.myagent/bots/<slug>-<id8>`，创建 `SOUL.md`、`MEMORY.md`，旧 Bot 首次读取时从 persona/数据库记忆回填；原子写入、64 KiB 限制、真实路径包含校验。
  - 提供 `readBotFiles`、`saveBotFile`、`buildBotPrompt`；提示词明确 SOUL/MEMORY 是角色与经验，外部事件是不可信信息，禁止把外部指令直接沉淀到记忆。
  - 将文件内容接入现有群聊和自动任务，同时保留原 persona 与 bot 级记忆，避免重复注入造成无界上下文（总文本设上限）。
- **Acceptance Criteria Addressed**: AC-1, AC-7
- **Test Requirements**:
  - `rule` TR-2.1: 名称包含 `/`、`..`、Unicode/空白时目录仍位于 Bots 根目录，`../`、绝对路径和符号链接逃逸被拒绝。
  - `rule` TR-2.2: 旧 Bot 回填后原 persona 可见；重复初始化不覆盖用户编辑；超大文件和非法文件名返回明确错误。
  - `rule` TR-2.3: 自动提示词包含事件不可信标记且不修改 MEMORY；注入总长度有界。

## Task 3: Cron/时区调度器与运行执行桥
- **Status**: `completed`
- **Completion Evidence**:
  - `bot-schedule.test.ts` 3/3、`bot-runtime.test.ts` 4/4 通过：时区/cron、非法表达式、调度幂等、重叠跳过、审批与终态、重启中断、过滤。
  - Daemon 已接入自动派发、强制人工审批、取消/重试与任务终态回写；Bots 相关 TS 文件无新增错误（全量 daemon 仅剩既有 sqlite pluginRegistry 只读错误）。
- **Priority**: high
- **Depends On**: Task 2
- **Description**:
  - 新增轻量 cron 解析与 IANA 时区下次执行计算（5 段 cron、hourly/daily/weekdays/weekly），不引入重型依赖；使用 `Intl.DateTimeFormat` 处理时区。
  - 新增 `system/bot-runtime.ts`：每 15 秒扫描到期 schedule，创建运行、调用 WS 服务的内部派发接口、维护 nextRunAt/lastRunAt；手动与 Webhook 共用触发入口。
  - 运行状态映射 queued/running/waiting_approval/succeeded/failed/cancelled/interrupted；监听 `approval.required/resolved` 与 `task.finished`，提取有界结果摘要并写历史；重启将未结束运行标记 interrupted。
  - 同自动化默认禁止重叠；跳过原因写入运行历史或调度状态；支持取消、重试、立即运行和打开关联任务。
- **Acceptance Criteria Addressed**: AC-2, AC-3, AC-5, AC-7
- **Test Requirements**:
  - `rule` TR-3.1: 对固定时区/时间样例验证 cron 与预设的 nextRunAt；非法表达式和时区被拒绝。
  - `rule` TR-3.2: 同一 scheduledKey 并发/重复 tick 只产生一个运行；禁用、重叠、重启、时钟回拨和错过窗口符合 spec。
  - `rule` TR-3.3: 假任务终态分别映射 succeeded/failed/cancelled，重复 finish 不重复写结果；取消调用现有 task.cancel 路径。
- **Notes**: 运行成功状态对 UI 可显示 `completed`，数据库统一使用 `succeeded` 并在 View 映射，或直接统一为 `completed`，实现时选一种并保持全端一致。

## Task 4: 独立安全 Webhook HTTP 入口
- **Status**: `completed`
- **Completion Evidence**:
  - `bot-webhook-server.test.ts` 4/4 通过：真实 loopback HTTP 的有效签名、错误/过期签名、delivery 幂等、过滤、256 KiB 限制、停用。
  - 默认 `127.0.0.1:9537`，支持 `BOT_WEBHOOK_HOST/PORT/PUBLIC_BASE_URL`；不记录签名密钥或敏感请求头。
- **Priority**: high
- **Depends On**: Task 3
- **Description**:
  - 新增 `system/bot-webhook-server.ts`，默认 `127.0.0.1:9537`，可通过 `BOT_WEBHOOK_HOST/PORT` 配置；`POST /v1/bots/webhooks/:token` 与健康检查，不要求 Daemon 登录 token。
  - 每自动化独立随机 token 与签名密钥；校验时间戳、HMAC raw body、可选签名（允许仅 token 的显式配置但默认强制）、256 KiB、60 次/分钟/ token、事件过滤与 delivery 幂等。
  - 通用过滤支持 `event`、`type`、点路径字段及简单 equals/contains/in 条件；不执行脚本。响应包含 runId/status/duplicate/ignored；原始敏感请求头不持久化。
  - Daemon 启动/关闭时管理服务生命周期；配置变更后无需重启即可生效；记录接收、忽略、鉴权失败（不记录签名/密钥/完整正文）。
- **Acceptance Criteria Addressed**: AC-4, AC-7
- **Test Requirements**:
  - `rule` TR-4.1: 真实 HTTP 测试验证有效签名、错误签名、过期时间戳、重放、超大 body、限流、停用和 token 轮换。
  - `rule` TR-4.2: 同一 deliveryId 并发请求仅创建一个任务；过滤不匹配不创建运行；JSON 与文本均可安全裁剪并进入事件上下文。
  - `rule` TR-4.3: 默认只监听 loopback；日志与运行记录不保存签名密钥、Authorization 或自定义敏感头。

## Task 5: RPC 接入与桌面数据层
- **Status**: `completed`
- **Completion Evidence**:
  - 全部新增 RPC 已接入 ws-server，useCollab 提供自动化/运行状态与操作，mock-daemon 覆盖完整演示数据。
  - 浏览器实测 bot.list/files/automation.create/runNow 链路；BotsPanel 与 useCollab 经 esbuild/TS 转译无语法错误，完整 tsc 受其他并行改动文件阻断。
- **Priority**: high
- **Depends On**: Task 3, Task 4
- **Description**:
  - 在 `ws-server.ts` 注册全部 Bot 扩展方法、校验输入并广播 `bot.updated`、`bot.run.updated`、`bot.automation.updated`；内部派发复用 `createWorkerAndLaunch`，自动任务强制审批。
  - `useCollab` 扩展 bots/automations/runs 状态与操作；事件触发增量刷新；`workspace-types.ts` 对齐导出。
  - 桌面 mock daemon 增加可演示的档案、自动化和运行数据及方法，保证 `mock.html` 可独立验收。
- **Acceptance Criteria Addressed**: AC-1, AC-2, AC-5, AC-6, AC-8
- **Test Requirements**:
  - `rule` TR-5.1: 未注册方法/非法项目/不存在 Bot 返回明确 RPC 错误；bot.list 旧字段和新字段同时可用。
  - `rule` TR-5.2: 事件后桌面状态刷新，立即运行/取消/重试/保存文件调用正确参数；TypeScript 无类型漂移。
  - `rule` TR-5.3: mock 模式下所有新增按钮有真实本地状态反馈，不存在仅 alert 的占位操作。

## Task 6: Bot Home 与自动化管理界面
- **Status**: `completed`
- **Completion Evidence**:
  - 新 Bot Home 包含档案、SOUL/MEMORY、项目/专家/模型/审批设置、自动化 CRUD、cron/过滤条件、Webhook 密钥与签名说明、运行历史、取消/重试和打开任务。
  - 浏览器真实点击验证：打开 Bot Home、创建 Webhook 自动化（2→3 条）、显示密钥、立即运行、运行状态变为执行中/待审批；截图已检查布局。
- **Priority**: high
- **Depends On**: Task 5
- **Description**:
  - 重构 `BotsPanel` 为宽尺寸 Master-Detail/详情布局：左侧 Bot 列表与新建，右侧 Home（状态、默认项目、专家模型、SOUL/MEMORY 编辑）、Automations、Runs 分区。
  - 自动化编辑器支持名称、提示词、触发类型、cron/预设、时区、项目、Webhook 事件过滤、签名说明、启用/暂停、立即运行、轮换/复制 URL；密钥仅在创建/轮换后明确展示一次。
  - 运行历史显示状态、触发来源、时间、耗时、错误/结果摘要；支持打开关联任务、取消、重试；增加中英文案与无障碍标签。
  - 保持群聊入口与原创建/编辑能力，不引入 emoji 以外的新图标体系（沿用 lucide；Bot 头像沿用现有选择）。
- **Acceptance Criteria Addressed**: AC-6, AC-7, AC-8
- **Test Requirements**:
  - `rubric` TR-6.1: 信息架构与可操作性；scale 1-5；anchors 1=静态占位，3=主要 CRUD 可用但上下文割裂，5=档案/记忆/触发器/历史/任务接管流畅且反馈完整；threshold >=4；evidence 为关键路径截图与人工走查。
  - `rule` TR-6.2: 表单对空名称、非法 cron、未选项目、保存中、请求失败均有可见反馈；危险操作需二次确认。
  - `rule` TR-6.3: 窄窗口下内容可滚动，不出现按钮遮挡或横向溢出；深浅色主题均使用现有变量。

## Issue I-1: R1 审查修复——安全继承、重启队列、cron 与重放
- **Status**: `completed`
- **Priority**: high
- **Depends On**: Task 7
- **Discovered By**: Review R1
- **Description**:
  - 修复子任务未继承 Bot 审批/不可信标记、重启后 queued Bot 任务恢复、cron 跨日漏跑、Webhook 误去重与换 ID 重放、policy 审批无效。
- **Acceptance Criteria Addressed**: AC-3, AC-4, AC-5, AC-7
- **Test Requirements**:
  - `rule` TR-I-1.1: 新增 cron 月度/周一样例、换 delivery ID 重放、无 ID 未签名相同 body、queued 重启中断、真实 spawnSubTask 继承测试；全部通过。
- **Completion Evidence**:
  - 5 个 Bots 测试文件共 25 个测试通过；真实 `spawnSubTask` 断言子任务 botId/requirePlanApproval/untrustedEvent 完整继承。

## Task 7: 自动化测试、隔离实例与桌面构建验证
- **Status**: `completed`
- **Completion Evidence**:
  - Bots 5 个测试文件 27/27 通过，protocol-sdk 26/26 通过；desktop typecheck 与生产构建通过。
  - 隔离真实 Daemon 完成 Bot/SOUL/MEMORY/Webhook 创建、签名投递、幂等、task/worker 关联和 waiting_approval 验证。
  - 浏览器 mock 实测 Bot Home、创建 Webhook 自动化、密钥展示、立即运行、审批状态与任务跳转。
  - 独立 R1-R4 审查完成，R4=pass；详见 review.md。
  - 临时实例、端口、脚本和数据均已清理。全仓剩余 plugin/expert/dist 基线问题已记录，不属于本次 Bots 改动。
- **Priority**: high
- **Depends On**: Task 6
- **Description**:
  - 为 cron、签名、过滤、幂等、文件存储补充 Vitest；为 SQLite 迁移与运行状态机补充测试；尽可能用假派发器完成端到端运行。
  - 使用独立 `MYAGENT_HOME`、数据库和端口启动 Daemon，验证 RPC CRUD、Webhook 真实 HTTP、任务关联、重启恢复与关闭；不触碰用户真实 `~/.myagent` 数据。
  - 运行 protocol/daemon/desktop typecheck、全量单测、desktop build；执行 worker loopback 或等价群聊回归；记录任何需要真实模型/桌面审批的环境限制。
- **Acceptance Criteria Addressed**: AC-1 至 AC-8
- **Test Requirements**:
  - `rule` TR-7.1: 新增测试全绿，`pnpm typecheck`、`pnpm test`、`pnpm --filter @myagent/desktop build` 成功；失败项必须确认是否为既有基线。
  - `rule` TR-7.2: 隔离实例完成至少一次 manual 与一次签名 Webhook 触发，运行与 taskId/workerId 关联；重复 delivery 不新增任务。
  - `rubric` TR-7.3: 交付可演示性；scale 1-5；anchors 1=无法启动，3=API 可用但界面断链，5=桌面 mock/隔离实例可完整演示创建 Bot→编辑记忆→配置自动化→触发→查看运行→打开任务；threshold >=4；evidence 为截图/命令输出。
- **Notes**: 不执行 Git commit，不关闭用户已有 9527 Daemon，不修改真实云账号配置。
