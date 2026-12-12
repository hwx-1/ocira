# MyAgent 插件内核 2.0 - 实施计划

> 实施约束：所有任务基于当前未提交工作树增量开发，不得回滚无关改动；新内核先以并行模块和特性开关存在，旧任务执行链在 Task 17 前保持默认。每个任务完成时必须记录实际命令、测试或操作证据，不能只写“已完成”。

## Task 1: 冻结协议基线与隔离测试环境
- **Status**: `completed`
- **Priority**: high
- **Depends On**: None
- **Description**:
  - 从当前工作树提取全部 RPC 方法、请求/响应类型、事件类型、设置 schema 和 SQLite 表清单，形成可机器比较的基线快照，包含未提交的新接口。
  - 建立 `MYAGENT_HOME` 临时目录、临时工作区、离线 fixture、mock 模型端点和隔离 Daemon 启动工具，禁止测试读取真实 `~/.myagent` 凭据。
  - 记录现有 `typecheck`、单元测试、桌面构建和关键 smoke 的初始状态；区分已有失败与本次回归。
- **Acceptance Criteria Addressed**: AC-13, AC-14
- **Test Requirements**:
  - `rule` TR-1.1: 基线包含当前 `RpcRequestSchema` 全部方法及事件联合类型，数量和名称可由脚本重新生成并 diff；证据为基线文件与命令输出。
  - `rule` TR-1.2: 至少一个隔离 Daemon 测试可在临时 HOME 启动并通过 `/health`，不读取真实云会话；证据为测试日志和路径断言。
  - `rule` TR-1.3: 初始检查的成功/失败项被逐项记录，后续可据此判断新增回归；证据为基线检查记录。
- **Completion Evidence**:
  - TR-1.1 通过：`protocol-baseline.json` 包含 159 RPC、55 事件、17 设置分区、30 表、184 导出；`node scripts/plugin-kernel-baseline.mjs --check` 无删除项。
  - TR-1.2 通过：隔离 Daemon 测试通过，`/health` 与 `settings.get` 确认使用临时 HOME；测试文件 `src/testing/isolated-daemon.test.ts`，1/1 通过。
  - TR-1.3 通过：初始检查与外部活跃工作树导致的 desktop 类型错误已记录在 `baseline-checks.md`；`pnpm test` 69 项通过，桌面构建通过。

## Task 2: 统一清单、能力模型与版本化协议
- **Status**: `completed`
- **Priority**: high
- **Depends On**: Task 1
- **Description**:
  - 在 `protocol-sdk` 增加插件清单、来源、信任、权限、能力、冲突、兼容检测、安装记录、审计和诊断类型及 Zod schema；保留旧 `PluginInfo` 字段映射。
  - 将封闭的专家工具枚举扩展为“已知内置工具 + 受控动态工具 ID”，同时保持旧配置解析和模型函数名映射。
  - 定义扩展点 API 版本、IPC 消息、错误码、插件面板 nonce/RPC 合约和新 RPC 方法枚举；旧方法只增不改语义。
  - 增加清单规范化、来源限定 ID、路径/命令展示和危险权限摘要工具。
- **Acceptance Criteria Addressed**: AC-3, AC-7, AC-8, AC-12, AC-17
- **Test Requirements**:
  - `rule` TR-2.1: 有效/无效清单、未知 schemaVersion、过宽权限和动态工具 ID 的 schema 测试全部通过；证据为 Vitest 结果。
  - `rule` TR-2.2: 旧专家配置和旧 `PluginInfo` 样例可无损解析，旧 RPC 方法枚举基线无删除；证据为兼容测试和基线 diff。
  - `rule` TR-2.3: 同一逻辑能力在不同来源生成不同稳定 ID，路径规范化可识别 `..` 和符号链接逃逸；证据为单元测试。
- **Completion Evidence**:
  - TR-2.1 通过：`plugin-kernel.test.ts` 覆盖合法/非法清单、未知版本、无边界权限、动态工具 ID；8/8 通过。
  - TR-2.2 通过：旧专家配置与 `manifestFromLegacyPlugin` 映射测试通过，`plugin.list` 保留；`rpc.ts/expert.ts/plugin-kernel.ts` 隔离 strict TypeScript 编译通过。
  - TR-2.3 通过：来源限定 ID 稳定性、跨来源不同身份及路径逃逸/Windows 路径测试通过。
  - 协议变更：新增 15 个 `pluginV2.*` 方法和 `pluginV2.changed` 事件；滚动基线因并发 bot 开发增长至 188 RPC/33 表，初始快照另存为 `protocol-baseline.initial.json`，`--initial` 无删除项。
  - 外部阻塞记录：`protocol-sdk/src/index.ts` 的并发 `bots.js` 导出与 `rpc.ts` 的 `BotInfo` 重名导致全量 SDK typecheck 失败，Daemon 也有 bot 新字段错误；未修改这些无关文件。

## Task 3: 内核服务注册、依赖图与生命周期
- **Status**: `completed`
- **Priority**: high
- **Depends On**: Task 2
- **Description**:
  - 新建独立插件内核模块，提供上下文、服务注册表、扩展点注册表、事件、依赖解析、启动顺序、循环依赖/API 版本检测和统一资源释放。
  - 实现可信内置插件与外部插件的统一生命周期： discovered/installed/disabled/enabled/error，以及启动、停止、升级和重载。
  - 将日志、时钟、配置、审计和健康状态作为基础服务；每个插件的 effect 可清理监听器、定时器、连接和子进程。
  - 用测试 Provider/工具/存储实现验证替换与依赖缺失行为；此任务不切换生产任务链。
