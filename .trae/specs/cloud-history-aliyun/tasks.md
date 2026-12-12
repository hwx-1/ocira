# 三端云端对话、任务历史与用户资料（阿里云）- 实施计划

> 实施约定：每个任务开始前记录状态；每完成一项立即执行对应测试并填写 Completion Evidence。涉及生产凭证的任务只记录“已配置/已验证”，不得把连接串密码、AccessKey、token 或用户正文写入本文档。

## Task 1: 建立隔离基线与可重复验证环境

- **Status**: `in_progress`
- **Priority**: high
- **Depends On**: None
- **Description**:
  - 记录当前 `origin/main` SHA、本地未提交文件清单和本需求开始前的相关文件内容；后续每个被修改的既有文件保留“实施前快照”，以便从干净 `origin/main` 生成本需求的最小差异。
  - 确认 cloud-relay PGlite 本地测试方式、daemon Vitest 基线、Web/桌面/移动类型检查命令；不修改或清理当前 210 个无关改动。
  - 为后续集成测试准备独立临时 `CLOUD_RELAY_HOME`、PGlite 数据目录和 SQLite 测试库，禁止复用 `~/.myagent` 或生产数据。
- **Acceptance Criteria Addressed**: AC-13
- **Test Requirements**:
  - `rule` TR-1.1: 输出基线命令和退出码；受影响包的既有失败被单独列出，后续可比较数量。
  - `rule` TR-1.2: 测试实例使用临时目录，测试结束可删除；任何测试均不读取或写入生产 `.env`、RDS 或 OSS。
- **Notes**: 不创建 commit、不 stash、不 reset。发布前在干净 worktree 应用本需求隔离补丁并再次验证。

## Task 2: 新增统一云存储 schema 与协议契约

- **Status**: `pending`
- **Priority**: high
- **Depends On**: Task 1
- **Description**:
  - 新增向后兼容的 Postgres 迁移：用户资料字段、设备安装记录、会话来源/归档/删除墓碑、消息稳定键与附件引用、任务主表/轮次/追问/事件/审批、同步水位或等价幂等约束。
  - 所有业务表带 `user_id` 和必要的 `device_id`；使用唯一约束保证 `(user_id, device_id, local_session_id)`、`(conversation_id, message_key)`、`(user_id, device_id, task_id, seq)` 等幂等语义。
  - 在 `@myagent/protocol-sdk` 定义云端对话、任务历史、同步批次、附件、资料和游标分页类型；同步更新移动端 `apps/mobile/src/lib/types.ts` 的对应契约。
  - 保留现有 `/v1/chat/*` 必需字段和旧客户端行为；不在迁移中删除旧列。
- **Acceptance Criteria Addressed**: AC-2, AC-3, AC-5, AC-6, AC-8, AC-13
- **Test Requirements**:
  - `rule` TR-2.1: 全新 PGlite 可按文件名顺序执行全部迁移；在已有 001–007 的数据库上重复启动不报错，旧数据仍可读。
  - `rule` TR-2.2: 重复执行同一幂等 upsert 不产生重复行；跨用户相同本地 ID 被唯一约束和查询条件正确隔离。
  - `rule` TR-2.3: protocol-sdk 构建通过，Web/桌面/移动引用字段类型一致；不改变无关 RPC 类型。
- **Notes**: 迁移 SQL 不使用 Supabase 专属扩展；时间字段继续使用 BIGINT 毫秒，避免三端格式分叉。

## Task 3: 云端资料读取、更新与三端资料同步

- **Status**: `pending`
- **Priority**: medium
- **Depends On**: Task 2
- **Description**:
  - 扩展账号 service：昵称更新、头像对象键/资料更新时间；新增鉴权 `PATCH /v1/auth/me`（或等效资料端点），`GET /v1/auth/me` 返回完整资料。
  - 校验昵称 1–64 字符、头像对象归属；邮箱不可修改。
  - Web 设置页把头像从“仅 localStorage”改为云端资料；桌面和移动在登录/恢复会话后刷新资料。
  - 处理 refresh token 旋转边界：不得让 Web 与 Daemon 同时续期同一 refreshToken；桌面引擎仍是云账号会话唯一续期方。
