# 专家库简化与能力增强实施计划

## 目标与范围

保留 `experts/*.md` 落盘、热加载和插件技能包机制，但把专家配置从「逐字段填模型参数 + 21 个底层工具名」简化为「领域 + 一句话职责 + 能力包 + 工作准则」。同时扩充研发、AI 与数据、产品设计、经营通用四类专家，增强语义路由、桌面端全生命周期管理、执行验收与协作闭环。

本次不改变任务 DAG 的基本执行模型，不引入新的数据库表，不改变云端模型计费逻辑，不提交 Git。

## 现状结论

- 协议定义在 [expert.ts](file:///Users/hhhwenxin/XORE/my-agent-platform/packages/protocol-sdk/src/expert.ts)：`modelPreference`、`allowedTools`、`routingTriggers` 等字段较繁琐；`routingTriggers` 除保存外没有参与路由，`preferredModelId` 也缺少 UI 配置。
- 注册器在 [loader.ts](file:///Users/hhhwenxin/XORE/my-agent-platform/packages/agent-daemon/src/experts/loader.ts)：只能加载和保存，不能删除、复制、重置内置专家；停用完全依赖插件状态，桌面端无法独立停用某个专家。
- 路由在 [dag-engine.ts](file:///Users/hhhwenxin/XORE/my-agent-platform/packages/agent-daemon/src/orchestrator/dag-engine.ts)：专家目录只含 ID、名称、描述和工具名，主控仅靠模型规划选择；自动修复固定选第一个有写文件能力的专家。
- RPC 仅有 `experts.list`、`experts.save`；桌面端 [LibraryPanels.tsx](file:///Users/hhhwenxin/XORE/my-agent-platform/apps/desktop/src/components/LibraryPanels.tsx#L76-L97) 为只读列表，新建提示指向并不存在的 Web 入口。
- 内置专家源文件只有 3 个，位于 `packages/agent-daemon/experts/`，实际运行目录为 `~/.myagent/experts/`，没有版本化同步机制。
- 旧专家已被机器人、任务和插件通过 ID 引用，必须保留现有三个 ID 与插件覆盖安装语义。

## 简化后的数据结构

新版 frontmatter 只要求 `id`、`name`、`description`、`domain`、`skills`（工作关键词）、`capabilities`（能力包）；正文仍是专家提示词。

```yaml
id: expert-frontend-engineer
name: 前端体验专家
description: 负责 React、TypeScript、交互与页面性能
domain: engineering
skills: [React, TypeScript, CSS, 前端性能, 无障碍]
capabilities: [code, terminal, git]
verification: [类型检查通过, 关键交互已验证, 无控制台错误]
```

- `domain`：`engineering` / `ai-data` / `product-design` / `business` / `general`，用于分组和路由。
- `capabilities`：预设能力包，不暴露底层工具清单：
  - `read`：读取、搜索、列目录；
  - `code`：`read` + 写入；
  - `terminal`：命令执行、后台任务；
  - `git`：状态与差异；
  - `delegate`：子任务派发与查询、worker 协作；
  - `computer`：截屏、点击、输入等；
  - `all`：全部系统工具（仅可信自定义专家使用）。
- `verification`：可选交付/验收清单，执行时注入节点上下文；验证节点和自动修复复用统一完成标记。
- `builtIn`、`version`、`updatedAt`、`source`、`filePath`、`readOnly` 等作为列表运行时信息返回，不要求用户填写。
- 兼容旧字段：未写 `capabilities` 时由旧 `allowedTools` 自动推导；未写 `domain` 时归入 `general`；旧 `modelPreference.tier/temperature` 继续作为执行默认值，但 UI 不再要求配置。新保存文件采用精简格式，`routingTriggers` 统一映射到 `skills` 并停止写出。
- 独立停用状态存 `~/.myagent/expert-state.json`（仅 ID 与启用状态），不修改专家源文件；插件停用规则继续生效，两者取交集。删除仅限用户自建且非插件所有的专家，内置专家可「停用 / 恢复内置」，避免误删后无法恢复。

## 内置专家目录

保留并升级原 3 个 ID，新增以下专家（最终约 24 个），每个都有明确触发关键词、能力包、工作准则和验收清单：

- 研发工程：全栈主力编程、前端体验、后端/API、移动端、架构设计、数据库与 SQL、DevOps/发布、测试验证、安全审计、代码评审、性能排障、技术文档。
- AI 与数据：LLM 应用/RAG、模型评测/Prompt、数据分析、爬虫与数据工程。
- 产品与设计：产品经理/需求分析、UX/交互、视觉设计、技术写作（与研发文档侧重区分，可合并为一个）。
- 经营通用：项目管理、商业/市场分析、调研总结、运营/文案、法务合规审阅。

非代码专家默认 `read` + `terminal`（按需）而不是 `code`，避免无意义写权限；需要产出文档时给 `code`。不声称专家具备真实资质，法务/财务类提示词明确要求给出风险提示并建议专业复核。

内置文件增加 `version`。Daemon 启动时只补齐缺失的内置文件；同版本不覆盖用户修改，更高版本且文件未被用户改动时更新，已改动文件保留并在列表标记「有本地修改」。提供「恢复内置」单专家操作。开发目录与 `MYAGENT_HOME` 的现有路径优先级不变。

## 实施步骤

### 1. 协议与兼容层

修改 `packages/protocol-sdk/src/expert.ts`：

- 增加领域、能力包枚举、验收清单和运行时元数据类型；
- 用宽松兼容解析读取旧 `modelPreference` / `allowedTools` / `routingTriggers`，输出统一的新 `ExpertConfig`；
- 增加保存、查询、删除、重置、导入导出所需参数类型；
- 在 `rpc.ts` 注册新方法：`experts.delete`、`experts.setEnabled`、`experts.duplicate`、`experts.resetBuiltin`、`experts.export`、`experts.import`（名称最终与现有 RPC 风格保持一致）。
- 同步桌面 mock 数据，避免前端类型和演示模式失配。

### 2. 专家注册器与存储

重构 `packages/agent-daemon/src/experts/loader.ts`：

- 统一解析、序列化、文件命名、原子写入和热加载；
- 保存时校验 ID、名称、提示词、能力包与重复 ID；
- 增加删除、复制、启停、恢复内置、导入/导出、获取单个专家；
- 区分 `builtin` / `custom` / `plugin` 来源及可编辑性；插件文件沿用 `插件ID__文件名` 与 DB 登记，不允许通过通用删除绕过插件卸载；
- 路由查询默认只返回启用项，管理接口可查看全部及停用原因；
- 启动时执行内置专家同步；
- 增加 `router.ts`：关键词/领域/名称/描述评分、显式专家校验、候选 Top-K 与兜底，输出命中理由；中文按子串和词元匹配，英文按小写词匹配。

### 3. 执行与路由增强

修改 `orchestrator/dag-engine.ts` 及相关调用：

- 自动模式先进行本地候选排序，把 Top 8（可配置上限）及命中理由交给主控，避免专家很多时目录过长；显式指定专家仍直通。
- 主控计划中的非法/停用 `expertId` 在执行前规范化为最佳候选，并记录提示，不再静默落到列表第一个。
- 系统提示补充专家的擅长领域、能力包与交付清单；节点执行时注入该专家的验收清单和上游产物。
- 自动修复优先选择原节点专家或具备 `code` 能力的专家；复测优先选择原验证专家，保留 `[VERIFY_PASSED] / [VERIFY_FAILED]` 闭环和重试上限。
- 对缺少写入/终端能力却被要求改代码的计划节点，在执行前给出明确错误并触发重新规划或回退到全栈专家，避免模型反复调用不存在的工具。
- 任务开始、续跑、队列和 CLI 的专家存在性校验统一使用注册器新接口；远程只读方法仅保留 `experts.list`，写操作不加入远程白名单。

### 4. RPC 与状态广播

修改 `transport/ws-server.ts`：

- 接入新增管理方法，复用现有鉴权与参数错误处理；
- 变更后广播 `experts.updated`，桌面端刷新列表；
- 导出返回可保存的 Markdown/JSON 内容，导入支持单文件或批量 JSON，校验冲突并支持重命名复制；
- 不开放远程写操作，不把专家文件系统绝对路径暴露给无权限远端（仅本地管理视图需要时返回）。

### 5. 桌面端专家库与选择器

主要修改 `apps/desktop/src/components/LibraryPanels.tsx`、`Composer.tsx`、`hooks/useWorkspace.ts`、`Workspace.tsx` 和中英文文案：

- 专家库改为可搜索、按领域分组的卡片/列表，展示擅长标签、能力包、来源、启用状态；
- 提供新建、编辑、复制、删除、启停、恢复内置、导入、导出；编辑器只保留名称、ID（新建时）、领域、职责、擅长关键词、能力包、验收清单、系统提示词，提供高级模型参数折叠区（保留 tier/temperature，不暴露完整工具枚举）；
- 内置专家可复制后修改，避免直接覆盖后难以恢复；明确区分「停用」「恢复内置」「删除自定义」；
- 选择专家时按领域分组、支持搜索，展示职责和擅长项；自动模式显示「智能路由」及本地命中的首选候选；
- 保持 Codex 设计语言、现有样式变量和响应式布局；移动端只消费现有列表类型，不新增管理页面。

### 6. 内置文件与文档示例

- 在 `packages/agent-daemon/experts/` 新增/升级约 24 个 Markdown 文件，并同步到当前 `~/.myagent/experts/`（通过启动同步或受控复制，不删除用户文件）。
- 更新 README 中专家配置示例为精简格式；不新增独立文档文件。

## 验证

1. `pnpm --filter @myagent/protocol-sdk build`，再执行全仓 `pnpm typecheck`。
2. 为兼容解析、能力包映射、路由评分、启停/删除/复制/导入导出补充 Vitest 测试；运行 daemon 测试。
3. 用隔离 `MYAGENT_HOME` 启动 Daemon：验证旧三专家正确加载、内置补齐、旧插件仍可用、CRUD 与热加载生效、非法配置有明确错误。
4. 通过 RPC 验证 `experts.list/save/delete/setEnabled/duplicate/resetBuiltin/import/export` 及权限边界。
5. 运行桌面端构建，检查专家库搜索/编辑/启停和 Composer 分组选择器；如环境允许截图核对布局。
6. 用不产生实际代码修改的任务做一次路由 smoke（如「审查当前工作区安全风险」「给出数据库索引建议」），确认命中正确领域且工具范围正确；不触发真实电脑操控。
7. 最后检查未启动遗留端口；不执行 Git 提交。

## 风险与处理

- **专家数量增加导致规划提示过长**：本地评分后只给主控 Top-K，并保留领域目录摘要。
- **旧配置/插件失效**：旧字段完整兼容，ID 不变，插件文件所有权和卸载逻辑不变。
- **误删或覆盖用户专家**：内置只补齐不覆盖已修改文件；删除仅限自定义；提供复制和恢复内置。
- **能力包扩大权限**：默认最小权限，`all` 显式选择；电脑操控仍走原有强制人工审批，不因专家配置绕过。
- **非研发专家被派发代码任务**：计划校验能力与任务类型，必要时回退全栈专家；提示词明确其产出边界。
- **桌面端工作量较大**：先完成注册器/RPC/基础管理表单，再做搜索分组和导入导出；每步保持类型检查通过。
