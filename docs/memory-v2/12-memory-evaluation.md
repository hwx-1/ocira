# 长期记忆工程验证

2026-12-28 · macOS arm64 · Node 22.24.0 · 本地工作区

本轮验证支持继续开发和复核，尚不足以默认发布。主集和两组扩展查询的增强检索均达到拟定阈值，尚未进行独立盲测。双端原生验收、真实历史快照和签署情况见[复核表](02-current-state-audit.md)和[RFC 待办](rfc-needed.md)。

[本轮机器可读结果](evidence/macos-arm64.json)记录 Git 参考基线、历史入口和编译引擎的校验值、SQLite 编译选项、合成用例指纹、各组结果及未缓存的回归计数。代码包含未提交的本地改动，校验值仅用于识别此次测量对象。未记录本机用户目录、记忆正文或密钥。

## 先看检索结果

使用仓库现有的 [Blink int8 模型清单](../../packages/agent-daemon/src/rag/model.json) 和本地推理，模型包版本摘要以 `7337aff4` 开头。基础模式关闭记忆向量检索。增强模式需明确启用。评估脚本逐次注入指定的编码器，不会改动用户设置。

| 合成集与模式 | 正例命中 | Recall@5 | Precision@5 | MRR | 无关请求误注入 |
| --- | ---: | ---: | ---: | ---: | ---: |
| 主集，基础 | 213 / 300 | 71.00% | 94.67% | 0.707 | 0 / 60 |
| 主集，增强 | 275 / 300 | 91.67% | 88.42% | 0.913 | 0 / 60 |
| 主集加同项目干扰，基础 | 213 / 300 | 71.00% | 94.67% | 0.707 | 0 / 60 |
| 主集加同项目干扰，增强 | 275 / 300 | 91.67% | 88.42% | 0.913 | 0 / 60 |
| 扩展一，基础 | 27 / 60 | 45.00% | 100% | 0.450 | 0 / 40 |
| 扩展一，增强 | 55 / 60 | 91.67% | 100% | 0.917 | 0 / 40 |
| 扩展二，基础 | 29 / 60 | 48.33% | 96.67% | 0.483 | 0 / 40 |
| 扩展二，增强 | 54 / 60 | 90.00% | 100% | 0.900 | 0 / 40 |

- [600 条主集](../../packages/agent-daemon/scripts/memory-eval/cases.mjs)含精确标识符 60、同义口语 80、项目知识 60、技术决策 50、故障经验 50、无关请求 60。其余 [240 条边界检查](../../packages/agent-daemon/scripts/memory-eval/checks.mjs)覆盖隔离 60、冲突和过期 50、本轮指令优先 40、安全 50 和上下文预算 40，均通过。精确标识符基础 Top 3 为 60/60，同义口语增强 Top 5 为 68/80。主集指纹为 `6bfa87180523515345b42fbc6baece877fa518a423f5289ebe61651ac60b28c4`。
- [扩展一](../../packages/agent-daemon/scripts/memory-eval/transfer.mjs)和[扩展二](../../packages/agent-daemon/scripts/memory-eval/audit.mjs)各含 60 条正例、40 条无关请求。增强模式首次跑扩展一时命中 49/60，误注入 3/40。扩展二初测命中 46/60，误注入 5/40。补充常见系统错误别名、检测相邻修饰语、复核两个独立短语的语义相似度后，两组分别漏召回 5 条和 6 条。这三组均用于迭代，应视作回归样本。正式验收需另行封存未参与调参的测试集。
- 使用 `--dense` 将同一项目从 80 条增至 10,000 条，后写入的 9,920 条来自[工单和设施模板](../../packages/agent-daemon/scripts/memory-eval/distractors.mjs)。沿用相同问题，不重复统计用例数。首次测得增强 Recall@5 为 91.33%，Precision@5 为 84.31%，误注入 2/60。修复前，“缺少字体出现什么现象”可能被同含“缺少”的工单挤出窗口，“新手机的电池怎么保养”会误带设备保养工单。修复后两例均通过。模板之间相似度较高，不能由此推断任意 10,000 条真实数据均可达标。
- 同一主集在本轮关联性调优前，基础 Recall@5 为 81.33%，Precision@5 为 39.67%，增强对应为 87.67% 和 41.35%。两者当时都对 12/60 条无关请求注入了记忆，本轮指令冲突检查有 40 条失败。收紧弱匹配减少了误注入，代价是基础模式漏召回增加，尤其是只靠语义才能关联的口语问题。
- 每条正例只有一个标注目标。Recall@5 为命中问题数除以正例数，Precision@5 为命中数除以所有正例实际返回的前五条记录总数，空结果会降低召回率。MRR 按首个正确排名的倒数求均值，未命中按零计。无关请求单独在 8K 窗口下组装上下文，检查是否产生记忆段。上述指标衡量本地检索和组装，无法据此判断生成模型采用了哪些内容。

