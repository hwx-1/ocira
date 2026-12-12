# Orca 式 Bots 本地执行闭环 - 产品需求文档

## Overview
- **Summary**: 将现有「Bot 身份 + 群聊」升级为可持久化、可被定时/Webhook/手动唤醒、自动进入隔离 worktree 执行并可审计的 Bots。
- **Purpose**: 对齐 Orca Bots 的核心产品价值：把重复或外部事件驱动的工作交给有明确职责和记忆的 Bot，在本机执行，人在 Orca/桌面端审批和接管。
- **Target Users**: 使用桌面端管理多个编码 Agent、需要定时巡检或由外部系统触发任务的开发者。

## Goals
- 每个 Bot 有独立目录、可编辑的 `SOUL.md` / `MEMORY.md`、默认项目、专家、模型和启用状态。
- 每个 Bot 可管理多个自动化：手动、周期/cron、通用 Webhook。
- 自动运行复用现有 Worker、DAG、worktree、审批、任务事件与通知链路。
- 每次触发形成独立运行记录，可查看状态、关联任务、结果/错误和耗时，并可取消。
- Webhook 具备密钥、HMAC 签名、时间戳防重放、投递幂等、速率限制与请求体限制。
- 桌面端提供 Bot Home/详情、文件记忆编辑、自动化管理、Webhook 配置与运行历史，而非只有创建列表。

## Non-Goals
- 首版不实现 Slack、GitHub、Linear、Gmail、Google Calendar 的原生 OAuth/App 连接及云中继。
- 首版不实现多主机 Bot、移动端新建/编辑自动化、Bot 模板市场、自动「Look around」和夜间记忆整理。
- 首版不自动创建 GitHub PR、不自动合并、不向外部服务回写评论；结果保留在运行记录和任务详情。
- 不将 Webhook 服务暴露到公网，不替代现有云网关，不把平台密钥下发给 Bot。
- 不实现任意 JavaScript 插件式触发器或不受限的 precheck shell 命令。

## Background & Context
- Orca 的 Bot 位于 `~/.orca/bots/<name>`，核心文件是 `SOUL.md` 与 `MEMORY.md`；自动化支持计划任务、外部事件和一次性等待；代码工作由 Worker 在独立 worktree 中执行；每次运行保留历史。
- 本项目已有 `bots`、`groups`、`group_messages`、`workers`、`tasks`、`dag_nodes`、审批与事件系统。现有 Bot 的 `persona` 与数据库记忆可继续兼容。
- 桌面端默认通过 stdio 接入 Daemon，此时没有 9527 HTTP 端口。因此 Webhook 必须由独立 HTTP 服务承载，默认仅监听 `127.0.0.1:9537`，不能假设 9527 可用。
- 现有全局审批策略可能自动放行；自动触发的外部任务需要独立的强制人工审批语义，避免 Webhook 或伪造请求直接修改代码。
- 用户已选择：首版交付「本地完整闭环」；外部入口为「通用 Webhook」；执行策略为「隔离工作树 + 审批」。

