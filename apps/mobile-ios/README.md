# MyAgent iOS — 手机端远程控制（对齐 Codex Remote 体验）

> SwiftUI 原生 · iOS 17+ · 云端中继优先
> 手机是控制面：代码始终跑在 Mac 上的 `agent-daemon`，iPhone 通过 `cloud-relay` 按账号路由 JSON-RPC 与事件。

## 功能（v0.1）

- **账号**：邮箱 + 密码注册（验证码激活）/ 登录；双 Token 会话存 Keychain，accessToken 临期自动静默续期
- **设备**：自动发现账号名下桌面设备，在线状态实时推送，多设备切换
- **任务列表**：状态筛选 chip（全部/执行中/待审批/已完成/失败，带计数）、搜索（需求/目录/分支）、下拉刷新、骨架屏加载、左滑停止/复制、长按上下文菜单
- **任务详情**：需求气泡 → 执行计划卡片（DAG 节点实时状态 + 进度条 + 可展开流式输出/复制）→ 审批卡片 → 终态横幅；终端输出聚合查看；时间线跟随开关 + 「N 条新进展」一键回到底部
- **审批**：高/中风险分级（高风险放行需二次确认）、终端命令与文件 Diff 预览、放行/拒绝异步态与触觉反馈、等待时长；首页审批中心聚合全部待审批，支持全部拒绝
- **变更审查**：worktree Diff 按文件分组折叠（+/- 行数统计）、复制 Diff、底部应用/丢弃操作栏（均带二次确认）
- **追加指令**：任务完成后原地续跑（task.followUp 多轮），建议 chip 快捷填入、键盘发送键直发；执行中可停止（二次确认）
- **派发**：需求字数统计、最近项目目录快捷 chip、工作树/本地隔离切换
- **设置**：外观（跟随系统/浅色/深色）、服务器地址格式校验、连接状态、退出登录确认
- **断线韧性**：WSS 自动重连（指数退避），重连后按 seq 补拉事件 + approval.list 对账；前台回归自动重建连接
- **设计系统**：`Views/DesignSystem.swift` 统一令牌（Theme 语义色自适应深色）、触觉反馈、按压卡片、状态徽标、空状态、骨架屏、Diff 解析器；关键控件带 accessibilityIdentifier

## UI 自动化测试

`MyAgentUITests` target 在模拟器内跑完整交互链路（无需 Mac 解锁）：

```bash
pnpm ios:uitest   # build-for-testing → 重签 → test-without-building
```

覆盖：登录 → 首页审批横幅 → 筛选 chip → 审批中心放行 → worktree Diff 审查与应用 →
建议 chip 续跑 → 停止 → Keychain 杀进程重启持久化 → 深色模式切换。
截图落在 `/tmp/myagent-uitest-*.png`，xcresult 在 `/tmp/myagent-uitest.xcresult`。
前置：relay/daemon/mock 三服务在线 + 演示数据（见「端到端联调」）。

## 契约对齐

Swift 模型与 `packages/protocol-sdk` 唯一真源逐字段对齐（`Core/Models.swift`）：

| Swift | protocol-sdk |
| :--- | :--- |
| `CloudSession / CloudUser / CloudDevice` | `cloud.ts` |
| `TaskRow` | daemon `db/sqlite.ts`（task.list 结果） |
| `DagPlan / DagNodePlan` | `dag.ts` |
| `ApprovalItem / ApprovalPayload` | `rpc.ts` approval.required / approval.list |
| `WorktreeDiffResult` | `rpc.ts` |
| 中继信封 `{kind:"rpc"/"event"/...}` | `cloud.ts` RelayClientRequest / RelayToClient |

**修改协议时必须同步更新 `Core/Models.swift` 与 `Core/AppModel.swift` 的事件分支。**

## 本地跑通（模拟器）