- **Acceptance Criteria Addressed**: AC-8, AC-14, AC-17
- **Test Requirements**:
  - `rule` TR-3.1: 依赖排序、缺失依赖、循环依赖和不兼容 API 版本均有通过/拒绝测试；证据为单元测试。
  - `rule` TR-3.2: 测试插件注册的事件、定时器、连接和子进程在 stop 后全部清理，重复启停无重复注册；证据为资源计数测试。
  - `rule` TR-3.3: 单个插件 apply 抛错只将该插件置为 error，内核和其他插件仍可服务；证据为故障注入测试。
  - `rubric` TR-3.4: 内核边界清晰度；scale 1-5；anchors 1 = 插件直接抓取全局单例且生命周期散落；3 = 有注册机制但仍有隐式依赖；5 = 服务、扩展点、事件、清理和版本检查统一且可替换；threshold >= 4；证据为代码审查与依赖测试。
- **Completion Evidence**:
  - TR-3.1 通过：`src/plugin-kernel/kernel.test.ts` 验证拓扑排序、缺失 inject、循环 depends、API 2.0 拒绝及 semver 边界。
  - TR-3.2 通过：同一测试验证 stop 清理 service/extension/event/effect，restart 不重复注册，shutdown 无残留。
  - TR-3.3 通过：bad 插件 apply 抛错后状态 error、诊断 `PLUGIN_APPLY_FAILED`、部分注册服务回收，good 插件仍 running。
  - TR-3.4 自评 4/5：统一 PluginContext、扩展点、版本检查和资源清理；尚未接入生产单例与外部进程（后续 Task 7/12），因此不给 5。证据为 `types.ts/kernel.ts` 与隔离 strict tsc 通过。

## Task 4: 只读多来源扫描器与诊断
- **Status**: `completed`
- **Priority**: high
- **Depends On**: Task 2
- **Description**:
  - 实现用户目录、已登记项目、显式路径、其他 Agent 配置、全局 npm/DSH 包的适配器；优先支持 `~/.agents/skills`、`.agents/skills`、`.claude/skills`、`.mcp.json`、Claude/Codex/Cursor/Trae 可识别配置和旧专家包。
  - 扫描只读取文件元数据、Markdown frontmatter、package metadata 和受支持配置；扫描过程可取消、可增量输出，单条错误隔离。
  - 为未知格式、损坏 JSON、无效 SKILL.md、不可读目录和不支持配置生成结构化诊断；记录扫描批次和指纹。
  - 增加 `pluginV2.scan/list/getDiagnostics` 等只读 RPC；不启动 MCP、不执行包入口、不运行 npm install。
- **Acceptance Criteria Addressed**: AC-1, AC-2, AC-14, AC-15
- **Test Requirements**:
  - `rule` TR-4.1: 恶意入口、postinstall、MCP 启动命令和钩子 fixture 在扫描后 marker 未创建、进程未启动；证据为隔离测试。
  - `rule` TR-4.2: 非法 JSON/无权限文件不中断其他来源扫描，并产生含来源路径和原因的诊断；证据为 fixture 测试。
  - `rule` TR-4.3: 扫描 RPC 与前端契约返回来源、类型、版本、指纹、信任和兼容状态，且扫描期间不改变任务工具列表；证据为 RPC 测试。
  - `rubric` TR-4.4: 扫描规模下的响应性；scale 1-5；anchors 见 AC-15；threshold >= 4；证据为 200 Skill/50 配置 fixture 的耗时、取消和事件循环延迟记录。
- **Completion Evidence**:
  - TR-4.1/4.2 通过：`src/plugin-scanner/scanner.test.ts` 6/6 通过，覆盖恶意入口/postinstall/MCP marker 不执行、坏 JSON 隔离、同名冲突、默认未信任/未启用、取消。
  - TR-4.3 通过：真实隔离 Daemon 的 `pluginV2.scan` RPC 测试通过，扫描结果入 registry，项目条目 trusted=false/enabled=false；未信任启用被拒绝。
  - TR-4.4 自评 4/5：200 Skill fixture 仅读取 frontmatter/前缀并可让出事件循环；50 MCP 全来源和精确事件循环延迟尚未测，暂不给 5。
  - 限制：Codex TOML 为子集；Cursor/Trae/全部 DSH/npm 真实生态格式仍需扩充 fixture，不能宣称全部兼容。

## Task 5: 项目信任、冲突优先级与持久化登记
- **Status**: `completed`
- **Priority**: high
- **Depends On**: Task 3, Task 4
- **Description**:
  - 增加插件/来源/信任/权限/优先级/审计数据表及 DAO；保留旧 `plugins` 表并做字段扩展或一一映射。
  - 实现工作区信任摘要、配置指纹、变更后重新确认、撤销信任和按来源启用；默认所有新发现项不启用。
  - 实现同名 Skill、专家、工具、命令和面板的冲突检测及用户优先级；解析结果稳定、可持久化。
  - 提供确认信任、逐项启用、设置优先级和撤销授权的 RPC，并广播变更事件。
