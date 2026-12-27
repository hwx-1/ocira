# AI 运行时分析与重构

本文以一次模型请求为单位，追踪从用户输入、任务规划、工具执行到最终答复的过程。入口和数据库结构见 [ARCHITECTURE.md](ARCHITECTURE.md)。本次改动集中在守护进程，沿用客户端 RPC、事件格式、模型适配器和 SQLite 索引。

## 一轮任务如何执行

```mermaid
flowchart TD
  T[项目任务] --> P[读取本轮意图和授权范围]
  P --> D[生成或载入计划并校验依赖]
  D --> A[按需审批并准备工作区]
  A --> S[调度可执行节点]
  S --> N[专家节点]
  N --> W[临时 Agent 认领子任务]
  W --> R[按认领内容查询项目记忆]
  N --> L[共享 Agent 执行循环]
  R --> L
  L --> G[选择物理模型并计算本步预算]
  C[私聊或群聊] --> B[取得角色和授权范围内的资料]
  B --> G
  G --> M[模型请求]
  M --> X[任务工具调用与回执]
  X --> L
  M --> E[节点输出与验证]
  E --> S
  E --> F[汇总交付或等待输入]
```

普通对话与群讨论有各自的消息历史和输出处理，图中的节点调度与结算只适用于项目任务。私聊从 [chat-context.ts](transport/context/chat-context.ts) 进入，群讨论从 [group-context.ts](transport/context/group-context.ts) 进入，项目任务从 [dag-engine.ts](orchestrator/dag-engine.ts) 进入。工作流通过 [services.ts](orchestrator/workflow/services.ts) 访问进程内服务，便于测试时替换存储、模型和插件。

## 七个模块的故障点和改动

| 模块 | 分析发现 | 现在的处理 |
| --- | --- | --- |
| Agent | 主执行器和临时 Agent 分别维护路由、纠错次数和回执恢复，异常分支容易产生差异 | [AgentContinuation](orchestrator/agent/continuation.ts) 按节点或认领任务隔离状态。续跑沿用上一次实际路由，检查同一步的调用 ID 和工具名 |
| Workflow | 工具准备失败可能跳过节点收尾。补充验证另算写权限，普通文本访谈可能缺少可提交的问题 | [node-runner.ts](orchestrator/workflow/node-runner.ts) 统一执行和补充验证入口。[questions.ts](orchestrator/workflow/questions.ts) 与 [settlement.ts](orchestrator/workflow/settlement.ts) 依据可回答的问题结算 |
| RAG | 旧记忆若与问题没有共同词汇，会在候选截断前丢失。只检查文件名也会漏掉正文 | [vectors.ts](memory/storage/vectors.ts) 和 [search.ts](memory/search.ts) 分别检索语义和词法命中。[hybrid.ts](rag/hybrid.ts) 对文件片段与技能做本地混合评分 |
| MCP | 连续翻页使旧工具留在上下文中。等待审批时用户可能已切换页面 | [tool-pages.ts](mcp/tool-pages.ts) 管理每个节点的活动页。[bot-session.ts](mcp/bot-session.ts) 在审批前后确认权限、页面和服务仍有效 |
| Skills | 小窗口容易只容纳目录前部，显式技能还会带入完整工具定义 | [relevance.ts](skills/relevance.ts) 对已授权的目录排序。普通任务保留用户显式选择的技能正文，按需加载工具 |
| Memory | 查询完成后到模型发送前，用户可能已关闭记忆。多个入口的复核时机不一致 | [turn.ts](rag/turn.ts) 确定本轮可读取的资料和复核函数，[sources.ts](memory/sources.ts) 将排序结果编码为规则与证据 |
| Context | 每个记忆范围重复包装 JSON，先到的资料可能耗尽预算 | [memory-block.ts](context/memory-block.ts) 按范围轮流加入整条记录。[step-budget.ts](context/step-budget.ts) 在异步压缩前后复核授权 |

## 运行时的职责与生命周期