- **Acceptance Criteria Addressed**: AC-1, AC-13
- **Test Requirements**:
  - `rule` TR-3.1: 未认证、伪造 userId、超长昵称和他人头像键均被拒绝；合法更新后 `me` 返回新值。
  - `rule` TR-3.2: Web 刷新和第二客户端重新拉取后资料一致，桌面/移动类型检查通过。
  - `rubric` TR-3.3: 资料错误与加载状态；scale 1–5；1 = 更新失败无提示或覆盖输入，3 = 基本可用但状态不清，5 = 保存中/失败/成功明确且不丢失用户输入；threshold >= 4；证据为页面走查。

## Task 4: 私有 OSS 附件服务与图片上传接口

- **Status**: `pending`
- **Priority**: high
- **Depends On**: Task 2
- **Description**:
  - 增加 OSS 配置项（region/endpoint/bucket/RAM 凭证，均只从服务端环境读取）和存储抽象；未配置时明确返回“对象存储未启用”，不影响文字聊天。
  - 实现鉴权上传、真实图片文件头/大小校验、对象键随机化、用户/消息/任务归属登记、短时签名读取和删除。
  - 对象键不使用用户可控路径；默认私有读写，不依赖公共 Bucket。
  - 更新 `.env.example`、preflight 和部署说明；只写变量名和非敏感示例。
- **Acceptance Criteria Addressed**: AC-7, AC-13
- **Test Requirements**:
  - `rule` TR-4.1: 使用 OSS 测试配置或本地等效假存储验证 PNG/JPEG/WebP/GIF 签名、8MB 上限、伪造 MIME 和路径穿越拒绝。
  - `rule` TR-4.2: 无 token、他人 token、未登记对象不能获得读取 URL；授权用户签名 URL 可读取且内容哈希一致。
  - `rule` TR-4.3: 仓库、客户端 bundle、接口响应和日志不含 OSS AccessKey Secret。
- **Notes**: 实施时核对阿里云官方 Node.js SDK 当前用法；优先使用官方 SDK，不自行猜测签名算法。

## Task 5: ChatService 分页、幂等写入与云端会话管理 API

- **Status**: `pending`
- **Priority**: high
- **Depends On**: Task 2, Task 4
- **Description**:
  - 移除默认 200 条淘汰；消息读取改为游标分页，列表支持归档、来源和分页，返回 `preview/messageCount/hasMore/nextCursor` 且兼容旧字段。
  - 支持创建、读取、重命名、归档/恢复、删除；新增供 Daemon 使用的批量同步端点，按稳定键 upsert 会话、消息、附件和删除墓碑。
  - 云端 `persist: true` 链路使用客户端请求 ID/消息键避免重试产生重复用户消息；仅在模型成功且正文完整时保存助手回复。
  - 所有查询强制 `user_id`；归档/删除/重命名有 `updatedAt` 或版本冲突规则，旧 outbox 不得覆盖较新的删除。
- **Acceptance Criteria Addressed**: AC-3, AC-4, AC-5, AC-8
- **Test Requirements**:
  - `rule` TR-5.1: 205+ 条消息追加后不被裁剪；分页拼接无重复、无遗漏、顺序稳定。
  - `rule` TR-5.2: 同批次重复提交、网络重试、并发相同消息键均只写一次；不同用户不能读写彼此会话。
  - `rule` TR-5.3: 删除后旧消息/旧会话 upsert 被 tombstone 拦截；合法归档和重命名可跨端同步。
  - `rule` TR-5.4: 流中断、上游失败和空回复不保存不完整助手消息；成功回复只保存一次。

## Task 6: Daemon 云同步 outbox、安装身份与普通对话上行