## Functional Requirements
- **FR-1 Bot 档案**: 创建 Bot 时生成安全的独立目录与 `SOUL.md`、`MEMORY.md`；名称、头像、专家、模型、默认项目、启用状态可编辑；旧 Bot 懒迁移且不丢失原 persona。
- **FR-2 文件记忆**: 可通过 RPC 读取/保存两个 Markdown 文件；路径限定在 Bot 目录；保存采用原子写入和大小限制；执行时注入 SOUL、MEMORY 与既有 bot 级记忆。
- **FR-3 自动化配置**: 支持 `manual`、`schedule`、`webhook` 三类触发器；每个自动化包含名称、提示词、项目、启用状态、隔离策略、cron/时区或 Webhook 配置。
- **FR-4 调度**: Daemon 运行期间按 IANA 时区与 5 段 cron 或预设（hourly/daily/weekdays/weekly）计算下次执行；错过时间不集中补跑，只记录一次跳过；重启后重新计算未来时间，避免重复触发。
- **FR-5 手动执行**: 可对启用的自动化点击「立即运行」，也可在 Bot 详情直接运行一次临时指令；手动运行绕过调度周期但不绕过审批。
- **FR-6 Webhook**: 每个自动化有独立随机 token、签名密钥和可复制 URL；支持禁用/轮换；校验 `X-MyAgent-Timestamp`、`X-MyAgent-Signature`（`sha256=<hex>`，签名内容为 `<timestamp>.<rawBody>`）、5 分钟时间窗与可选事件类型/字段过滤；`X-MyAgent-Delivery-Id` 或请求体 `deliveryId` 用于幂等。
- **FR-7 事件上下文**: Webhook 的 source、event、deliveryId、真实来源 IP 和裁剪后的 JSON/文本作为「不可信事件数据」附在提示词后；过滤仅支持事件名、`type` 字段和点路径字符串/数组条件，不执行表达式。
- **FR-8 运行生命周期**: 触发先创建 queued 运行记录和幂等记录，再创建 Worker/任务；记录 taskId/workerId；任务终态同步为 completed/failed/cancelled；服务重启时将无法继续的 queued/running 标记 interrupted，不自动重放。
- **FR-9 并发控制**: 同一自动化默认不重叠执行，上一运行未结束时跳过或返回 409；全局并发沿用现有任务信号量；同一 deliveryId 重复请求返回首次结果且不创建第二个任务。
- **FR-10 取消与重试**: 可取消 queued/running 运行并联动现有 task.cancel；可基于原提示词手动重试生成新运行；不自动重试失败任务。
- **FR-11 结果与审计**: 运行列表显示来源、状态、任务、时间、耗时、错误和结果摘要；完成时从 DAG 节点输出/任务事件提取有界结果；Bot 的自动化运行有独立事件通知并刷新 UI。
- **FR-12 桌面界面**: Bots 面板升级为 Bot 列表 + Home/详情；提供启用/暂停、SOUL/MEMORY 编辑、项目选择、自动化列表与编辑器、Webhook URL/密钥/测试示例、运行历史、打开关联任务、立即运行/取消/重试。
- **FR-13 安全默认值**: 新 Bot 与新自动化默认启用隔离 worktree 和强制人工审批；停用 Bot 或自动化后拒绝新触发，已运行任务不被强制终止；删除 Bot 前明确提示并保留还是清理运行审计需有确定策略。
- **FR-14 可测试性**: 调度计算、Webhook 签名/过滤/幂等、文件路径安全可在不调用真实模型的情况下单元测试；执行链路可用 mock/假派发器验证。

## Non-Functional Requirements
- **NFR-1 核壳分离**: 所有调度、触发、鉴权、执行和持久化均在 `packages/agent-daemon`；桌面端只通过 protocol-sdk 类型与 JSON-RPC 操作。
- **NFR-2 协议唯一真源**: 新增 RPC 方法、视图和事件在 `packages/protocol-sdk` 定义并导出；桌面端兼容类型从 SDK 重导出。
- **NFR-3 向后兼容**: 旧 Bot、群聊、记忆、任务与数据库可直接升级；不得破坏现有 `bot.*`、`group.*` 和 worker 行为。
- **NFR-4 安全**: Webhook 默认仅绑定 loopback，密钥不明文写入日志；常量时间比较；单请求体最大 256 KiB；每 token 速率限制默认 60 次/分钟；失败不泄露内部堆栈。
- **NFR-5 资源边界**: Markdown 单文件最大 64 KiB，事件正文进入模型前最多 24 KiB，结果摘要最多 16 KiB，运行历史默认保留每自动化 200 条。
- **NFR-6 可恢复性**: 调度状态与运行记录持久化；时钟回拨、重复 tick、Daemon 重启不得造成同一调度点重复运行。
- **NFR-7 视觉一致**: 使用现有 Codex 风格变量、组件尺寸、图标与中英文案；不引入新的 UI 框架或外部图片。

## Constraints
- **Technical**: TypeScript ESM、Node.js、better-sqlite3/Bun SQLite 兼容层、现有 ws RPC、React 19/Vite；不新增重型 cron 或 Web 框架依赖。
- **Business**: 首版必须能离线开发与测试；真实模型调用可由现有 mock model server 替代；不得要求用户配置公网域名或第三方账号。
- **Dependencies**: 现有专家注册表、Worker 派发、worktree、任务终态事件、审批与项目列表。

## Assumptions
- 每个自动化绑定一个本机已注册项目；未选择时使用 Bot 默认项目，再回退当前首个项目。
- 通用 Webhook 的公网可达性由用户自行通过安全隧道或反向代理解决，文档只提示风险，不内置隧道服务。
- 人工审批仍通过桌面端/CLI/移动端现有审批入口完成；外部请求者不会获得审批权限或 Daemon 登录凭证。
- 运行结果摘要是模型输出的末尾有效文本，不承诺自动生成 PR 或外部评论。

## Acceptance Criteria

### AC-1: Bot 文件档案与兼容迁移
- **Type**: `rule`
- **Given**: 一个旧数据库中的 Bot 和一个新建 Bot。
- **When**: 列出/读取 Bot，并保存 SOUL 或 MEMORY。
- **Then**: 两者均返回稳定 `directory`、默认项目、启用状态；新目录包含两个 Markdown 文件；旧 persona 不丢失；非法路径与越界写入被拒绝。
- **Pass Condition**: 单元/集成断言覆盖新建、旧数据回填、读取、原子保存、路径穿越拒绝，且现有 Bot 测试不回归。
- **Evidence**: 测试命令输出、隔离 `MYAGENT_HOME` 下的目录与 RPC 响应。

