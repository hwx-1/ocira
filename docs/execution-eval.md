# 可重复的执行器对照与验收口径

适用于 Node 24.2+ 和可信的本机工作树。驱动器使用同一套模拟模型、延迟、故障和临时 Git 项目，加载两份工作树中的真实编排源码与协议。**不调用线上模型，也不能证明真实账单、原生端到端速度、用户满意度或跨进程恢复率。** 不要用它执行来源不明的仓库或包含用户私有数据的副本。

## 先验收，再比较

分别准备基线 A 和候选 B 两个干净的 Git 工作树，安装各自锁定的依赖。使用同一台机器、同一个 Node、相同的默认权限。产物写到工作树外。先小样本检查，再做 30 轮正式离线对照：

```sh
node --test scripts/diagnostics/execution-eval.test.mjs
node scripts/diagnostics/execution-eval-pair.mjs --baseline ../ocira-a --candidate ../ocira-b --rounds 2 > ../pilot.json
node scripts/diagnostics/execution-eval-pair.mjs --baseline ../ocira-a --candidate ../ocira-b --rounds 30 > ../paired.json
```

- 只用发起命令这一版的诊断驱动，不切换两份不同版本的脚本。每个受测工作树分别记录提交号及引擎、SDK 源码树和锁文件指纹。拒绝脏源码、版本中途变化、场景不全、两端环境指纹不一致或子进程失败。任一端失效时整个对比不可用，不把缺失端算成零成本或提速。依赖是否正确安装仍需由运行者核对；指纹不是来源认证。
- 先各预热一次，不计入测量。随后按 A→B、B→A 交替运行，轮数必须是 2 至 30 之间的偶数。每臂每轮启一个全新进程，连续跑两遍 11 项场景。第一遍 `firstPass` 与同进程的第二遍 `secondPass` 分开汇总，不把不同机器的不同次运行拼成冷热对比。计时从任务准备开始，不包含启动 Node 和加载模块；先后两遍也**不等同**操作系统冷启动、原生窗口启动或模型供应商的缓存命中。
- 预期每遍含 8 项完成、1 项等输入、2 项受控失败。核对终态、交付正文、工具回执、模型调用、每个场景唯一写入键的实际次数和文件字节。写后断流只许写一次；未改文件的首次执行可以补交一次，仍未改动则必须拒绝交付。断言出错时退出码非零，需修复或调查，不得把这次试验列为通过。
- 输出为专用 `ocira-offline-pair-v1` JSON。保留 `versions`、`profile`、去除自由文本后的逐轮 `runs`（含两项预期失败），及两遍分别计算的 `before`、`after`、`delta`。同一场景、同样本数比较，不报告混合场景整体中位数的提速百分比。两树指纹相同时 `sameSources:true`，只适合看自然波动。先看失败数、重复动作、验收证据，再看速度。样本不足或波动接近目标时不作性能承诺。

## 已授权的实测记录

单文件 `node scripts/diagnostics/execution-eval.mjs report.json`、双文件 `node scripts/diagnostics/execution-eval.mjs before.json after.json` 继续接受 [v1 格式](desktop-performance-diagnostics.md#可选导入已获授权的同条件实测数据)，不读取上面的专用配对包。每条样本必须代表**一项委托**，聚合全部轮次、重连、工具和失败重试，不是每次调用一条。原格式兼容，没有 `quality` 的记录不推导核验、用户决定或金额。不要把提示词、身份信息、文件名、令牌、操作键或工具正文写入报告。

下列为单条 `observed` 样本可选的 `quality` 字段示例，不是实测结果：

```json
{
  "verification": "passed",
  "firstReview": "returned",
  "accepted": true,
  "recovery": "eligible",
  "resumed": true,
  "duplicateActions": 0,
  "billedCnyMicros": 80000,
  "deliveryMs": 120,
  "humanWaitMs": 10,
  "failureKind": "unknown"
}
```

| 字段 | 如何采集及解读 |
| --- | --- |
| `verification` | 独立核对最终文件、数据库终态和工具记录，填 `passed/failed/unknown`，不要照录模型自称。误报率为核验失败的已完成数 ÷ 全部已完成数；没有完成项或已完成中缺核验记录时返回 `null`。 |
| `firstReview` | 首份成果 `accepted/returned/pending/not_submitted/unknown` 各自计数。首次通过率只用首份已作决定者作分母；退回后补交获接受，首次仍算退回。 |
| `accepted` | 最终验收是否通过，`true/false/null`。未确定时填 `null`，不以模型的 completed 替代。 |
| `recovery` | 启动恢复前按任务规则标记：可安全续做 `eligible`、必须停下来核对 `must_check`、未发生中断 `none`，或缺失 `unknown`。另用 `resumed: true/false/null` 记录是否有实际接续证据。只对 eligible 计算安全接续率，分子要求确已接续、最终已完成、独立核验通过、实际重复动作零次。应停下核对者不算失败；分母未知、核验或操作凭据不足、仍待回答时不给出比率。旧字段 `recoveryRate` 只指尝试重试后完成的比例，不是安全接续率。 |
| `duplicateActions` | 采集方按同一操作键核对实际写入，累计首次以外次数，未核对填 `null`。只要一条缺账，整批不报告重复数为零。 |
| `billedCnyMicros` | 只接受对应 `usage.source=provider` 且已核对完整计费的人民币微元整数（1 元 = 1,000,000 微元）。每项纳入重试及失败费用。整批全部费用 ÷ 最终验收通过数；缺单价、缺计量、缺最终决定或无人通过时返回 `null`，绝不使用模拟或估算替代。 |
| `deliveryMs` / `humanWaitMs` | 从接单到首份可交验回执、另列人工等待。均为非负毫秒数，不能超过 `totalMs`。跨进程须按事件重建，不直接相减两个单调时钟。缺测填 `null`，分别列有效样本数、中位数和最近秩 P95；没有可交付回执时不使用失败耗时充数。 |
| `failureKind` | 终态失败再区分 `no_response/permission/refusal/verification/environment/transport/unknown`，与失败发生的 `issuePhase` 分开。 |

统计输出位于 `summary.quality` 和 `byCase.<场景>.quality`。检查失败或重复动作计数有变化时，比较器抑制速度和用量差值。离线样本默认没有人工验收与账单，写后断流列为应核对；自动补交不算跨进程安全接续。