- **Status**: `pending`
- **Priority**: high
- **Depends On**: Task 5
- **Description**:
  - 在 Daemon SQLite 增加同步元数据/outbox：`installationId`、账号绑定、每会话/消息云端键、待同步操作、重试次数、最后错误、云端删除水位。
  - 复用 `cloudSession.getAccessToken()` 和 `cloudUrl`，统一带超时、指数退避、批次上限和 401/403 处理；网络错误不清空云会话。
  - 登录后执行可断点续传的全量基线；在创建、追加、重命名、归档、删除后增量入队；退出账号停止该账号队列，切换账号隔离数据。
  - 不阻塞 `chat.send` 和本地 DB；同步状态可通过只读 RPC 查询并在桌面设置/会话列表展示。
- **Acceptance Criteria Addressed**: AC-3, AC-8, AC-13
- **Test Requirements**:
  - `rule` TR-6.1: 同一数据集连续三次基线同步、进程重启和失败重试后，云端会话/消息数不变，字段和时间戳一致。
  - `rule` TR-6.2: 云端删除的会话在再次全量扫描后不复活；本地删除也传播到云端，其他设备不无限重试。
  - `rule` TR-6.3: 未登录时零上行；账号 A 的待同步数据不会写入账号 B；token 失效和网络中断不影响本地聊天。
  - `rule` TR-6.4: 大 history 分批上传，单批大小和条数受限，失败后从已确认游标继续。

## Task 7: 完整任务、轮次、追问、审批与事件同步

- **Status**: `pending`
- **Priority**: high
- **Depends On**: Task 6
- **Description**:
  - 扩展 outbox 捕获任务主记录变化、`task_rounds`、`task_followups`、`task_events` 和审批状态；以本地 `seq` 做事件幂等与游标。
  - 对同步 payload 建立显式字段白名单，排除模型 endpoint 密钥、云 token、远程 token、E2EE 私钥及其他秘密；工作区绝对路径按“展示路径”策略上传。
  - cloud-relay 提供用户归属校验的任务列表、任务详情、轮次/追问/审批和事件分页接口。
  - 保持本机 `task_events.seq`、远程快照+行增量和断线补拉完全不变；云端同步只读本地事件，不插入或改写 seq。
- **Acceptance Criteria Addressed**: AC-6, AC-8, AC-13
- **Test Requirements**:
  - `rule` TR-7.1: 多轮、多追问、审批和超过一页事件的任务同步后，数量、顺序、seq、状态和必要 payload 与本地一致。
  - `rule` TR-7.2: 重复事件批次和乱序重试不产生重复事件；向旧分页与增量续传均无重复遗漏。
  - `rule` TR-7.3: 构造包含已知 API Key/token 的配置和事件上下文，同步 payload、数据库及日志中均不出现这些秘密。
  - `rule` TR-7.4: 现有 `task.list`、`task.events` 和远控快照测试保持通过。

## Task 8: Daemon 与三端图片附件打通

- **Status**: `pending`
- **Priority**: medium
- **Depends On**: Task 4, Task 6
- **Description**:
  - 桌面上传/发送图片时登记附件并异步入 OSS；历史消息保留本地 dataURL 展示，同时保存云端对象引用。
  - 同步消息携带附件元数据与稳定键；其他端通过鉴权 URL 显示。
  - Web/移动发图走云端上传；桌面端打开云端来源图片时可下载到受控缓存，再作为视觉模型输入，不把签名 URL 当作长期授权。
  - 上传失败显示待同步/重试，文字消息不被阻断；同一附件重试不产生多个对象记录或重复消息引用。
- **Acceptance Criteria Addressed**: AC-7, AC-8
- **Test Requirements**:
  - `rule` TR-8.1: 桌面 → 云端 → 第二客户端图片内容一致；Web/移动 → 桌面可查看并可用于后续视觉请求。
  - `rule` TR-8.2: OSS 模拟故障时文字仍可发送，恢复后同一附件只上传/登记一次。
  - `rule` TR-8.3: 本地缓存文件名不可由远端路径穿越，缓存不写入工作区或公开目录。