在 `packages/agent-daemon` 下使用 Node 22 和已构建的协议 SDK 运行。追加 `--quality-gate` 会在指标未达线时返回非零退出码。四次执行均返回 0。JSON 只输出指标、合成样例编号、版本及耗时。

```sh
node --import tsx scripts/memory-eval/evaluate.mjs --quality-gate
node --import tsx scripts/memory-eval/evaluate.mjs --dense --quality-gate
node --import tsx scripts/memory-eval/evaluate.mjs --transfer --quality-gate
node --import tsx scripts/memory-eval/evaluate.mjs --audit --quality-gate
```

## 数据库兼容与真实请求

在独立临时目录依次启动历史版本 `5fb18ca` 的 Node 引擎、当前引擎、旧引擎和重启后的当前引擎。历史引擎使用其提交对应的 SDK 构建。当前分别测试了 Node 入口和 macOS arm64 单文件引擎。Node SQLite 为 3.49.2，编译引擎实测 SQLite 为 3.54.0。生成的[表、列、索引与触发器差异](schema-diff.md)可用同一脚本重建。

| 编号 | 本次观测到的结果 |
| --- | --- |
| DB-01 | 旧版新增后升级，记录标识、内容、作用域与置顶状态保留，只有一条 |
| DB-02 | 新版写入可向旧版表达的设备本地记录，旧引擎可读取 |
| DB-03 | 旧引擎删除后重启新版，目标未重新出现 |
| DB-04 | 新版删除后旧写尝试重用相同 ID 被拒，重建索引后仍无目标 |
| DB-05 | 未识别的历史证据保留在库中，正常使用路径不可见 |
| DB-06 | 无法解析项目归属的行未进入全局范围，合法总数不包含该行 |
| DB-07 | 互斥的同项目决策均被暂停召回 |
| 设置不一致 | 兼容文件中残留的开启值无法在重启后推翻已提交的关闭策略 |

这些记录由历史引擎新建，所用内容为合成数据。未知来源只覆盖一种未知类型。DB-04 的旧写回放和模型请求检查由不同测试完成。旧二进制不会执行新版账号、状态和授权逻辑，不能将这组测试解释为允许在用户数据目录中直接降级。

在仓库根目录调用[升级脚本](../../packages/agent-daemon/scripts/check-memory-upgrade.mjs)。`LEGACY_ENTRY` 指向历史构建独立目录的 `packages/agent-daemon/dist/index.js`，`SIDECAR` 指向本轮构建的可执行文件。只传入程序路径，脚本自己创建并清理数据目录。

```sh
export MEMORY_BASE_REV="$(git rev-parse 5fb18ca)"
node packages/agent-daemon/scripts/check-memory-upgrade.mjs "$LEGACY_ENTRY" --schema
node packages/agent-daemon/scripts/check-memory-upgrade.mjs "$LEGACY_ENTRY" --sidecar "$SIDECAR"
node scripts/diagnostics/stdio-settings-lifecycle.mjs "$SIDECAR"
node scripts/diagnostics/stdio-memory-lifecycle.mjs "$SIDECAR"
```

编译引擎的两项 stdio 诊断均通过。记忆诊断执行 23 轮对话，捕获 23 个发往本地测试服务的请求，覆盖切换、编辑、置顶、重启、长文本整条跳过、敏感过滤、冲突、搜索、清空与本地向量检索。真实运行了引擎与嵌入模型。生成接口为本机可检查请求的测试端点，未调用外部生成模型。这里没有验证生成质量、已安装版本、原生 WebView 或读屏体验。