| 生命周期 | 状态归属 | 调用方可以做什么 |
| --- | --- | --- |
| 一轮用户请求 | [createTurnRetrieval](rag/turn.ts) 持有资料范围和本轮快照，[ToolPolicy](orchestrator/tool-policy.ts) 持有权限上限 | 规划读取规则和证据。执行节点按需读取同一轮的技能目录。临时 Agent 只能使用项目查询函数 |
| 一个执行节点或一次认领 | [createToolSession](orchestrator/tool-session.ts) 管理工具目录、动态发现、写入范围与沙箱 | 工具选择器可以调整下一步向模型展示的工具。MCP 发现结果与已有工具重名时停止组装 |
| 一次模型执行 | [runAgent](orchestrator/agent/runtime.ts) 持有消息、路由、纠错预算、续写次数和用量 | [主节点](orchestrator/agent/execution.ts) 绑定用户问题和桌面输出，[子任务](orchestrator/workflow/subagent.ts) 绑定任务板进度、追加指令签收和下级任务等待 |
| 一段模型流 | [AgentStream](orchestrator/agent/stream.ts) 逐条解析，[StreamContinuationCapture](orchestrator/stream-continuation.ts) 按步骤收集正文、调用和结果 | [nodeReporter](orchestrator/agent/node-reporter.ts) 合并界面输出。背景命令的验证信息可跨段保留，单次调用 ID 只在其所属步骤内有效 |
| 一轮工作流结束 | [checkDelivery](orchestrator/workflow/delivery.ts) 核对交付，[settleWorkflow](orchestrator/workflow/settlement.ts) 保存并发布结果 | 验证时允许一次有证据支持的补做。补做完成后重新检查整个依赖图，用户问题、失败和完成共用一次最终发布 |

**模型循环。** 两个入口都向执行器传入本次模型请求、工具会话和事件接收函数。工具回执齐全时沿用原消息继续。若上游仅返回 `tool_calls` 结束标记，本段没有调用、正文或未配对回执，且能观测工具事件，则在原路由上允许一次纯文本收尾。此时关闭静态和动态工具及写权限。再次收到空调用信号或无法确认是否发生过操作时，按中断处理。长度截断最多续写三次，只有开场白的主节点最多提醒一次。主节点用尽工具预算后，汇总请求关闭工具目录、动态工具获取和 CLI 写权限。子任务达到自己的执行上限后停止。工作流的补充验证会复用当前工具会话，并开启独立的模型执行。

**资料读取。** 任务、私聊、群聊和临时认领都通过相同的范围判断。SQL 查询保留原始输入接口。Bot 主题与技能目录共用解析后的检索词。每次组装上下文返回独立数组，避免一个节点增加的角色资料进入其他节点。插件目录在本轮首次需要时加载，插件启用状态仍在实际装入上下文时复核。新安装的技能在下一轮重新枚举。

**编辑和撤回。** [任务轮次校验](transport/tasks/task-turn-target.ts) 在模型路由、停止当前任务等异步准备完成后，在同一 SQLite 事务内重新核对目标轮次、事件边界、协作归属和等待队列，再应用改写。协作任务仍受数据库层限制。

## 执行与权限

1. [turn-context.ts](orchestrator/workflow/turn-context.ts) 优先使用本轮原始输入，按持久项目根目录检索。计划获准后若创建了独立工作树，会重新读取实际工作树的项目指引。工作树路径不会替代记忆归属。
2. [prepare.ts](orchestrator/workflow/prepare.ts) 校验依赖和写入范围。[tool-policy.ts](orchestrator/tool-policy.ts) 从用户输入取得只读、禁止终端和禁止委派限制。专家能力、工作区范围和审批继续独立生效。模型给下级的任务描述不能放宽这些约束。
3. [tool-session.ts](orchestrator/tool-session.ts) 每步从已授权的工具中筛选。父任务收紧限制后，现有认领任务下一步同步受限。子任务自己的追加限制不影响同级任务。禁止继续派发时仍能查询、等待和回收已创建的工作。
4. CLI 在进程内自行驱动工具。创建节点或接手子任务时记录沙箱状态，后续请求检查当前状态，发现只读后保持只读。已发出的模型请求和正在执行的命令无法靠更新工具清单撤回。
5. [stream-continuation.ts](orchestrator/stream-continuation.ts) 保留已收到的真实回执。参数错误导致部分调用没有结果时，只给缺失项补充未执行标记。出现重复 ID、孤立结果或工具名错配时停止自动纠错。常规结束缺少回执按中断处理。
6. 明确进入访谈流程后，优先消费结构化 `user.ask`。仅有可见文本时，识别问句或明确的确认请求，按协议校验后生成一个自由回答项。普通输出中的问号不会触发等待。问题绑定任务轮次，队列消息留待用户实际回答后执行，工具审批仍单独处理。