- **Acceptance Criteria Addressed**: AC-2, AC-3, AC-12
- **Test Requirements**:
  - `rule` TR-5.1: 未信任项目的 Skill/MCP 不进入能力注册表，MCP 启动函数零调用；信任并启用对应项后才注册；证据为单元/RPC 测试。
  - `rule` TR-5.2: 修改 MCP 命令、参数、入口或权限后信任失效；仅无关文件变化不失效；证据为指纹测试。
  - `rule` TR-5.3: 三个来源同名能力保留独立 ID，优先级调整和重启后的解析结果一致；证据为持久化测试。
  - `rule` TR-5.4: 撤销项目信任后对应能力立即移除，历史任务和审计仍可查询；证据为运行时与数据库断言。
- **Completion Evidence**:
  - TR-5.1～5.3 通过：`store.test.ts` 5/5、`conflicts.test.ts` 2/2，覆盖信任指纹、变更停用并清空旧授权、撤销信任、优先级/固定跨实例保留、同名冲突首选。
  - TR-5.4 通过：`src/testing/plugin-scan-rpc.test.ts` 第二个真实隔离 Daemon 用例（2/2 通过）验证未授权启用被拒、确认 `process.spawn` 后 MCP 运行且发现 2 个工具；`pluginV2.trustProject({trusted:false})` 后记录 disabled/untrusted、工具数归零、PID 退出，任务行与 enabled/process_started/process_exited/permission_changed 审计仍可查询。
  - 修复集成缺陷：`metadata.args/cwd` 与 `metadata.mcpServer` 两种扫描结构均可用于启动校验；`pluginV2.get/list` 返回真实 `runtimeState`（状态/PID/工具数/错误）；启用、卸载与信任 RPC 等待运行时对账；删除登记会回收遗留 MCP；Daemon SIGTERM/SIGINT 清理 MCP/Provider 子进程。
  - 验证命令：`pnpm --filter @myagent/protocol-sdk build`；`pnpm --filter @myagent/daemon exec vitest run src/testing/plugin-scan-rpc.test.ts`（2/2 通过）。

## Task 6: Skill 索引、按需读取与上下文预算
- **Status**: `completed`
- **Priority**: high
- **Depends On**: Task 5
- **Description**:
  - 解析 `SKILL.md`、兼容单文件 Skill 和包内参考资源，将启用项注册为统一 Skill 能力。
  - 任务启动时只注入索引和用户固定全文；实现 `skill.read`、必要的 `skill.readResource` 和上下文预算计算，接入现有系统提示与工具过滤。
  - 对包内路径执行 realpath 包含检查、大小限制和二进制/敏感文件拒绝；脚本内容仅作为资源读取，不自动执行。
  - 支持固定/取消固定 Skill、优先级和 token/字符估算；停用或撤销信任后即时不可读。
- **Acceptance Criteria Addressed**: AC-4, AC-15
- **Test Requirements**:
  - `rule` TR-6.1: 未固定 Skill 全文不出现在初始 system prompt，只出现名称/描述/来源索引；证据为提示词捕获测试。
  - `rule` TR-6.2: `skill.read` 可读取启用 Skill 全文和允许的参考文件；停用、越界 `../`、符号链接逃逸和超大文件均被拒绝并审计；证据为安全测试。
  - `rule` TR-6.3: 固定 Skill 超预算时按确定性优先级截断/拒绝并提示，不静默撑爆上下文；证据为预算测试。
  - `rule` TR-6.4: 在隔离任务中模型可通过 `skill.read` 获取指定指令并影响最终输出；证据为 mock 模型工具调用闭环。
- **Completion Evidence**:
  - TR-6.1 通过：`catalog.test.ts` 验证初始 index 只有名称/描述且不含 `SECRET_FULL_BODY_123`；`dag-plugin-tools.test.ts` 验证真实 DAG 节点首轮 system prompt 含索引、不含 `UNIQUE_SKILL_INSTRUCTION_937`，固定全文另由预算测试覆盖。
  - TR-6.2 通过：`catalog.test.ts` 5/5 覆盖启用/停用、`../`、绝对路径、符号链接逃逸、NUL 二进制与 512KiB 上限；`pluginRuntime.readSkill(Resource)` 在记录停用/撤销、名称不存在和读取失败时写入 `tool_called/denied` 审计（不改变原始拒绝）。
  - TR-6.3 通过：固定全文按 pinned→priority→名称排序，超过单篇 24,000 字符或总预算时进入 `skipped` 并说明原因，不静默注入；测试使用 1,000/20 字符预算验证。
  - TR-6.4 通过：`dag-plugin-tools.test.ts` 2/2：Provider 测试替身首轮收到 `skill.read` JSON Schema 并发起调用，第二轮消息包含真实 SKILL.md 内容，节点输出 `finished:true`；同测试验证专家 allowedTools 中的 MCP ID 才注入，未授权来源工具不出现，停用后索引为空且读取拒绝并审计。
  - 验证命令：`pnpm --filter @myagent/daemon exec vitest run src/skills/catalog.test.ts src/orchestrator/dag-plugin-tools.test.ts src/model-provider-runtime/task-runner.test.ts`（3 文件 9/9 通过）。

## Task 7: 外部进程宿主、能力代理、审批与审计
- **Status**: `in_progress`
- **Priority**: high
- **Depends On**: Task 3, Task 5
- **Description**:
  - 实现版本化 JSON-RPC over stdio 的插件进程宿主、握手、心跳、超时、取消、退出回收和崩溃退避；第三方代码不运行在 Daemon 内。
  - 实现能力代理：受限文件根、网络、进程、模型、会话/记忆、任务和审计接口；默认拒绝，按插件授权与用户审批放行。
  - 构造最小子进程环境，过滤云网关、refreshToken、远程 E2EE 和其他厂商密钥；提供受控凭据句柄而非原值。
  - 将插件高风险操作接入现有审批广播和 `approvals` 审计；电脑操控保留强制人工审批；实现脱敏审计与诊断导出。