### 历史同步的对照检查

[同步测试](../../packages/agent-daemon/src/system/history-sync.test.ts)将合成标识分别放入任务事件、旧的记忆通知与审批嵌套字段，拦截本机引擎构造的同步请求并检查序列化内容。修改前这些标识会进入批次。修改后，常规提示、公开步骤和文件名仍存在，测试标识和记忆事件类型均不再出现。普通 WebSocket 无权接收记忆刷新通知，[连接测试](../../packages/agent-daemon/src/transport/runtime/memory-events.test.ts)单独检查已鉴权 stdio、普通连接、远程配对和未鉴权连接。这组测试只说明被测字段得到处理。用户对话和模型回复中的文字仍受原有历史同步策略约束，不能推导生产环境中曾经发生数据外泄。

## 性能抽样

以下为本次工作区顺序执行的一轮样本。压力数据和主集不同，不能横向换算指标。10 万行的迁移、重建和内存开销仍需在低配设备上评估。

| 规模和路径 | 写入或迁移 | 混合查询 P50 / P95 | 近似索引 Recall@10 | 峰值 RSS |
| --- | ---: | ---: | ---: | ---: |
| 1 万条流式导入 | 1,068 ms | 12.02 / 14.54 ms | 99.30% | 326 MiB |
| 10 万条旧表迁移 | 10,324 ms | 26.26 / 36.16 ms | 98.75% | 598 MiB |

- 每组 72 个查询，Recall@10 比较近似索引与精确向量查询。这个数字只反映索引近似误差。单独测量的 10 万行索引重建耗时 5,073 ms。
- 管理接口在内存 SQLite 上各测 30 次，包含结果序列化。1 万行的首页、下一页、唯一标识符搜索和大量匹配搜索 P95 分别为 4.75、4.55、11.53、8.40 ms。10 万行分别为 39.99、40.23、112.73、75.04 ms。未计入磁盘、进程间通信和界面绘制。
- 在模型已加载、索引尚未生成时，1 万和 10 万行的首查都仅执行一次查询编码，分别耗时 5.57 和 6.11 ms。随后分批建索引共耗时 574 ms 和 7,629 ms。10 万行的单次调度 P95 为 5.67 ms，最长 22.88 ms。两组建索引后的跨语言查询均命中。首查期间可以使用基础结果，尚未完成的向量索引不会用于正式排序。
- 这些测量不覆盖 30 次冷启动、3 × 1,000 次并发混合读写、Windows、磁盘耗尽与完整宿主渲染矩阵，无法推导所有平台的 P95。

在 `packages/agent-daemon` 下运行，使用合成数据和独立临时路径。不要将个人资料目录传给压测工具。

```sh
unset RAG_BENCH_REPLAY
node --import tsx scripts/benchmark-rag.mjs 10000 --stream --holdout
node --import tsx scripts/benchmark-rag.mjs 100000 --legacy --holdout
node --import tsx scripts/memory-eval/browse.mjs
node --import tsx scripts/memory-eval/warmup.mjs 10000
node --import tsx scripts/memory-eval/warmup.mjs 100000
```

## 全仓回归

根目录依次构建 SDK、跑类型检查、测试和账本核验。macOS 的文件系统边界测试需要允许的临时目录。使用 `/private/tmp` 下的新目录，避免将系统默认的 `/private/var` 当作白名单路径。保留原有路径保护。

```sh
pnpm --filter @myagent/protocol-sdk build
node packages/agent-daemon/scripts/memory-eval/rpc.mjs
pnpm run typecheck --force --concurrency=2
TMPDIR="$(mktemp -d /private/tmp/ocira-memory-tests.XXXXXXXX)" VITEST_MAX_WORKERS=3 pnpm run test --force --concurrency=1 --env-mode=loose
python3 docs/memory-v2/verify.py
```

本轮类型检查 7/7 个任务通过，测试 5/5 个任务通过，均未读取 Turbo 缓存。协议 SDK 117 条、引擎 1,736 条、桌面端 684 条、命令行 2 条通过，合计 2,539 条通过。引擎另有 12 条跳过。五项任务包含 SDK 构建，不能将任务数解读为所有工作区各自运行了测试。