```bash
# 1. 起中继（仓库根目录）
pnpm relay:dev

# 2. 起带云链路的桌面端（deviceToken 来自 Web「账号与设备」页或 scripts/ios-e2e-setup.mjs）
CLOUD_RELAY_URL=http://127.0.0.1:9600 CLOUD_DEVICE_TOKEN=<token> pnpm daemon:dev

# 3. 构建 + 重签 + 装进模拟器
pnpm ios:build     # xcodebuild 后自动执行 scripts/ios-resign.sh 注入 entitlements
xcrun simctl boot "iPhone 17 Pro"   # 或任一可用机型
pnpm ios:install
```

**Keychain 签名坑（务必保留重签步骤）**：Xcode 对模拟器 ad-hoc 签名会剥离
entitlements（即使配置了 `CODE_SIGN_ENTITLEMENTS` / `DEVELOPMENT_TEAM`），
缺 `application-identifier` 时 Keychain 静默失败（-34018）、重启丢会话。
`scripts/ios-resign.sh` 在构建后手动注入；entitlements 里**不要**加无 Team
前缀的 `keychain-access-groups`，否则 SpringBoard 拒绝启动。真机走 Xcode
自动签名，无需重签。

App 内默认服务器 `http://127.0.0.1:9600`（模拟器与 Mac 共享回环网络）。
注册验证码开发期输出在 cloud-relay 控制台。设备绑定沿用 Web「账号与设备」页流程。

## 端到端联调（无 API Key 环境）

专家节点带平台工具时不走本机 CLI 通道（gateway 设计约束），需要真实 API
通道。没有云端 Key / Ollama 时可用确定性 Mock 驱动审批链路：

```bash
node scripts/mock-model-server.mjs          # 127.0.0.1:9700，OpenAI-compatible
node scripts/ios-e2e-setup.mjs              # 注册账号/设备 + 导入本机 CLI（规划器用）
node scripts/relay-call.mjs models.createLogicalModel '{"id":"mock-coder","displayName":"Mock Coder（联调）","capabilities":["coding","reasoning","fast","tool_use"],"contextWindow":8000,"fallbackIds":[]}'
node scripts/relay-call.mjs models.addEndpoint '{"endpointId":"ep-mock","logicalModelId":"mock-coder","providerType":"openai-compatible","baseUrl":"http://127.0.0.1:9700/v1","actualModelName":"mock-coder","apiKey":"mock","weight":100,"enabled":true}'
node scripts/relay-call.mjs models.toggleEndpoint '{"endpointId":"ep-local-ollama","enabled":false}'
node scripts/relay-call.mjs task.start '{"prompt":"创建 approval-test.txt 写一行 ok","workspace":"/tmp/myagent-e2e-repo","isolation":"local"}'
node scripts/relay-call.mjs approval.list   # 规划完成后出现 fs.writeFile 审批（含 unifiedDiff）
```

注意事项：
- daemon 每次重启会内存种子 `ep-local-ollama`（11434 未启动会 ECONNREFUSED），重启后需再禁用
- 中风险审批默认 30 分钟超时自动拒绝；演示可设 `APPROVAL_TIMEOUT_MS=0` 永久等待
- `relay-call.mjs` / `ios-e2e-setup.mjs` 会自动用 refreshToken 续期并回写 `/tmp/myagent-ios-session.json`
- 联调账号 `ios-e2e@myagent.dev` / `ios-e2e-pass-2026`，设备凭证在 `/tmp/myagent-ios-device.json`（deviceToken 仅创建时返回一次）

## 真机与生产

- 真机：Xcode 打开工程选你的 Team 签名；服务器地址填 Mac 的 Tailscale IP 或公网 HTTPS 域名
- 生产：`Info.plist` 的 ATS 目前为开发期放宽（允许 http），发版前收紧为仅 HTTPS + 本地例外
- 推送：离线审批唤醒当前复用 relay 侧 Bark / Telegram / 飞书；APNs 原生推送在 Backlog

## 已知边界（v0.1）

- 纯对话模式（chat.send）未接入，聚焦任务远控
- OAuth 登录（GitHub / Google）未接入，邮箱密码可用
- 审批卡片在任务时间线与审批中心双入口，处理结果多端实时同步