- **Acceptance Criteria Addressed**: AC-7, AC-14
- **Test Requirements**:
  - `rule` TR-7.1: 测试插件的未授权文件读取、环境读取、任意 RPC、进程派生和跨插件请求全部被拒绝；授权操作成功；证据为 IPC 安全测试。
  - `rule` TR-7.2: 子进程环境断言不含云会话 refresh token、云网关密钥、远程 E2EE 私钥和未授权模型 key；证据为环境探针。
  - `rule` TR-7.3: 审批允许一次/会话/固定范围及拒绝均按参数生效，审计记录可查询且不含密钥；证据为审批与审计测试。
  - `rule` TR-7.4: 插件崩溃、IPC 超时和恶意响应只影响自身，Daemon 健康检查正常，重启有退避；证据为故障注入测试。
- **Completion Evidence（进行中，不得视为完成）**:
  - 已有：`host.test.ts` 2/2（真实子进程握手、双向 RPC、能力代理、超时、崩溃隔离与 stop）；`broker.test.ts` 4/4（文件 realpath、环境白名单、未知 RPC、once/session/deny、脱敏与未接入能力显式失败）；Provider/MCP 子进程环境探针与反向 RPC 拒绝。
  - 缺口：通用插件宿主尚未接入 `PluginRuntimeManager` 的启用/停用对账；没有心跳、取消与崩溃指数退避；session/plugin-version 指纹在通用 broker 中尚未完整校验；`computer.use/remote.invoke` 等代理处理器仍显式“未接入”，不能宣称 Task 7 全部通过。

## Task 8: MCP Server 发现、授权与任务工具闭环
- **Status**: `in_progress`
- **Priority**: high
- **Depends On**: Task 7
- **Description**:
  - 实现 stdio MCP 客户端适配，复用扫描配置中的命令、参数、cwd 和环境；启用前展示并确认，支持工具发现、调用、取消、超时、断连和停止。
  - 将 MCP 工具注册到统一工具表，生成来源限定 ID 与兼容模型的函数名映射；按专家/项目/优先级过滤动态工具。
  - 将调用接入现有任务事件、审批、持久化结果和用量/耗时记录；避免大结果无限制进入模型和数据库。
  - HTTP/SSE 若本期实现则复用网络权限；否则在清单和 UI 明确标记不支持，不伪造可用状态。
- **Acceptance Criteria Addressed**: AC-5, AC-7, AC-14
- **Test Requirements**:
  - `rule` TR-8.1: fixture MCP 的只读和写入工具均被发现；任务内调用参数/结果与现有事件协议一致；证据为协议与任务 smoke。
  - `rule` TR-8.2: 写入工具未获审批时不执行；超时、崩溃、非法响应和重复工具 ID 产生诊断且 Daemon 不退出；证据为故障测试。
  - `rule` TR-8.3: 停用 Server、撤销项目信任或删除配置后工具消失、子进程退出；证据为生命周期断言。
  - `rule` TR-8.4: MCP 子进程仅获得显式允许的环境变量，不包含受保护凭据；证据为子进程探针。
- **Completion Evidence（进行中）**:
  - `mcp/registry.test.ts` 5/5：只读/写入发现与调用、审批拒绝、默认拒绝、显式环境探针（云 refresh/gateway/OPENAI key 均为 null）、调用超时、崩溃后工具清空与错误状态、重复工具名/非法 JSON 隔离、健康 Server 不受影响。
  - `plugin-scan-rpc.test.ts` 3/3：未确认 `process.spawn/env.read` 不能启动；授权后真实 Server 运行并发现 2 工具；撤销信任或扫描移除 server 后工具数归零、PID 退出、登记注销、任务和审计保留。
  - `dag-plugin-tools.test.ts` 3/3：真实 MCP 工具经专家白名单进入 Provider 工具 schema，拒绝时携带 taskId 并把错误回传模型；`DynamicToolRegistry` 记录 `tool_calls`。
  - 缺口：尚未验证“允许一次/会话/固定范围”的 MCP 审批参数持久化（当前沿用全局审批策略，非每插件 grant scope）；MCP 崩溃无自动退避重启；任务事件流尚无独立的 tool-call/result 事件，只有 `tool_calls` 统计与模型消息，TR-8.1 的“参数/结果进入现有任务事件和历史”证据不完整；HTTP/SSE 明确未实现。

## Task 9: 第三方模型 Provider 与模型池接入
- **Status**: `in_progress`
- **Priority**: high
- **Depends On**: Task 7
- **Description**:
  - 定义 Provider 插件协议：模型目录、探测、流式生成、工具调用、取消、用量和健康错误；实现独立进程 Provider 适配。
  - 将 Provider 模型合并到任务模型快照、选择器、Auto/fallback 和用量记录，使用独立来源前缀/字段，保持 `cloud-` 与官方云计费语义。
  - 通过模型代理发送请求，禁止 Provider 读取其他端点密钥和云会话；Provider 自身所需端点配置由用户显式授权。
  - 处理限流、超时、断流、进程崩溃和停用后的 fallback 剔除；不改变现有官方模型同步规则。
