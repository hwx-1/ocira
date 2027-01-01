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

**查询。** 守护进程要求记忆功能开启，在授权范围内检索。记忆语义搜索默认关闭，开启 `personalization.memorySemanticSearch` 后才启用本地向量通道。两路对超过 3,000 个 UTF-16 代码单元的输入都保留开头 1,800 和末尾 1,200，中间独有的信息可能丢失。

- 词法通道使用 NFKC 规范化、小写、相邻字对、路径和诊断信号。查询最多使用 96 个特征，短输入另有精确匹配键。[倒排表](memory/storage/postings.ts)按作用域为每个词条保存完整 SHA-256 摘要。每 32 个相邻文档用一段位图表示该词条的命中位置，倒序读取足够的 ID 即停止。文档保存反向词条列表，删除时只清理相关位和已空的段、词条。文档和词条用显式整数主键关联，执行 `VACUUM` 后仍有效。每个特征合并新旧索引后最多取 256 个 ID，合计最多 4,096 个。极常见的词可能只覆盖部分记忆，向量和近期候选独立参与合并。显式项目规则和全局回复偏好有独立的查询。
- 向量通道使用 [Blink multilingual 64M int8](https://huggingface.co/minishlab/blink-multilingual-64M-int8/tree/6221f95907a4522e78e9e7663ec65bf86edcffa7) 和 [Model2Vec](https://github.com/MinishLab/model2vec) 的池化方式。分词先匹配词表中的中日文扩展词，再执行基础 WordPiece。读取 int8 权重，求和并做 L2 归一化，得到 256 维向量。推理全程在本机完成。入选的记忆文本仍按当前会话授权进入生成模型的上下文。
- 每个范围按置顶、手工、自动三类分别保留各通道候选中得分最高的 32 条。原始相似度达到 0.42 时，在词法得分上加 `4 + 20 × (相似度 − 0.42)`。[短文本重排](memory/storage/semantic.ts)可另取低于该阈值的候选，对每个范围至多 16 条检查主题和上下文，过滤歧义匹配。短语向量按需计算，仅在本次请求中复用。合并命中和近期候选后按 ID 去重，继续执行置顶、来源、冲突和预算规则。有查询词或诊断信号时，近期手工事实也需命中才能进入上下文，置顶和明确的回复偏好保留独立优先级。

**原文入库。** [存储层](memory/storage/store.ts)接受数组或一次性同步迭代器，按[记忆协议](../../protocol-sdk/src/memory.ts)校验单条文本，超长内容会报错。自动采集跳过空白和含敏感信息的记录。[批量写入器](memory/storage/capture.ts)在每页内按内容键去重，最多合并 256 条原文执行一次 SQL。写入时按账号和作用域检查已有内容和删除记录，仅将 `RETURNING` 返回的 ID 送入词法和向量索引，保留输入顺序。新自动记忆使用带毫秒时间前缀的 UUIDv7，原有 ID 和时间不变。操作 ID、原文及两类索引在同一事务内提交，任一批次失败会撤销整个操作，重试可沿用操作 ID。较大批次临时将 SQLite 页缓存目标提高到至少 128 MiB，成功和回滚都会恢复设置。

**批量构建。** [分区树](memory/storage/vector-tree.ts)按范围及置顶、手工、自动类别分别建树。内部节点最多 16 个子节点，叶子最多 64 条。日常追加按中心路由，未溢出的叶子直接追加量化数据。批量写入每页最多 16,384 条，256 维 Float32 向量本身占 16 MiB。超过一页时，[构建器](memory/storage/vector-load.ts)用首个完整页训练最多 10 层的[二分球面聚类路由](rag/partitions.ts)，将各页相近向量归到同一组。SQLite 临时表只保存 ID 和原始向量，每组再按最多 4,096 条分段聚类。叶子块只写一次，按叶子向量和构建上层或接入已有树。内存中仍需保存叶子摘要，临时空间随语料增长，实际使用内存或磁盘取决于 SQLite 临时存储设置。

**分区摘要。** 构建上层时，同一层内复用各子节点的单位方向。每个父节点的[路由块](rag/route-block.ts)按子节点 ID 保存大小和原始 Float32 向量和，查询时成组读取。子节点变更会使相关块失效。旧树缺块、长度或计数异常时，只按父节点索引回查对应的子节点。基准中的 `routeBlocks` 统计每次查询读取的有效块数，`maxUnpackedParents` 记录单次查询回查的父节点数。

**查询成本。** 每类不超过 512 条时精确检索。更大规模下，按中心相似度与组内离散度选择分支，每个内部层最多保留 480 个分支。对本类 N 条向量，最多探测 `min(1536, ceil(1.536√N), ceil(N/64)−1)` 个叶子。每层批量按父节点查索引，每个叶子的[紧凑块](rag/vector-block.ts)使用独立缩放系数和有符号字节粗排，每类最多扫描 81,920 个量化向量。写入时与叶中心相似度低于 0.55 的记录另有索引，查询时优先纳入最偏离中心的 32 条，以补充罕见主题。健康索引去重后每类最多读取 128 个原向量精排，再执行 0.42 阈值和前 32 条限制。块缺失或长度异常时额外回查该叶原向量。分区、量化和候选截断都可能漏召回，路由和粗排得分不会进入最终排名。

**规则和偏好。** [优先项索引](memory/storage/priorities.ts)按作用域、更新时间倒序和 ID 排列显式项目规则与全局回复偏好。读取时逐条复核有效性，收集足够的有效记录后停止。旧库按作用域直接定位这两类词条，每页最多迁移 4,096 个 ID。后续修改由同一事务内的触发器维护。

**读取原文。** [命中列表](memory/storage/candidates.ts)和续轮可见性复查都从候选 ID 出发，用 `CROSS JOIN` 固定查找顺序，按原文主键取回内容并复核账号、范围和有效期。刚导入的库没有 `ANALYZE` 统计信息时，也能避免按账号或项目遍历全部原文。近期候选通过部分索引跳过停用和隔离记录，按置顶、手工和自动来源分别读取有序窗口，读取时再校验过期和归档状态。基准单列统计信息生成前的首次混合检索耗时 `beforeAnalyzeHybridMs`。

**首次升级。** [迁移器](memory/storage/indexer.ts)按 SQLite 行顺序在同一次分页读取中补齐内容键、缺失或过期的词法索引，迁移账号时同步复核旧索引可见性。每页最多 4,096 条，不加载审核证据正文。第 3 版按整数文档 ID 递增写入，每批只合并首个可能与前批重叠的位图段，后续段直接插入。第 2 版兼容索引可直接查询，编辑记录或变更所属账号时清除旧分区的引用。后续启动通过部分索引和触发器维护的 `memory_index_pending` 检查缺项。首次结构和词法迁移仍在启动事务内同步执行，需预留临时表和 WAL 的空间。

**启动握手。** 记忆迁移完成一页或一个结构步骤、[任务恢复](system/task-workspace-lifecycle.ts)完成一条工作区绑定后，[启动诊断](system/startup-diagnostic.ts)在各自阶段内至多每秒发一次进度，只含固定阶段、工具、耗时和递增序号。进度代表本次事务内的工作，提交前中断仍会回滚。[桌面宿主](../../../apps/desktop/src-tauri/src/engine_startup.rs)按本机时钟计时，只接受当前子进程、当前阶段的递增进度。恢复完成时也会为接入标准输入留出握手时间。

宿主启动时只发一次 `system.ping`。连续 25 秒没有进度或响应时显示超时和重试入口，原请求继续等待。同一个引擎稍后回复 `alive` 即可自动连接。手动重试会重启引擎并取消原请求，旧进程的响应不会使新进程进入就绪状态。

**旧倒排表转换。** 已有整数关联表的库按主键分段转换。每遍处理最多 4,096 个文档的反向列表，再按约 65,536 个词条关联分组生成位图，每组覆盖最后一个词条的全部关联。高频词可单独超出这个数量。转换保留文档和词条 ID，所有段及结构变更同事务提交，失败不发布半份索引。

**冷库向量构建。** 独立导入器可同步完成编码与建树。守护进程在语义搜索首次访问较大冷库时先提供词法和近期结果。[调度器](memory/storage/warmup.ts)按账号和范围合并请求，每轮复核授权版本、当前账号和 Bot 权限，轮流推进不同范围。每步单独提交并交还事件循环。旧树按批回收，原文按行号每次最多读取 96 条，复用模型版本、维度和归一化均有效的向量。[后台构建器](memory/storage/vector-warm.ts)在临时表中只保留 ID、分组和位置，落叶前复查原文归属、有效性和已排队的修改。构建中的代次对检索不可见，逐层合并叶子并处理新变更后才发布。退出或撤权时清理临时表，后续授权查询从原文恢复，不会跨进程继续使用行号游标。可通过 `memory.v2.policy` 的 `semantic` 字段观察 `off`、`building`、`local` 和 `unavailable`。

**后台分组。** 每个分组积满一批后暂停读取新原文，按这个分组的向量继续学习局部路由，并写入叶子。未满的尾批沿相邻路由合并。负数父节点键在各类别内按路由前缀排列，建上层时从已有的子节点索引按序读出，避免按写入先后把无关的叶子合并。整个范围发布前，哪怕一类已有根节点也不能参与检索。

**索引生命周期。** `memory_search_rows` 保存关键词版本、模型版本及小端 Float32 数据。敏感内容没有向量。倒排表的物理布局独立迁移。早期整数表每条记录仅表示一个词条和文档的关联，升级时直接按文档归并反向列表、按词条归并位图，无需重新分词或编码。`memory_vector_state` 记录各范围的版本，`memory_vector_nodes` 保存分区，`memory_vector_entries` 连接记忆与叶子。叶子为空的引用组成带部分索引的待处理队列。同步导入时写入、发布树和原文共用事务。删除和归档使缓存块与离群点索引失效，修复只处理受影响分支。正常读取检查版本、脏节点和待处理项，兼容的 `ivf2` 树可以直接复用。改变分词或池化结果需更新 `rag/model.ts` 的版本，修改树格式需更新 `vectors.ts` 的索引版本。Bot 文件和技能查询只在当轮计算相似度。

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
- [分区测试](db/memory-partitions.test.ts)、[批量入库测试](db/memory-bulk.test.ts)和[冷库测试](db/memory-cold.test.ts)覆盖多层拆分、跨批次聚类、混合版本、增量写入、异常回滚、归档、隔离、构建中撤权与删除。
- `--legacy --background` 逐轮调用和守护进程相同的向量构建步骤，单列每步耗时和总耗时。这个指标不含 RPC、模型生成或调度器的权限检查。实际进程的响应时间由下面的联调测量。
- [性能基准](../scripts/benchmark-rag.mjs)默认从原文数组构建混合索引。`--stream` 以同步迭代器提供同一数据。`--legacy` 从只有原文的旧表开始，分别记录结构及词法迁移、首次向量编码建树及两阶段总耗时。追加 `--no-source` 可以复测还没有来源字段的旧表，原文应逐条保留并标为手工来源。`--vectors` 从已有向量重建分区，断言构建阶段文档重新编码数为 0。造数、统计与检查点、重新打开、重启后首查均单列。
- `auditMs` 单列入库后校验时间。逐条核对原文、范围、来源、模型版本、向量长度，在混合库核对每条内容键，抽查批次边界的倒排键。另核对正反向命中总数、成员数与待处理项。按原文顺序为全部定长向量计算 `vectorSHA256`，可直接跨模式和运行时对照。默认重算边界样本的向量，`--verify-all` 重算全部并逐字节比较。只读回放要求用当前结构的 `--keep` 库，不执行写入迁移或入库校验。
- 标准集有 96 个查询，`--holdout` 是曾用于调优的 72 个附加查询，`--validation` 是另设的 96 个验证查询。对 `--keep` 保留且已关闭的临时库设置 `RAG_BENCH_REPLAY`，保持文档数和入库模式一致，即可只读复测。基准对所有 Float32 向量做一次流式精确对照，另检查混合检索是否保留向量首位候选。Recall@10 分母是各问题达到阈值的精确前十条数之和，前十不足时只计实际条目。只在基准计算对照结果和核对数据时全量遍历。该指标衡量近似检索与精确检索的一致性，无法代表真实业务问答准确率。
- 默认短句按固定种子和 24 类主题混合生成。加 `--paragraphs` 可生成首尾有独立编号、每条约 500 字的中文段落，按主题顺序写入，使用独立的 96 个段落查询。百万条时路由训练样本只包含首个主题。核对原文时会记录 UTF-16 总长度、最短和最长条目。长文在磁盘上的倒排表和临时文件更大，请预留空间。
- [真实模型测试](../scripts/live-rag.mjs) 需要本机兼容 OpenAI 的生成服务。脚本隔离数据目录，写入跨语言目标、2,048 条干扰记忆和其他项目的记录。透传模型请求和响应，核对流式回答、会话历史、Agent 最终回答和删除后新会话。守护进程退出后重新打开数据库，只读核对原文与索引的删除结果以及剩余分区数量。设置 `MYAGENT_SMOKE_SIDECAR` 可测试编译产物，默认启动 Node 源码。
- 联调首先通过标准输入发送 `system.ping`，从进程启动计时到收到 `alive`。测试按本地接收时间记录数据库开始、迁移进度和结束信号，断言相邻有效进度与最终就绪的最长等待 `maxIdleMs` 小于 25 秒。脚本不会把守护进程的原始标准错误写入报告。
- 对含词法和向量索引的基准指定 `--keep`，再将输出的临时目录 `home` 设为 `RAG_LIVE_FIXTURE`。联调脚本复制已关闭的库，将一条与干扰项同来源的记忆替换为跨语言目标并置于最近记录窗口外。追加 `--raw-legacy` 时只把原文表交给守护进程。启动后只读核对词法迁移。首次聊天触发后台建树，要求模型在尚无语义证据时回答 `UNKNOWN`。脚本轮询策略 RPC 记录响应时间，待树发布后只读验证语义命中。`--policy-cycle` 额外验证关闭语义检索后不再命中，重新开启后 Agent 任务恢复命中。`firstRpcMs` 包含进程启动和数据库初始化，`firstRequestMs` 从发送聊天或任务指令计至本地中继收到第一个模型请求，`elapsedMs` 还包括模型回答及历史核验。联调结束会清理副本，原基准库按 `--keep` 选项保留。
- 测试通过 `settings.update` 在隔离环境中开启语义检索。追加 `--policy-cycle` 会在首次回答后关闭语义检索，新会话必须看不到仍存在的跨语言目标。再次开启后，Agent 任务必须能召回目标。脚本最后删除原文并再次检查新会话。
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
pnpm --filter @myagent/daemon rag:bench 1000000 --verify-all
pnpm --filter @myagent/daemon rag:bench 100000 --legacy
pnpm --filter @myagent/daemon rag:bench 1000000 --legacy
pnpm --filter @myagent/daemon rag:bench 100000 --legacy --background
pnpm --filter @myagent/daemon rag:bench 1000000 --legacy --background
pnpm --filter @myagent/daemon rag:bench 1000000 --legacy --no-source
pnpm --filter @myagent/daemon rag:bench 100000 --stream
pnpm --filter @myagent/daemon rag:bench 1000000 --stream
pnpm --filter @myagent/daemon rag:bench 1000000 --stream --paragraphs
pnpm --filter @myagent/daemon rag:bench 1000000 --legacy --paragraphs
RAG_LIVE_URL=http://127.0.0.1:8080/v1/chat/completions RAG_LIVE_MODEL=default_model pnpm --filter @myagent/daemon rag:live
```

复用同一份合成数据时，先执行 `pnpm --filter @myagent/daemon rag:bench 1000000 --legacy --keep`。将输出的 `home` 目录赋给 `RAG_LIVE_FIXTURE`，关闭该库的其他连接后再运行以下命令。这里使用本机默认模型端点。收尾时只清理基准生成的临时目录。

```sh
RAG_BENCH_REPLAY="$RAG_LIVE_FIXTURE" pnpm --filter @myagent/daemon rag:bench 1000000 --legacy --validation
RAG_LIVE_FIXTURE="$RAG_LIVE_FIXTURE" pnpm --filter @myagent/daemon rag:live --policy-cycle
RAG_LIVE_FIXTURE="$RAG_LIVE_FIXTURE" pnpm --filter @myagent/daemon rag:live --raw-legacy --policy-cycle
```