## Task 9: Web 对话列表、历史恢复与云端续聊

- **Status**: `pending`
- **Priority**: high
- **Depends On**: Task 5, Task 8
- **Description**:
  - 扩展 `cloud-api.ts` 和 `use-cloud-chat.ts`：会话列表、当前会话、分页历史、新建、重命名、归档、删除和图片消息。
  - 在 `AppSidebar`/工作区增加会话列表与来源/同步状态；保持现有 Codex 风格、响应式抽屉和键盘可用性。
  - 发送时携带 `persist: true`、`conversationId` 和稳定客户端消息 ID；处理 `X-Conversation-Id`、刷新恢复、切换会话竞态和停止生成。
  - 未登录时保留明确的访客体验，不把访客临时对话静默合并到某账号。
- **Acceptance Criteria Addressed**: AC-4, AC-5, AC-8, AC-12
- **Test Requirements**:
  - `rule` TR-9.1: 多轮对话刷新后恢复，会话切换不会把 A 的流式内容写入 B；停止/失败后重试不重复用户消息。
  - `rule` TR-9.2: 重命名、归档/恢复、删除在第二客户端可见；长会话可加载更早消息。
  - `rule` TR-9.3: `pnpm --filter @myagent/web typecheck` 与 `build` 通过。
  - `rubric` TR-9.4: 列表、空态、加载、错误和移动端可用性；scale 1–5；anchors 1/3/5 对应 AC-12；threshold >= 4；证据为浏览器截图和关键路径走查。

## Task 10: 桌面端云端历史、来源与同步状态

- **Status**: `pending`
- **Priority**: high
- **Depends On**: Task 6, Task 7, Task 8
- **Description**:
  - 扩展 `useChat` 和会话侧栏：合并展示本地与云端来源会话，支持云端历史分页、其他设备来源标识、重命名/归档/删除及同步失败重试状态。
  - 打开云端来源会话时区分“云端普通对话”和“本机项目任务”；用户选择本机续聊时明确工作区/专家/模型边界。
  - 任务详情增加“云端历史/实时设备”状态和更早事件加载；不改变现有任务执行、审批和 diff 操作。
  - 账号退出/切换时清理当前内存中的云端会话与图片签名 URL，避免串号显示。
- **Acceptance Criteria Addressed**: AC-3, AC-6, AC-8, AC-10, AC-12
- **Test Requirements**:
  - `rule` TR-10.1: 登录后旧会话出现且计数不重复；断网时仍可读取和发送本地消息，恢复后状态清除。
  - `rule` TR-10.2: 云端来源与本机任务有明确标识，退出账号后不再显示上一账号云端内容。
  - `rule` TR-10.3: desktop typecheck/build 通过，现有 ChatView/TaskThread 关键交互无回归。
  - `rubric` TR-10.4: 同步状态与来源可理解性；scale 1–5；threshold >= 4；证据为截图和异常路径走查。

## Task 11: 移动端统一契约、分页历史与资料展示

- **Status**: `pending`
- **Priority**: medium
- **Depends On**: Task 5, Task 8, Task 10
- **Description**:
  - 更新移动端 cloud-api/types：游标分页、归档、来源设备、附件和资料字段；保持现有对话列表和记忆入口。
  - 会话详情支持加载更早消息和授权图片；账号页显示云端昵称/头像及同步错误。
  - 任务历史页接入云端任务详情；在线设备仍优先使用远控实时数据，离线时读取云端快照并明确只读。
  - 运行移动端 `npm test` 和 `npm run typecheck`。