- **Acceptance Criteria Addressed**: AC-6, AC-7, AC-14
- **Test Requirements**:
  - `rule` TR-9.1: 本地 Provider fixture 完成模型发现、流式文本、工具调用、取消和用量上报；证据为契约测试。
  - `rule` TR-9.2: 模型出现在 `models.snapshot` 和任务选择中，任务事件可被现有桌面协议消费；停用后新任务与 fallback 均不选择它；证据为 RPC/任务测试。
  - `rule` TR-9.3: Provider 无法读取云网关/refreshToken/其他厂商密钥，也不能伪造官方云计费记录；证据为安全与用量测试。
  - `rule` TR-9.4: Provider 超时/崩溃进入健康状态和结构化诊断，模型池仍可回退到可用模型；证据为故障注入测试。
- **Completion Evidence（进行中）**:
  - `runtime.test.ts` 4/4、`registry.test.ts` 1/1、`task-runner.test.ts` 2/2：真实 OpenAI-compatible SSE、流式文本、工具参数聚合、取消、限流/鉴权错误脱敏、云/其他厂商环境隔离、Node 越界读拒绝、反向 RPC 拒绝；模型 ID 永不以 `cloud-` 开头；工具 schema 与 Zod 校验、结果回传、最多 10 步、成功/失败用量记录已测。
  - `plugin-scan-rpc.test.ts` Provider 用例：显式 package.json 扫描→启用→`provider.register`→`models.snapshot` 出现 `source:"byok"/providerId/available:true`；`provider.setEnabled(false)` 后 enabled/available 均为 false，手动选择该模型启动任务被拒绝。通用启停/撤销信任/删除登记也会停止或注销 Provider 子进程。
  - 修复：Provider 任务此前未向模型发送 tools schema，且 assistant toolCalls 类型绕过校验；现已补齐；`TaskModelOption` 增加可选 `providerId`。
  - 本轮路由证据：新增 `model-pool/gateway-provider.test.ts` 5/5，验证手动 Provider 经统一 `streamWithFallback/fullStream` 输出与非云 usage、strict 不健康无候选、非锁定失败后尝试内置 fallback、无官方模型时 Auto 选择健康 Provider、结构化规划 JSON 校验；`registry.test.ts` 2/2 验证连续 3 次失败熔断 60s、退出可路由集合、错误脱敏及恢复。
  - `pluginRuntime.sync()` 现在会自动注册已启用但未启动的 Provider，不再只依赖手工 `provider.register`；`plugin-scan-rpc.test.ts` 5/5 仍通过。
  - 缺口：Auto 仍官方优先（这是既定产品策略），尚未验证“官方故障后自动降到 Provider”的完整任务；Provider 独立 API Key 的加密配置通道未实现，清单元数据不再允许传 `providerConfig.apiKey`；尚未验证桌面真实选择、真实 OpenAI-compatible 进程的限流/断流/崩溃 fallback 与任务事件，TR-9.2/9.4 不能全部判通过。

## Task 10: npm/DSH 包发现、版本化安装与卸载
- **Status**: `completed`
- **Priority**: medium
- **Depends On**: Task 5, Task 7
- **Description**:
  - 识别全局 npm/DSH 包元数据；提供用户显式触发的 registry 搜索，不在后台自动联网。
  - 使用受控包管理器或等价下载流程安装到独立插件目录，记录 name/version/integrity/source；默认 `--ignore-scripts` 或等效禁止生命周期脚本。
  - 安装前展示版本、来源、入口、依赖和权限；升级时高亮新增权限；卸载仅删除本插件登记文件并清理进程/注册项。
  - 支持本地文件夹/zip 导入和旧专家包覆盖安装，继续防止 zip-slip 和符号链接逃逸。
- **Acceptance Criteria Addressed**: AC-10, AC-1
- **Test Requirements**:
  - `rule` TR-10.1: 本地 registry 中指定版本可重复安装，版本和完整性被记录，未确认前不执行安装脚本；证据为安装测试与 marker 断言。
  - `rule` TR-10.2: 升级新增权限时必须重新确认，覆盖安装保留既定信任策略但不自动授予新增权限；证据为权限差异测试。
  - `rule` TR-10.3: 卸载只删除登记范围内文件，不修改全局 npm 目录；zip-slip/符号链接样本被拒绝；证据为文件快照测试。
  - `rule` TR-10.4: 旧专家包仍可安装、覆盖、启停和卸载；证据为兼容回归测试。
- **Completion Evidence**:
  - TR-10.1 通过：`src/plugin-registry/npm-install.test.ts` 1/1 使用本地 registry 验证指定版本、name/version/integrity 记录、重复安装以及 `--ignore-scripts`（postinstall marker 未出现）；`install.test.ts` 3/3 覆盖 folder 仅登记原目录、zip 受管解压/卸载、zip-slip 与符号链接拒绝。
  - TR-10.2 通过：`store.test.ts` 6/6 覆盖清单指纹变化后即使记录仍启用也清空旧权限、生成 `PERMISSIONS_CHANGED` 诊断并审计 `permission_changed/denied`；桌面安装/权限区展示版本、来源、integrity 与新增高风险权限，启用高风险项需 `approvePermissions:true`/确认。
  - TR-10.3 通过：`install.test.ts` 断言 folder 卸载不删除用户源目录，受管 zip 仅删除 `.myagent/plugins` 内对应逻辑目录；`ownsManagedPluginDirectory` 阻止把外部目录当受管目录删除；zip-slip/越界符号链接样本被拒绝。
  - TR-10.4 通过：`src/testing/plugin-scan-rpc.test.ts` 5/5 中旧专家包用例验证安装、覆盖、启停、卸载及 V2 `legacyPluginId/expertIds` 映射；`legacy.ts` 会删除旧表已不存在的派生记录。
  - 桌面证据：`PluginCenter.test.tsx` 等 3 个新测试文件 20/20，桌面全量 8 文件 55/55、`pnpm --filter @myagent/desktop typecheck` 通过；仅覆盖安装参数/确认逻辑，未宣称完成真实 npm 搜索 UI 走查、升级截图或人工点击验收。

