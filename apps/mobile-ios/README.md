# MyAgent iOS — 手机端对话

> SwiftUI 原生 · iOS 17+ · 纯对话
> 一个账号通 Web · 桌面端 · 手机端。手机端只做对话：直连 `cloud-relay` 云网关 `/v1/ai/*`；
> 读写本机文件、跑任务与审批只在桌面端（手机不接入任何设备）。

## 功能（v0.2）

- **账号**：邮箱 + 密码注册（验证码激活）/ 登录；双 Token 会话存 Keychain，accessToken 临期自动静默续期
- **对话**：云网关模型目录（`GET /v1/ai/models`，含费率）、模型选择（记忆上次选择）、多轮上下文、SSE 流式回复、Markdown 渲染、中途停止、清空会话
- **设置**：账号信息、外观（跟随系统/浅色/深色）、服务器地址格式校验、退出登录确认
- **韧性**：流式请求带请求标识，旧请求收尾不覆盖新请求状态；停止/清空/登出立即放弃当前流；前台回归自动刷新模型目录
- **设计系统**：`Views/DesignSystem.swift` 统一令牌（Theme 语义色自适应深色）、触觉反馈、按压卡片、空状态；关键控件带 accessibilityIdentifier

## 代码结构

```
MyAgent/
  MyAgentApp.swift        入口
  Core/Models.swift       CloudUser / CloudSession / CloudModel / ChatMessage / CloudErrorCode
  Core/CloudAPI.swift     /v1/auth/* REST + /v1/ai/* 云网关（模型目录 + SSE 流式对话）
  Core/AppModel.swift     @MainActor @Observable 全局状态（会话、模型、消息、流式生命周期）
  Views/AuthView.swift    登录 / 注册
  Views/ChatView.swift    对话界面 + 设置面板
  Views/DesignSystem.swift
```

工程使用 `PBXFileSystemSynchronizedRootGroup`，增删文件无需改 `project.pbxproj`。

## UI 自动化测试

`MyAgentUITests` target 在模拟器内跑完整交互链路（无需 Mac 解锁）：

```bash
pnpm ios:uitest   # build-for-testing → 重签 → test-without-building
```

覆盖：登录 → 发消息 → 收到流式回复；Keychain 杀进程重启持久化；深色模式切换。
截图落在 `/tmp/myagent-uitest-*.png`，xcresult 在 `/tmp/myagent-uitest.xcresult`。
前置：cloud-relay(9600) 在线且 `official-models.json` 已配置模型供给；账号 `ios-e2e@myagent.dev` 可用。

## 契约对齐

Swift 模型与 `packages/protocol-sdk` 唯一真源逐字段对齐（`Core/Models.swift`）：

| Swift | protocol-sdk / relay |
| :--- | :--- |
| `CloudUser / CloudSession` | `cloud.ts` |
| `CloudModel` | `/v1/ai/models` 响应（`id` / `display_name` / `pricing`） |
| `CloudErrorCode` | `cloud.ts` `CLOUD_ERRORS`（-33001 ~ -33009） |

**修改协议时必须同步更新 `Core/Models.swift` 与 `Core/AppModel.swift`。**

## 本地跑通（模拟器）

```bash
# 1. 起 cloud-relay（仓库根目录）
pnpm relay:dev

# 2. 构建 + 重签 + 装进模拟器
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
注册验证码开发期输出在 cloud-relay 控制台。

## 真机与生产

- 真机：Xcode 打开工程选你的 Team 签名；服务器地址填公网 HTTPS 域名
- 生产：`Info.plist` 的 ATS 目前为开发期放宽（允许 http），发版前收紧为仅 HTTPS + 本地例外

## 已知边界

- 只做对话；任务派发、审批、worktree 审查属于桌面端能力，手机端不提供
- OAuth 登录（GitHub / Google）未接入，邮箱密码可用
- APNs 原生推送未接入（手机端无后台任务，无需唤醒）