- **Acceptance Criteria Addressed**: AC-1, AC-5, AC-6, AC-7, AC-10, AC-12, AC-13
- **Test Requirements**:
  - `rule` TR-11.1: 移动端可读取桌面上行的长会话、图片和任务事件，分页顺序正确，类型与 protocol-sdk 一致。
  - `rule` TR-11.2: 离线/未配对时只展示云端历史且禁用控制；恢复连接后状态更新。
  - `rule` TR-11.3: 现有 e2ee、task-timeline 等测试全部通过，typecheck 无新增错误。
  - `rubric` TR-11.4: 移动列表密度、图片加载、错误/空态和离线提示；scale 1–5；threshold >= 4；证据为真机或无头模拟器截图（若环境受限则记录限制）。

## Task 12: Web/移动任务接管与云端历史融合

- **Status**: `pending`
- **Priority**: high
- **Depends On**: Task 7, Task 9, Task 11
- **Description**:
  - Web 复用 `RemoteEngineClient`，把 `/remote` 的配对、连接、任务列表、事件、审批、追问和取消能力嵌入任务详情；不新建明文任务控制 REST 端点。
  - 移动复用 `state/remote.tsx` 的订阅、快照+行增量、输入租约和审批逻辑；云端历史仅作为离线/未连接时的数据源。
  - 根据配对、在线、能力位和 `remote.allowDispatch` 展示可用操作；所有控制失败明确提示，不伪报成功。
  - 验证同一宿主多客户端 counter/重连规则，避免新旧连接争抢导致重放或断链。
- **Acceptance Criteria Addressed**: AC-9, AC-10, AC-12
- **Test Requirements**:
  - `rule` TR-12.1: Web 和移动端完成配对后可查看实时事件、追问、取消和审批；无 dispatch 权限时写操作被拒绝。
  - `rule` TR-12.2: 中继仅见密文业务帧；电脑操控仍逐次强制人工审批；远程终端输入仍需租约。
  - `rule` TR-12.3: 宿主离线、未配对或握手失败时控制禁用并显示原因；恢复在线后可重连，不出现 counter 重复导致永久断链。
  - `rubric` TR-12.4: 历史/实时切换和连接状态清晰度；scale 1–5；threshold >= 4；证据为双端走查。

## Task 13: 全量自动化回归、安全检查与独立验收准备

- **Status**: `pending`
- **Priority**: high
- **Depends On**: Task 3, Task 9, Task 10, Task 12
- **Description**:
  - 运行 protocol-sdk、cloud-relay、daemon、web、desktop、mobile 受影响检查；补充跨用户越权、删除复活、重复同步、长会话分页、OSS 失败和离线控制测试。
  - 核对三端契约、CORS 暴露头、请求体上限、SQL 索引和日志脱敏；检查大批量事件/图片不会超过 HTTP 限制。
  - 整理每个 AC 的可执行证据和已知基线失败；准备独立 Review 所需的变更清单。
- **Acceptance Criteria Addressed**: AC-1–AC-13
- **Test Requirements**:
  - `rule` TR-13.1: 所有新增测试通过，受影响包类型检查/构建通过；既有失败有基线对比且无新增。
  - `rule` TR-13.2: 越权矩阵覆盖会话、消息、任务、事件、附件、头像和资料；每个资源的他人 token 访问均被拒绝。
  - `rule` TR-13.3: 隔离补丁可在干净 `origin/main` 应用并通过核心构建；提交文件清单不包含无关改动、真实 `.env`、密钥或用户数据。

## Task 14: 备份并迁移生产 PGlite 到阿里云 RDS

- **Status**: `pending`
- **Priority**: high
- **Depends On**: Task 13, 用户提供 RDS 非敏感信息与安全配置
- **Description**:
  - 核对 RDS 版本、数据库、schema、白名单、TLS 和服务器连通性；确认目标库没有未识别业务表。
  - 备份服务器 `~/.myagent-cloud-relay/pgdata`（实际目录以 systemd/环境为准）和当前 `.env`，记录服务 SHA 与回滚步骤。
  - 在维护窗口停止 cloud-relay 写入，使用经过验证的导出/导入方式迁移全部表；不得只迁移用户表而遗漏 refresh session、计费、远控和对话。
  - 比较 `schema_migrations` 和每张表行数/关键校验值；配置服务器 `.env` 的 `DATABASE_URL`（含 TLS），运行 `check:prod`，启动并验证登录、历史、计费和远控配对。
  - 如迁移失败，恢复原 `.env` 并启动 PGlite；保留备份至观察期结束。