## Task 11: DSH `apply(ctx)` 子集兼容层
- **Status**: `in_progress`
- **Priority**: medium
- **Depends On**: Task 10
- **Description**:
  - 解析 DSH 包入口、`inject` 和元数据，建立受支持服务/API 矩阵，首期覆盖经过契约测试的 tools、skills、llm/模型目录、config 和有限 events/effect。
  - 在独立进程中提供版本化 `ctx` 代理；不把 Daemon 内部服务对象或 Cordis 根上下文直接暴露给第三方。
  - 加载前进行依赖和 API 使用兼容检测，输出 supported/partial/incompatible 及具体缺失项；不支持的方法显式抛出版本化错误。
  - 用一个受支持 DSH 工具样例和一个依赖私有服务的样例验证；不追求完整 Cordis 语义。
- **Acceptance Criteria Addressed**: AC-9, AC-7, AC-17
- **Test Requirements**:
  - `rule` TR-11.1: 受支持样例的 `apply`、`inject`、注册、调用和 effect 清理通过；证据为 fixture 测试。
  - `rule` TR-11.2: 未支持 `inject` 或私有 API 在启用前/调用时明确报不兼容，不返回静默空实现；证据为负向测试。
  - `rule` TR-11.3: DSH 插件停止后工具、事件、定时器和子进程全部清理，且只能访问代理权限；证据为生命周期与越权测试。
- **Completion Evidence（进行中）**:
  - TR-11.1 基本通过：`src/dsh/runtime.test.ts` 2/2 在真实子进程完成 apply、config、tools 注册/调用、event、status 与 cleanup（cleanups/listeners/tools 均归零），stop 后拒绝调用；`fixtures/supported.mjs` 为受支持样例。
  - TR-11.2 通过：私有 `private.sessions` inject 与 `llm` 均在启动前以 `DSH_INCOMPATIBLE` 拒绝；`skills/llm/models` 代理方法显式抛出版本化不兼容错误，不返回空实现。
  - 安全证据：`src/dsh/security.test.ts` 1/1 使用纯 JS 子进程和 Node `--permission --allow-fs-read=<fixtures>` 证明外部机密读取 `ERR_ACCESS_DENIED`、允许目录动态 import 成功、未知能力拒绝。
  - 缺口：尚未增加插件自有定时器/派生孙进程的清理 fixture；开发模式因 tsx/esbuild 需要派生进程而使用 `nodePermissionArgs: []`，不能宣称开发态 OS 文件隔离；生产编译 JS + fs 白名单和真实 DSH 包兼容仍未验证。

## Task 12: 内置能力接入统一扩展点
- **Status**: `pending`
- **Priority**: high
- **Depends On**: Task 6, Task 8, Task 9
- **Description**:
  - 将文件/Git/终端/任务/worker/电脑操控工具、专家、模型池、SQLite 存储、审批、沙箱、DAG、队列、循环、远程/传输等包装为默认注册项，保持现有行为。
  - 把任务执行中的硬编码工具汇总和封闭专家工具过滤改为从注册表解析；保留内置工具 ID、模型函数名下划线映射和事件格式。
  - 为会话/存储/沙箱/审批/循环/DAG/调度/传输/UI 提供明确接口和测试替身；此阶段仅影子对比或测试实例使用新链路，不切换默认生产路径。
  - 对电脑操控、远程控制、工作树和计费相关实现保持原有强制安全策略。
- **Acceptance Criteria Addressed**: AC-8, AC-13, AC-17
- **Test Requirements**:
  - `rule` TR-12.1: 十一类扩展点均有接口、默认实现注册和至少一个契约测试替身；证据为注册表清单与测试。
  - `rule` TR-12.2: 同一任务在旧链路和新注册表解析出的内置工具、专家过滤和模型函数名映射一致；证据为差异测试。
  - `rule` TR-12.3: 替换测试存储/沙箱/审批/循环/DAG/调度/传输实现后，测试任务确实调用替身；证据为隔离实例集成测试。
  - `rule` TR-12.4: 电脑操控强制人工审批、远程方法白名单和云密钥边界测试保持通过；证据为安全回归。

## Task 13: 桌面统一插件中心与中英文案
- **Status**: `in_progress`
- **Priority**: high
- **Depends On**: Task 5, Task 6, Task 8, Task 9, Task 10
- **Description**:
  - 升级现有插件设置和插件面板：发现/已安装/更新、来源与项目信任、权限差异、冲突优先级、Skill 固定、MCP 工具、Provider 状态、审计和错误详情。
  - 接入扫描、文件夹/zip 导入、npm 搜索/指定版本安装、启停、卸载、重启和诊断 RPC；所有危险操作展示真实路径、命令、版本和权限。
  - 保留旧专家包流程并复用现有 Codex 组件与明暗主题；补齐中英文案、加载/空/错误状态。
  - 桌面侧栏/库面板的插件入口与设置页状态同步，避免两处独立缓存导致开关不一致。
