# 群聊文件转交与验收

产品成员在自己的任务分支中写完 `docs/brief.md`，设计成员才能在包含这份需求的版本上生成 `docs/dialog.svg`。群消息、审批结果、文件写入、任务提交和应用到主工作区分别有独立的证据。

## 如何安排工作

| 场景 | 任务如何启动 | 文件范围和交付 |
| --- | --- | --- |
| 用户直接点名 | 用户发起新任务 | 使用该轮工作区权限，核对明确要求的交付文件 |
| 总控编排 | 前置步骤的交付提交核验通过后调度 | 每步声明所需输入和必交输出，在上游提交上建立工作树 |
| `collab.askBot` 的 `question` | 发起任务还在执行时创建只读咨询 | 无写操作、终端和转派能力。回信只供原执行读取一次 |
| `collab.askBot` 的 `handoff` | 上游完成并取得提交回执，再由原账号在桌面确认 | 仅可用内置文件工具写入列出的文件。接收任务单独结算并关联原请求 |

总控或转交发起人应使用 `inputs` 和 `outputs` 写明项目相对路径。每组最多 16 项。旧计划只在指令明确给出文件名时推断。需要覆盖含空格路径或多份交付物时应直接声明数组。推断结果只用于检查交付。转交的实际范围以用户确认的清单为准。

```json
[
  {
    "id": "brief", "botId": "product", "kind": "edit",
    "goal": "产品需求", "work": "列明字段、校验与异常状态",
    "outputs": ["docs/brief.md"]
  },
  {
    "id": "dialog", "botId": "design", "kind": "edit",
    "goal": "弹窗设计", "work": "根据需求绘制弹窗并核对字段",
    "inputs": ["docs/brief.md"], "outputs": ["docs/dialog.svg"], "dependsOn": ["brief"]
  }
]
```

输入文件只有一个生产步骤时，调度器会补齐漏写的依赖。多个生产步骤同时命中时，计划必须指定唯一来源。循环依赖、不能执行的成员和只读步骤声明输出会在发布前被拒绝。多个分支需要合并时沿用工作树的依赖合并检查。缺少必需输入时，接收步骤在请求模型之前停止。

## 系统如何核对

1. `system/group-requests.ts` 保存请求编号、两端成员、来源任务和执行编号。邮件正文中的伪造来源标签没有调度作用。同一请求重发只产生一条记录。转交确认、工作线程创建和请求认领共享一次数据库事务。
2. `transport/tasks/task-preparation.ts` 在签出依赖之后、执行项目脚本之前记录必交文件的内容指纹。`transport/tasks/file-access.ts` 根据当前用户、任务、执行、成员身份和目标路径复核写入权限。只读咨询不会执行项目初始化脚本。
3. `sandbox/workspace-writer.ts` 统一处理局部编辑、整文件写入和素材写入。审批等待结束后，在同一路径锁内重新核对文件内容与授权。内容冲突保留现有文件。未使用写入工具的普通问答不要求产生文件差异。
4. `delivery/operations.ts` 保存每次执行的写入记录。无效提案可以在审批前失败。正常写入依次经过 `requested`、`approved`、`writing`、`applied`。写入开始后无法保存回执时保留 `writing`，重启时不重放。操作记录使用目标摘要和内容指纹，不额外复制文件正文。
5. `delivery/assessment.ts` 核对必交目标、操作回执和待提交 Git 树。其他路径写入成功无法消除本目标的失败。文件必须有实际变化且非空，SVG 还需是可解析的 SVG 文档。转交任务同时核对写入版本及额外路径。SVG 结构检查不评价画面质量。
6. `system/task-settlement.ts` 在确认结果后发布最终回答和任务回执。结算、任务板状态和后续转交建议在同一数据库事务内更新。失败时保留工作树。用户可根据回执选择查看分支差异、补齐输入或重新下达任务。

## 运行和升级

- 「从不询问」保留已授权操作，阻止仍需审批的操作。被策略阻止、用户拒绝、审批超时、缺少上游输入和无法核实落盘均有独立原因。模型不会因这些阻塞自动重复相同写入。
- `possibleChanges` 是操作前的中断保护标记。工作树实际是否有未提交内容由结算时的 Git 检查提供。历史回执缺乏观测时，客户端标明未核实。
- 升级只增补表结构和成员身份标识。旧邮件不会被解释成可执行的转交授权，历史失败也不会自动重跑。收到旧请求需要继续工作时，请从原群重新下达明确任务。
- 交付到任务分支后仍需单独应用到主工作区。命令行和外部工具没有内置文件工具的逐次写入回执。对这些操作，应结合 Git 差异、声明的产物和检查结果验收。

## 回归入口

在仓库根目录使用项目要求的 Node 版本和已安装的依赖运行以下命令。

```sh
pnpm --dir packages/protocol-sdk build
pnpm --dir packages/agent-daemon exec vitest run src/delivery src/transport/group-requests.test.ts src/transport/group-coordinator.test.ts src/transport/settlement.test.ts src/db/group-delivery-migration.test.ts
pnpm --dir apps/desktop exec vitest run src/components/group/GroupGateCard.test.tsx src/lib/workspace-types.test.ts
```