## 检索、资料范围与模型预算

| 场景 | 可检索的记忆 | 边界 |
| --- | --- | --- |
| 本机私聊、私人任务 | 已绑定项目、当前 Bot 和允许读取的全局记忆 | 同时受全局开关和会话授权约束 |
| 群讨论、群内单聊、群任务 | 群项目记忆 | 群角色与交接资料单独组装，不注入私人 Bot 文件记忆 |
| 工作节点、临时认领任务 | 对应项目记忆 | 临时 Agent 按认领标题和指令重新检索，不复制父级私聊、附件或私人技能 |
| 不可信事件、远程聊天 | 不召回本机私人记忆 | 保留入口已有的项目和工具授权规则 |

**查询。** 在授权范围内独立执行两路检索。两路对超过 3,000 个 UTF-16 代码单元的输入都保留开头 1,800 和末尾 1,200，中间独有的信息可能丢失。

- 词法通道使用 NFKC 规范化、小写、相邻字对、路径和诊断信号。最多使用 96 个特征，短输入另有精确匹配键。按范围和散列键直接查找倒排表，每个特征最多取 256 个 ID，合计最多 4,096 个。极常见的词可能只覆盖一部分记录，向量和近期候选独立参与合并。显式项目规则和全局回复偏好有独立的查询。
- 向量通道使用 [Blink multilingual 64M int8](https://huggingface.co/minishlab/blink-multilingual-64M-int8/tree/6221f95907a4522e78e9e7663ec65bf86edcffa7) 和 [Model2Vec](https://github.com/MinishLab/model2vec) 的池化方式。分词先匹配词表中的中日文扩展词，再执行基础 WordPiece。读取 int8 权重，求和并做 L2 归一化，得到 256 维向量。推理全程在本机完成。入选的记忆文本仍按当前会话授权进入生成模型的上下文。
- 每个范围按置顶、手工、自动三类分别保留各通道候选中得分最高的 32 条。低于 0.42 的相似度不计分。达到阈值时，在词法得分上加 `4 + 20 × (相似度 − 0.42)`。合并命中和近期候选后按 ID 去重，继续执行置顶、来源、冲突和预算规则。有查询词或诊断信号时，近期手工事实也需命中才能进入上下文，置顶和明确的回复偏好保留独立优先级。

**批量构建。** [分区树](memory/storage/vector-tree.ts) 按范围及置顶、手工、自动类别分别建树。每个内部节点最多 16 个子节点，叶子最多 64 条。新增的自动记忆使用按毫秒排序的 UUIDv7，减少原文、向量和倒排索引的随机写入。存量 ID 不变。每批固定各子树的归一化中心，按点积把新增向量分组后递归写入。超过容量时用[二分球面聚类](rag/partitions.ts)沿两个中心的差向量划分，可一次产生多个兄弟节点。未溢出的叶子直接追加量化数据，只有拆分、缺块和修复才会读回该叶的原向量。每批最多 16,384 条，256 维 Float32 向量本身占 16 MiB。大批量入库时临时将 SQLite 页缓存目标提高到至少 128 MiB，在成功或失败后恢复原设置，保持原事务边界。

**查询成本。** 每类不超过 512 条时精确检索。更大规模下，最多探测 `min(1280, ceil(1.28√N), ceil(N/64)−1)` 个叶子，其中 N 是本类别向量数。内部层最多保留 384 个分支。每个叶子的[紧凑块](rag/vector-block.ts)以每条向量独立的缩放系数和 256 个有符号字节做粗排。最多读取 81,920 个量化向量。写入时与叶中心相似度低于 0.55 的记录另有索引，查询时优先纳入最偏离中心的 32 条，以补充罕见主题。去重后每类最多读取 128 个原向量精排，再执行 0.42 阈值和前 32 条限制。缺失或长度错误的块回查该叶原向量。分区、量化和候选截断都可能漏召回，粗排得分不会进入最终排名。

**索引生命周期。** `memory_search_rows` 一次写入关键词版本、模型版本及小端 Float32 数据。敏感内容没有向量。`memory_vector_state` 记录各范围的版本，`memory_vector_nodes` 保存分区，`memory_vector_entries` 连接记忆与叶子。`memory_vector_blocks` 和 `memory_vector_outliers` 随叶子失效或删除。写入与原文共用事务。删除和归档移除向量引用并修正受影响分支。叶子为空的引用组成带部分索引的待处理队列。日常读取只检查版本和待处理项。首次升级到 `ivf2` 或更换模型时按范围分批同步补建，复用同版本的有效向量。首次查询可能耗时更久。切换分词或池化实现需更新 `rag/model.ts` 的版本，修改树格式需更新 `vectors.ts` 的索引版本。Bot 文件和技能查询只在当轮计算相似度，不向 SQLite 写入文件向量。

**模型交付。** 开发、构建和测试脚本先运行 [prepare-rag-model.mjs](../scripts/prepare-rag-model.mjs)。首次从固定版本下载模型和分词表，分别校验 SHA-256，组合后再次校验。[model.json](rag/model.json) 记录版本与校验值。离线构建可将 `OCIRA_RAG_MODEL_DIR` 设为含对应 `model.safetensors` 和 `tokenizer.json` 的目录。生成的 `packages/agent-daemon/models/blink.bin` 约 63 MiB，桌面打包时嵌入签名的守护进程。开发环境若模型缺失或校验失败，进程警告一次并保留词法检索。运行 `pnpm --filter @myagent/daemon rag:prepare` 后重启可恢复向量检索。

**Bot 主题。** [memory-recall.ts](system/bot/memory-recall.ts) 单次查看最多 256 个目录项，按文件名匹配排序后检查最多 24 个 Markdown 文件，总读取预算为 192 KiB。跳过链接、敏感内容和不可读文件。每个文件最多评估 160 个正文片段，长行按 240 字符窗口、200 字符步长处理。返回最多 4 个主题，每个摘录不超过 300 字符。两个片段放不下时保留最强命中。目录很大时，扫描范围外的内容可能没有机会参与排序。

**记忆和技能。** 显式置顶的项目规则与普通证据分开。可选结构化记忆合并相邻且范围不同的记录，预留冲突提醒，再按项目、Bot、全局的顺序逐轮尝试加入完整记录。保留各范围的计数。权限撤销时中止携带旧快照的后续请求。插件技能先筛可见性，再按置顶和相关度排序，同分保留原目录次序。装入时复核插件状态、指纹和置顶信息，资源文件仍由读取工具单独授权。

**实际窗口。** 每条物理路由先计算系统规则、用户消息、历史与实际工具定义的成本。可选资料最多占窗口的四分之一，同时受剩余 token、字符和字节限制。必选内容超限时保留预算错误，避免截断规则或工具回执。8K 联调曾观察到显式技能任务仅工具定义就约占 5,951 个估算 token，现由 [tool-profile.ts](orchestrator/tool-profile.ts) 提供按需选择，工具选择动作本身不执行工具。

**MCP。** 每个节点保留最近加载的两个服务，每个服务仅保留当前页，单页最多四项，便于跨服务读写。并发查询同一服务时，旧请求不能覆盖新的查询结果。翻页或淘汰会使旧页的待审批操作失效。普通任务下一步使用动态函数，固定工具集的聊天通过 `bot_mcp_call` 查当前页。[server-pool.ts](mcp/server-pool.ts) 在整批描述验证成功后发布工具 ID 和函数名索引，服务停止时释放归属。

## 回归验证

- [执行器](orchestrator/agent/runtime.test.ts)、[资料范围](rag/turn.test.ts) 和 [轮次事务](transport/tasks/task-turn-target.test.ts) 分别检查流重放、资料隔离和并发改写。
- [续跑与回执](orchestrator/agent/continuation.test.ts)、[工具限制](orchestrator/tool-policy.test.ts) 和 [节点执行](orchestrator/workflow/node-execution.test.ts) 覆盖路由切换、父子任务、沙箱、补充验证、访谈及失败结算。
- [数据库检索](db/memory-db.test.ts)、[本地检索](rag/retrieval.test.ts)、[技能目录](skills/catalog.test.ts) 和 [上下文预算](context/memory-budget.test.ts) 覆盖旧记忆召回、跨项目隔离、敏感文件、窗口不足与授权变化。
- [向量数值](rag/vector.test.ts) 对照参考实现并检查无共同词的跨语言检索。[向量存储](db/memory-vector.test.ts) 验证分批升级、作用域、重启复用、冲突、编辑、回滚与删除。模型联调通过真实任务请求检查旧记忆的召回与删除。
- [分区测试](db/memory-partitions.test.ts) 检查多层拆分、访问量、版本切换、回滚及分支清理。[性能基准](../scripts/benchmark-rag.mjs) 在临时库中运行 96 个查询。Recall@10 按精确检索达到阈值的前十条结果累计命中比例计算。前十不足时只计实际条目。精确基准单次流式遍历所有 Float32 向量，逐一计算每个问题的相似度，耗时是 96 个查询的总和。默认测从文本到混合索引的完整入库，另报向量和混合候选延迟。`--vectors` 仅从已持久化的真实向量重建，单列造数和重建耗时，省略词法通道。这些短句由固定种子和 24 类主题组合，结果不代表业务数据的语义正确率。可用 `--holdout` 单独评估 72 个未用于选择搜索范围的查询。对带 `--keep` 的已关闭临时库，把输出目录设为 `RAG_BENCH_REPLAY` 并保持文档数量及 `--vectors` 选项一致，可以在只读模式复测。
- [真实模型测试](../scripts/live-rag.mjs) 需要本机兼容 OpenAI 的生成服务。脚本隔离数据目录，写入跨语言目标、2,048 条干扰记忆和其他项目的记录。透传模型请求和响应，核对流式回答、会话历史、Agent 最终回答和删除后新会话。设置 `MYAGENT_SMOKE_SIDECAR` 可测试编译产物，默认启动 Node 源码。可对完整入库基准指定 `--keep`，再将输出的临时目录 `home` 设为 `RAG_LIVE_FIXTURE`。联调脚本复制该库，将一条自动记忆替换为跨语言目标并置于最近记录窗口外，断言同一作用域内禁用向量时无法召回，启用向量后无需重建即可命中。联调结束会清理副本，原基准库按 `--keep` 选项保留。
- [MCP 工具页](mcp/tool-pages.test.ts) 覆盖审批过程中翻页和乱序响应。[模块边界](testing/module-boundaries.test.ts) 检查纯逻辑加载时不会初始化数据库和在线服务。
- [模型联调脚本](../../../scripts/agent-model-smoke.mjs) 运行本地守护进程、SQLite、审批和真实文件读写，使用模拟上游检查三种协议、断线续跑及排队消息。该脚本无法评价线上模型的回答质量。

在仓库根目录使用与 SQLite 原生模块兼容的 Node 版本。本轮使用 Node 22，已安装依赖并构建协议包。在 macOS 上可用独立的规范化临时路径，避免系统路径别名影响工作区校验。

```sh
export TMPDIR="$(mktemp -d /private/tmp/ocira-ai.XXXXXX)"
pnpm --filter @myagent/daemon rag:prepare
(cd packages/agent-daemon && node_modules/.bin/tsc --noEmit && node_modules/.bin/vitest run --dir src --maxWorkers=4 --testTimeout=30000)
(cd packages/protocol-sdk && node_modules/.bin/tsc --noEmit && node_modules/.bin/vitest run --dir src)
node scripts/agent-model-smoke.mjs
pnpm --filter @myagent/daemon rag:bench 100000 --vectors
pnpm --filter @myagent/daemon rag:bench 1000000 --vectors
pnpm --filter @myagent/daemon rag:bench 100000
pnpm --filter @myagent/daemon rag:bench 1000000
RAG_LIVE_URL=http://127.0.0.1:8080/v1/chat/completions RAG_LIVE_MODEL=default_model pnpm --filter @myagent/daemon rag:live
```