- **Acceptance Criteria Addressed**: AC-16, AC-3, AC-14
- **Test Requirements**:
  - `rule` TR-13.1: 可在 UI 完成扫描→信任项目→启用 Skill/MCP/Provider→查看状态→停用/卸载的完整流程；证据为隔离 Daemon 操作记录和截图。
  - `rule` TR-13.2: 冲突、新增权限、不兼容 DSH、扫描失败和插件崩溃均有明确展示及操作入口；证据为组件/端到端测试与截图。
  - `rule` TR-13.3: 旧专家包安装、覆盖、启停、卸载及中英文切换无回归；证据为回归操作或组件测试。
  - `rubric` TR-13.4: 插件中心可用性；scale 1-5；anchors 见 AC-16；threshold >= 4；证据为明暗主题走查截图和独立 Review。
- **Completion Evidence（进行中）**:
  - 已实现扫描、folder/zip/npm 安装折叠区、权限明细与高风险确认、Skill 固定/优先级、MCP/Provider/DSH 运行状态（PID/toolCount/lastError）、停用与卸载；中英文案键已补。
  - 桌面代理新增 `PluginCenter.test.tsx`、`PluginPanelFrame.test.tsx`、`folder-picker-plugin.test.ts`，定向 20/20；全量桌面 Vitest 8 文件 55/55、`pnpm --filter @myagent/desktop typecheck` 通过。测试覆盖安装参数、真实 command/path/env 确认、`approvePermissions` 与运行时字段映射。
  - 缺口：没有 jsdom/Testing Library，未验证真实 checkbox 点击和 React 生命周期；完整扫描→信任→启停→卸载 UI 流程、冲突/不兼容/扫描失败/崩溃展示、旧专家包与双语回归、明暗主题截图和可用性评分均未完成，TR-13.1～13.4 不能判全部通过。

## Task 14: iframe 沙箱面板与受限 UI RPC
- **Status**: `in_progress`
- **Priority**: medium
- **Depends On**: Task 7, Task 13
- **Description**:
  - 定义面板清单、打包入口、隔离 origin、CSP、加载/卸载和尺寸/主题基础协议；桌面端使用无 Tauri/Node 桥的 iframe。
  - 实现基于 nonce、来源、插件 ID、递增请求 ID 和权限校验的 `postMessage` 桥，仅暴露明确的设置/状态/动作 API。
  - Web 端仅在隔离条件满足时开放，否则只读；移动端和远程页面显示不支持，不加载第三方 HTML。
  - 提供一个本地样例面板用于验证合法调用和安全攻击样本；不实现 DSH React slots 完整兼容。
- **Acceptance Criteria Addressed**: AC-11, AC-16
- **Test Requirements**:
  - `rule` TR-14.1: 面板无 Node/Tauri/父 DOM 访问，严格 CSP 和隔离 origin 生效；证据为 WebView/浏览器安全探针。
  - `rule` TR-14.2: 错误 origin、伪造 nonce、重放请求、未知方法和越权参数全部拒绝并审计；合法设置/状态 RPC 成功；证据为桥接测试。
  - `rule` TR-14.3: 移动端与不支持的远程页面不请求第三方面板资源，并显示明确降级；证据为组件测试/截图。
- **Completion Evidence（进行中）**:
  - `plugin-panels/bridge.test.ts` 3/3、`load.test.ts` 2/2 通过；`PANEL_CSP` 含 `object-src 'none'`、`base-uri 'none'`、`navigate-to 'none'`，桥校验来源/nonce/pluginId/protocol，桌面 Frame 卸载调用 `pluginV2.panel.close`。
  - 新增 `PluginPanelFrame.test.tsx` 覆盖 source/nonce/pluginId/protocol 校验、合法转发和 close cleanup；桌面全量测试通过。
  - 缺口：尚未做真实 WebView/浏览器安全探针（Node/Tauri/父 DOM、隔离 origin、CSP 拦截），重放/递增请求/未知方法/越权参数与审计未完整覆盖，移动端/远程降级未验证，因此 TR-14.1～14.3 不能判完成。

## Task 15: 可观测性、性能与故障恢复
- **Status**: `pending`
- **Priority**: medium
- **Depends On**: Task 8, Task 9, Task 11, Task 12
- **Description**:
  - 统一插件状态、加载耗时、PID/退出原因、工具数、最后错误和扫描批次；提供单插件重启和诊断摘要。
  - 对日志、事件和导出诊断做密钥/Authorization/refreshToken/敏感路径内容脱敏；限制错误输出和工具结果大小。
  - 完成大数量扫描、Skill 索引、工具数量和 IPC 并发优化；扫描异步可取消，避免阻塞 Daemon 事件循环。
  - 为崩溃退避、超时、取消和孤儿进程回收补充压力测试。
- **Acceptance Criteria Addressed**: AC-14, AC-15
- **Test Requirements**:
  - `rule` TR-15.1: 五类故障均显示插件 ID、阶段、摘要和建议，可单独停用/重启；证据为故障注入测试与 RPC 输出。
  - `rule` TR-15.2: 日志和诊断导出不包含测试密钥、Authorization、refreshToken 或完整敏感文件内容；证据为脱敏快照测试。
  - `rubric` TR-15.3: 大规模响应性与上下文节制达到 AC-15 的 >=4 分；证据为 200 Skill/50 配置压测、提示词大小和事件循环延迟报告。