- **Acceptance Criteria Addressed**: AC-2, AC-11
- **Test Requirements**:
  - `rule` TR-14.1: 备份文件完整且可读取，恢复步骤经过演练或明确验证；迁移期间无未记录写入。
  - `rule` TR-14.2: 迁移前后所有表有行数报告，差异均有书面解释；用户可登录且既有会话/对话/远控绑定可读取。
  - `rule` TR-14.3: 生产 RDS 不对公网开放 5432（除非有明确安全理由、TLS 和严格白名单），连接串密码不出现在命令行历史、日志或文档。
- **Blocked By**: 尚未获得 RDS host/port/database/username、网络与密码配置方式，以及维护窗口确认。
- **Unblock Condition**: 用户提供上述非敏感信息并在服务器侧安全配置密码，确认可停写迁移。

## Task 15: 配置生产 OSS 并验证私有附件

- **Status**: `pending`
- **Priority**: high
- **Depends On**: Task 13, 用户提供 OSS 非敏感信息与 RAM 配置
- **Description**:
  - 确认 Bucket 私有、地域/endpoint、生命周期和 CORS（仅在浏览器直传需要时配置）；RAM 权限限定目标 Bucket 和必要对象操作。
  - 在服务器 `.env` 配置 OSS 变量并重启；用测试用户上传小图片，验证授权读取、他人拒绝和删除。
  - 观察用量与错误率；不将生产真实对话下载到本地作为测试样本。
- **Acceptance Criteria Addressed**: AC-7, AC-11
- **Test Requirements**:
  - `rule` TR-15.1: 生产上传/签名读取成功，Bucket 未开放公共读，越权访问被拒绝，日志无 AccessKey/图片内容。
  - `rule` TR-15.2: 错误配置时服务仍可启动且文字对话可用，仅图片功能给出明确降级。
- **Blocked By**: 尚未获得 OSS region/endpoint/bucket 名称和 RAM 凭证配置方式。
- **Unblock Condition**: 用户提供非敏感资源信息并在服务器侧安全配置凭证。

## Task 16: 通过 GitHub Actions 发布并验证三端交付状态

- **Status**: `pending`
- **Priority**: high
- **Depends On**: Task 14, Task 15
- **Description**:
  - 从干净 `origin/main` 生成本需求 scoped diff，提交并推送（用户已选择 GitHub Actions 发布；不 force push、不携带无关改动）。
  - 观察 Deploy 工作流，确认 cloud-relay/Web 的线上版本、健康检查、登录和云端对话；确认 auto-release-desktop 是否按预期产生版本/tag，以及 release-desktop 构建结果。
  - 移动端单独给出构建/发布状态，不把 Web 部署当作移动 App 更新；如需实际 TestFlight/安装包，另行确认签名和开发者账号条件。
  - 记录 commit SHA、Actions 结论、生产烟测、桌面版本和移动验证方式；失败时按日志修复并重新走验证。
- **Acceptance Criteria Addressed**: AC-11, AC-13
- **Test Requirements**:
  - `rule` TR-16.1: 远端 main 包含且仅包含计划内本需求提交，工作区无关改动未被提交；无 force push。
  - `rule` TR-16.2: `https://relay.hwxzi.top/healthz` 和 `https://app.hwxzi.top` 正常，生产关键 API 烟测通过。
  - `rule` TR-16.3: 桌面 release 工作流和产物状态有明确证据；若未发布或失败，状态如实记录，不宣称三端均已上线。