### AC-2: 自动化 CRUD 与合法调度
- **Type**: `rule`
- **Given**: 已存在 Bot 与项目。
- **When**: 创建 manual/schedule/webhook 自动化，更新、暂停、删除并计算下次运行。
- **Then**: 配置持久化，非法 cron/时区/触发器被拒绝，暂停后无新运行，响应不暴露完整签名密钥（仅创建/轮换时返回一次或通过受鉴权 RPC 明确读取）。
- **Pass Condition**: CRUD、校验、nextRunAt 和暂停行为有自动化测试。
- **Evidence**: protocol/daemon 测试与 RPC 冒烟结果。

### AC-3: 定时触发不重不堆积
- **Type**: `rule`
- **Given**: 一个启用的 schedule 自动化和可控时钟。
- **When**: 到达调度点、同一 tick 重复执行、进程重启并错过一个周期。
- **Then**: 每个调度点最多一个运行；错过周期不批量补跑；`nextRunAt` 正确推进；停用后不触发。
- **Pass Condition**: 调度器单元测试覆盖重复 tick、重启、时钟回拨、重叠执行和错过窗口。
- **Evidence**: 测试输出及运行表唯一约束/查询结果。

### AC-4: Webhook 鉴权、幂等和过滤
- **Type**: `rule`
- **Given**: 启用的 webhook 自动化及其密钥。
- **When**: 发送有效/无效签名、过期时间戳、超大请求、重复 deliveryId、不符合过滤条件的事件。
- **Then**: 有效且匹配的请求创建一个 queued 运行；无效请求返回 401/400/413/429；重复投递返回原运行且不新增任务；不匹配返回 202 ignored；停用或轮换后旧 URL 失效。
- **Pass Condition**: HTTP 集成测试逐项覆盖上述状态码、HMAC 原文签名、原始 body、幂等和速率限制。
- **Evidence**: 测试输出与真实 loopback HTTP 请求记录。

### AC-5: 自动执行、审批和终态回写
- **Type**: `rule`
- **Given**: 一个有效触发和可用测试模型/假派发器。
- **When**: Worker 进入运行、等待审批、完成/失败/取消。
- **Then**: 运行记录依次反映 queued/running/waiting_approval/completed/failed/cancelled，并关联 taskId/workerId；每个自动任务强制人工审批；任务结束只生成一条终态运行结果；重启遗留任务标记 interrupted。
- **Pass Condition**: 集成测试验证状态映射、taskId 关联、终态幂等和强制审批参数；真实模型冒烟可在隔离实例完成或明确记录模型限制。
- **Evidence**: RPC/数据库断言、事件日志、任务与运行截图。

### AC-6: 桌面端完整管理闭环
- **Type**: `rubric`
- **Dimension**: 信息架构与任务完成度
- **Scale**: 1-5
- **Anchors**: 1 = 只有静态列表或大量占位；3 = 可创建和开关自动化但无法编辑记忆/查看错误；5 = 可在一个 Bot Home 内完成档案、记忆、项目、自动化、Webhook、运行历史、打开任务、取消/重试，状态反馈清晰且无死按钮。
- **Pass Threshold**: >= 4
- **Evidence**: 桌面构建/类型检查、mock 或隔离 daemon 下关键流程截图与交互记录。

### AC-7: 安全与资源边界
- **Type**: `rule`
- **Given**: 外部事件正文、恶意 Bot 名称/路径、超大 Markdown 和未鉴权 RPC 客户端。
- **When**: 创建/读取/保存/触发 Bot。
- **Then**: 名称只生成安全 slug；文件限制生效；事件被标记为不可信数据且不写入 MEMORY；Webhook 与 RPC 均不绕过现有鉴权；日志不含签名密钥；删除 Bot 不删除审计数据库。
- **Pass Condition**: 安全测试与代码审查无高危路径逃逸、鉴权绕过或密钥泄露。
- **Evidence**: 测试、代码审查与敏感日志检查。

### AC-8: 现有能力不回归
- **Type**: `rule`
- **Given**: 现有专家、模型、群聊、Worker、任务和桌面工作台。
- **When**: 运行全量 typecheck、单元测试和桌面生产构建。
- **Then**: 所有既有测试通过，桌面构建成功，群聊仍可选择并派发原 Bot。
- **Pass Condition**: `pnpm typecheck`、`pnpm test`、桌面构建及必要的 worker loopback 通过；若既有环境失败需区分基线问题。
- **Evidence**: 命令输出与失败项说明。

## Open Questions
- 无（首版范围、入口与执行策略已由用户确认）。