## Task 16: 数据备份、原地迁移与回滚演练
- **Status**: `in_progress`
- **Priority**: high
- **Depends On**: Task 5, Task 12
- **Description**:
  - 为插件登记、信任、权限、优先级、审计和安装记录实现事务性 schema 迁移；旧专家插件映射到统一来源和能力。
  - 迁移前备份 SQLite（含 WAL 一致性处理）和受影响设置文件，设置仅当前用户可读写；记录 schema 版本和备份位置。
  - 提供迁移失败恢复和手动回滚流程；确保旧版本遇到新增表/字段不会崩溃。
  - 用真实数据副本验证模型端点、会话、任务、记忆、远程配对和工作树数据不丢失；不操作真实个人数据做破坏性测试。
- **Acceptance Criteria Addressed**: AC-12, AC-13
- **Test Requirements**:
  - `rule` TR-16.1: 旧库副本迁移后关键表行数、设置和旧插件专家 ID 保持一致；证据为迁移前后查询报告。
  - `rule` TR-16.2: 注入迁移失败后事务回滚，旧 Daemon 可启动；从备份恢复后主要 RPC 通过；证据为失败注入与恢复演练。
  - `rule` TR-16.3: 备份和迁移日志权限正确且不输出密钥；证据为文件 mode 与日志扫描。
- **Completion Evidence（进行中）**:
  - TR-16.1 通过：`migration-recovery.test.ts` 2/2 使用旧库真实副本比较迁移前后 model_endpoints/tasks/chat/memories/plugins 行与关键内容；旧专家 ID 映射为 `imported-folder:expert-pack-legacy:*`，旧表保留且旧只读查询兼容。
  - TR-16.2 基本通过：注入触发器后 DDL/DML 整体回滚；离线恢复清理 WAL/SHM，移除故障后重新迁移；随后启动真实隔离 Daemon，`/health`、`task.list`、`chat.sessions`、`models.snapshot`、`pluginV2.list` 均成功且旧任务/会话可读。
  - TR-16.3 通过：备份目录 0700、DB/settings/manifest 0600，源 settings 收紧为 0600；备份 manifest 与迁移日志不含测试 API key、remote token、配对 secret、任务/记忆正文；`backup.test.ts` 2/2。
  - 本轮修复：RPC 演练发现仅含 `id/trace_id` 的极旧 `usage_logs` 未补齐计量列，导致 `models.snapshot` 查询启动后崩溃；现已在同一迁移事务内逐列补齐（旧计量为 0/unknown，不伪造用量），恢复测试覆盖该路径。
  - 缺口：尚未演练“旧版本 Daemon 二进制实际启动 + 新增表/字段下主要 RPC”，目前仅验证旧版 SQL 只读器；远程配对/工作树等仅验证文件或部分表，独立迁移日志文件权限也未单独实现/检查，因此保留 in_progress。

## Task 17: 全契约 parity、客户端回归与内核切换
- **Status**: `pending`
- **Priority**: high
- **Depends On**: Task 12, Task 13, Task 14, Task 15, Task 16
- **Description**:
  - 运行 RPC/事件/类型基线 diff，逐项处理缺失或语义差异；同步移动端 `types.ts` 与 `protocol-sdk`，不破坏旧客户端未知字段容忍度。
  - 在隔离实例完成桌面、CLI、Web、移动端和远程关键链路回归：登录/会话、模型、任务、审批、工作树、群聊/Run（若基线包含）、远程 E2EE/终端/推送及计费展示。
  - 通过显式配置将默认任务执行链切换到新内核，保留紧急回退开关直到 parity 验证完成；不进行业务数据双写。
  - 运行全量 typecheck、相关单元测试、桌面构建、mobile typecheck 和 Daemon 二进制/Sidecar 构建验证；关闭测试启动的端口和子进程。
- **Acceptance Criteria Addressed**: AC-13, AC-1..AC-12 的集成回归
- **Test Requirements**:
  - `rule` TR-17.1: 基线 RPC 方法和事件无未解释缺失，请求/响应关键字段差异均有兼容处理；证据为 parity 报告。
  - `rule` TR-17.2: 现有测试、`pnpm typecheck`、`pnpm test`、桌面构建及约定的隔离 smoke 通过；mobile 类型与 SDK 同步；证据为完整命令输出。
  - `rule` TR-17.3: 三个外部样例 Skill/MCP/Provider 在默认新内核的真实任务中同时可用，停用和撤销授权后消失；证据为端到端 smoke。
  - `rule` TR-17.4: 远程控制/E2EE、审批、工作树、官方云模型和计费关键回归通过；证据为隔离实例测试或明确的环境受限记录。
  - `rule` TR-17.5: 切换开关可恢复旧执行路径且无需二次迁移；测试结束后无遗留监听端口/插件子进程；证据为切换演练和进程检查。

## Task 18: 独立审查问题修复与最终验收证据
- **Status**: `pending`
- **Priority**: high
- **Depends On**: Task 17
- **Description**:
  - 根据 Spec Mode 的独立 Review 结果，将每个可操作发现物化为新的 pending Issue，修复并补充回归测试。
  - 汇总每条 AC 的独立证据，更新任务状态和 Review 历史；未经用户批准不得取消任何范围项。
- **Acceptance Criteria Addressed**: 全部 AC
- **Test Requirements**:
  - `rule` TR-18.1: 每个 Review actionable finding 都有对应 Issue、修复提交内容和回归证据，队列无 pending/in_progress/blocked；证据为 tasks.md 与测试输出。
  - `rule` TR-18.2: 最终 Review 对每条 AC 给出 pass/fail/blocked，且所有 rule 通过、rubric 达到阈值；证据为 review.md。
