<p align="center">
  <img src="./apps/desktop/public/icon.png" width="84" height="84" alt="Ocira">
</p>

# Ocira

**在电脑上交给 Agent 一项开发任务，在手机上看进度、处理审批，回到编辑器逐行审查改动。**

Ocira 把对话、代码编辑、终端和 Git 工作树放在同一个项目里。你可以让一个 Agent 先读代码、给出修改计划，也可以让多个 Bot 在不同分支上并行工作。文件和命令由项目所在的电脑处理，模型推理由你选择的服务提供。

[下载桌面版](https://github.com/hwx-1/ocira/releases/latest) · [第一次使用](#第一次使用) · [连接手机](#连接手机) · [从源码运行](#从源码运行) · [排查问题](#排查问题) · [开发与贡献](#开发与贡献)

## 第一次使用

| 电脑 | 架构 | 安装包文件名结尾 |
| --- | --- | --- |
| Mac，芯片为 Apple M 系列 | ARM64（aarch64） | `macOS_Apple-Silicon-M-Series_arm64.dmg` |
| Mac，处理器为 Intel | x64（x86_64） | `macOS_Intel_x64.dmg` |
| Windows，处理器为 Intel 或 AMD | x64（x86_64） | `Windows_x64-setup.exe` |

Mac 在苹果菜单 → 关于本机查看芯片或处理器。Windows 在设置 → 系统 → 系统信息查看系统类型。目前没有 32 位 x86 安装包。

**Mac 首次打开**　当前默认构建采用本地签名，未经过 Apple 公证。如果提示无法验证开发者，请先核对来源及 [GitHub Release](https://github.com/hwx-1/ocira/releases/latest) 中的 SHA-256，然后按 [Apple 官方指引](https://support.apple.com/zh-cn/102445) 在「系统设置 → 隐私与安全性」确认。若提示「已损坏」或摘要不匹配，请停止安装并反馈版本号和芯片型号。无需关闭系统安全保护。

1. **安装并登录。** 在 [Releases](https://github.com/hwx-1/ocira/releases/latest) 选择对应的 `.dmg` 或 `-setup.exe`。安装包自带执行引擎，无需另装 Node.js、Bun 或启动服务。桌面端通过系统浏览器登录，入口取决于网关启用的 GitHub 或 Google 授权。
2. **添加一个项目。** 首次进入可从 VS Code、Cursor 或 Codex 迁移，也可以跳过。在侧栏「项目」旁点 **+**，先选一个已有提交、工作区干净的 Git 仓库。
3. **选择模型。** 在「新建任务」的模型选择器中选择可用模型。没有合适的模型时，点「管理模型 → 添加模型」，填入供应商或协议、API 地址、模型 ID 和自己的 API Key。先确认该模型支持工具调用。提交真实代码前，了解[哪些数据会离开电脑](#架构与数据边界)。
4. **选择执行位置与权限。** 第一次建议选「工作树隔离」和只读权限。把下面这段发给 Agent：

> 只读检查当前项目，不修改文件、不安装依赖。找出一条已有测试覆盖的业务路径，列出入口文件、关键函数和对应测试。指出一个尚未覆盖的失败分支，解释为什么值得补测。

先按回复中的路径打开文件，确认它找对了位置。如果建议合理，确认工作树隔离仍然开启，切回工作区可写权限，继续追问：

> 给刚才的失败分支补一条回归测试。先说明为什么现有测试没有覆盖，再做最小修改。只运行相关测试，给出实际执行的命令、结果和修改过的文件。不要推送。

执行中可以展开步骤、查看命令输出并批准或拒绝请求。完成后打开「查看变更」核对差异和测试结果，再决定是否「应用到工作区」。**应用到工作区不等于推送到远端。** 在本地检查 `git status` 和暂存区后，再按项目的提交流程处理。

> 如果只想讨论方案，使用「对话」即可。聊天素材默认不自动写入项目。需要保存时，在「设置 → 一般」开启「自动保存聊天素材」，只读模式下暂停保存。

**同时查看多个项目的文件。** 在新建任务的「项目目录」中多选文件夹，或点击最近项目旁的添加按钮。可以让 Agent 一次读取多个目录中的文件，例如「只读对比前端和后端的接口定义」。在右侧「文件」面板按 `⌘P`（Windows 用 `Ctrl+P`），勾选文件后按回车，可一次打开最多 8 个标签页。[目录范围与批量读取](./docs/task-workspaces.md#同时访问多个文件)

工作树只隔离主项目。在工作树模式下使用附加目录时，每次派发都要确认允许直接修改这些目录。非 Git 文件夹请选择「本地目录」。未选项目且未设置默认目录时，引擎会为每个任务分配独立文件夹。[执行位置、失败后的草稿与客户端升级说明](./docs/task-workspaces.md)

## 一个人或多个 Bot

| 你要做的事 | 在哪里做 | 如何检查结果 |
| --- | --- | --- |
| 读代码、修问题、补测试 | 新建任务，选择项目、模型与执行位置 | 展开执行步骤，核对命令输出、文件差异和测试结果 |
| 让不同角色协作 | 在「专家库」管理角色，用「机器人」配置 Bot，拉入群聊 | 从群任务板查看认领者、进度与待审批事项，点进某个 Bot 看独立工作区 |
| 梳理并行任务 | 在对话中打开悬浮执行视图 | 「协作流程图」看前后依赖，「Agent 认领图」看谁在处理哪一步 |
| 审阅改动 | 打开编辑器、终端和代码变更面板 | 逐文件看差异、添加行级批注，决定保留还是丢弃工作树改动 |
| 复用工具和偏好 | 管理记忆、技能、插件与 MCP 工具 | 检查生效范围、服务来源和权限；需要时关闭自动记忆或删除记录 |

例如，给一个项目加「导出 CSV」：让一个 Bot 实现导出，另一个 Bot 负责中文、逗号和换行的测试样例。先约定列名和顺序，两边就可以并行；等接口稳定后，再安排集成测试。群聊里的讨论不会自动合并两份代码。

### 换电脑时恢复 Bot

1. 更新前请检查 SOUL 和技能中没有敏感信息。在旧电脑上更新桌面端并登录，点击侧栏的「Bots」，等顶部显示「Bot 已备份至账号」。旧版 Bot 如果无法确定归属，选中它并点「添加到账号」。
2. 在新电脑选择**同一网关、同一账号**登录。列表会自动补齐已备份的 Bot，无需配对或逐个导入。备份完成后，旧电脑可以离线。
3. 在新电脑重新选择项目并检查模型是否可用。恢复的 Bot 使用内置运行器和人工审批。需要的本机模型、连接器、MCP 和自动化请单独配置。

点「Bots」右上角的刷新按钮可立即重试。已存在的同 ID Bot 不会被覆盖。删除 Bot 会删除账号备份，其他电脑已有的副本仍然保留。[备份范围、冲突与自托管升级](./docs/ACCOUNT_AND_CLOUD.md#桌面-bot-备份与换机)

<details>
<summary>查看群聊与审批示例</summary>

![演示项目的群聊：两位 Bot 分开执行任务，命令审批出现在对应任务下](./docs/screenshots/desktop-group-chat.png)

截图使用演示项目。遇到审批时，先核对提出请求的 Bot、项目路径和命令，再决定是否放行。

</details>

### 模型、文档与迁移

- **模型。** 支持网关提供的模型，也能配置 OpenAI 兼容接口、Anthropic、Google Gemini 等个人服务。编辑已有模型时可以更改名称、接口或图片识别标记。标记只告诉 Ocira 如何调用模型，不会给上游增加视觉能力。更换协议或地址后需要重新输入密钥。
- **文档。** 桌面端可从 DOCX、PPTX、PDF、TXT、Markdown、CSV 提取文本，并按场景生成 Markdown、Word、PDF 或 PPTX。支持同时导出多种格式、合并版与分篇指南，以及在回复中预览 Markdown。每条最多 4 个附件，文档每份不超过 6 MiB，图片每张不超过 8 MiB。扫描件应先做 OCR；生成文件默认留在当前电脑。[格式、限制与保存方式](./docs/desktop-documents.md)
- **编辑器迁移。** 从「设置 → 导入 → 从其他编辑器迁移」手动扫描、预览、确认。只导入支持的设置与项目，历史记录按来源和格式单独选择。不会接管原编辑器的账号、密钥、钩子或扩展。[支持范围与撤销](./docs/desktop-editor-migration.md)
- **项目对话备份。** JSON 导出是明文；分享前检查消息正文。导入生成只读快照，不覆盖现有对话、不恢复执行，也不自动写入记忆。[备份格式与上限](./docs/project-conversation-archive.md)

## 连接手机

手机上有「对话」「任务」「设置」三个入口。可以只用云端对话；需要在电脑上执行任务时，再配对桌面端。

1. 在电脑和手机上选择**同一网关**，登录**同一账号**。让电脑保持联网、唤醒，桌面引擎保持运行。
2. 在桌面打开「设置 → 连接 → 远程操作」，开启后先核对「同步范围」。**开放的工作区留空表示全部已注册项目**；只需查看时，关闭任务下发、审批和远程终端权限。
3. 点「生成配对码」。在手机「设置 → 已配对设备」扫码，或粘贴完整的配对链接。配对码默认 5 分钟有效且只能用一次。不要把二维码或链接发到群聊或问题单。
4. 从「任务」页选择在线电脑，展开项目查看最近对话、任务和待审批项。终端默认以查看为起点，输入需要另外取得输入权；当前的电脑操控功能只支持 macOS 宿主，还需要系统权限与人工授权。

**电脑不在线时**仍可查看已同步的云端历史，但不能从历史页发送命令、审批或应用变更。升级后看不到旧设备时，点「重新验证配对」；无法验证归属的配对会保留但不展示。[配对迁移与设备切换](./packages/mobile-shared/PAIRING.md)

本地通知依赖应用与连接状态。进程被系统回收后能否收到提醒，还要看 APNs、FCM 或华为 Push Kit 的配置和真机验证结果。

## 平台与交付

| 平台 | 实现与用途 | 获取方式 |
| --- | --- | --- |
| macOS / Windows | Tauri 2 + React；本机执行引擎、编辑器、终端、Git 与 Bot 协作 | [桌面发布页](https://github.com/hwx-1/ocira/releases)。macOS 按芯片提供 Apple Silicon 与 Intel 安装包；Windows 为 x64 安装向导 |
| Web | Next.js；账号、云端会话、历史及配对后的远程操作 | [工作台源码](./apps/web/src/app/app) · [远程入口](./apps/web/src/app/remote) |
| iOS | Expo / React Native；共享页面与业务状态 | [Xcode 构建与签名](./apps/ios/README.md) |
| Android | Expo / React Native；系统选择器、原生文档读取与通知渠道 | [开发包、内测 APK 与商店 AAB](./apps/android/README.md) |
| HarmonyOS NEXT | Stage 工程；ArkWeb 渲染 HAP 内的离线资源，ArkTS 接入系统能力 | [DevEco 构建与签名](./apps/harmony/README.md) |

移动端以源码和各平台构建说明为准，桌面 Release 不包含手机安装包。三端共用 14 个业务页面与 2 个布局；原生权限、输入法、推送和后台恢复仍需分平台验收。鸿蒙版不依赖 APK 或远程托管页面。[移动端逐页验收清单](./docs/mobile-parity.md)

## 架构与数据边界

```mermaid
flowchart LR
    D["桌面工作区"] <-->|"stdio · JSON-RPC"| A["本机 Agent 引擎"]
    A --> P["项目文件 · Git 工作树 · 终端"]
    A --> S["SQLite · 本机设置"]
    A -->|"个人模型"| M["模型服务"]
    A <-->|"登录、历史同步与远程连接"| R["Cloud Relay"]
    W["Web / 手机"] <-->|"HTTPS / WSS"| R
    R -->|"云端模型"| M
    R --> C["账号 · 历史 · 附件存储"]
```

**本机执行指的是工具在哪里运行。** 发给模型的提示、代码片段、工具结果和附件内容仍可能离开设备。处理私有项目之前，先核对使用的模型服务、同步范围和组织的数据政策。

| 数据或操作 | 所在位置与控制方式 |
| --- | --- |
| 项目和运行状态 | 本机引擎默认使用 `~/.myagent`，可用 `MYAGENT_HOME` 改变。SQLite 保存执行状态；旧开发目录已有的数据文件可能被优先沿用 |
| 任务与历史 | 登录云账号后，引擎会在后台同步符合条件的对话、任务、事件、审批和部分附件。**关闭远程操作不等于关闭历史同步** |
| Bot 备份 | 登录后，账号名下的 Bot 基本设定、SOUL.md 和专属技能会自动上传到网关。网关能读取这些文本。私人 Bot 记忆、项目绑定、连接凭证与自动化不在备份中 |
| 远程操作 | 默认关闭。启用并配对后，操作消息在设备间加密，由中继转发；桌面离线时支持离线 E2EE 指令邮箱排队（恢复在线自动投递）、云端回退执行及跨多机分布式租约队列 |
| 执行权限 | 默认工作区可写、允许网络、按风险审批。工作树隔离的是 Git 改动；三端在只读/工作区可写模式下统一按探针启用对标 Codex 的 OS 级隔离（macOS Seatbelt / Linux bubblewrap / Windows 受限令牌+Job Object 或 WSL2）并保护 `.git` 与代理配置目录只读；探针未通过时 fail-closed 回退至人工审批 |
| 外部扩展 | 插件、MCP 服务、环境初始化脚本和钩子可能执行程序或连接外部服务；只为可信项目和服务启用必要能力 |

设备遗失时，在电脑的「已配对设备」中撤销该设备；如需立即停止全部远程访问，关闭桌面端远程操作。服务密钥、签名材料和含私人信息的日志不要提交到仓库。

## 从源码运行

下文按使用目标分开启动，**不必同时启动所有应用**。除非另有说明，命令从仓库根目录运行。准备好 Git；主工作区按桌面 CI 使用 Node.js 22 和 pnpm 9.15.0；移动端两个 npm 项目单独使用 Node.js 24。

```sh
git clone https://github.com/hwx-1/ocira.git
cd ocira
pnpm install --frozen-lockfile
pnpm --filter @myagent/protocol-sdk build
```

### 桌面工作区

另需 Rust stable、平台对应的 Tauri 2 原生构建依赖，以及 **Bun ≥ 1.3.14**。macOS 准备 Xcode 命令行工具；Windows 准备 MSVC C++ 构建工具和 WebView2。

```sh
pnpm --filter @myagent/desktop build:sidecar
pnpm desktop:dev
```

看到侧栏底部出现账号栏后按首次使用流程登录。修改引擎源码后，重新构建 Sidecar 并重启桌面端。只运行 Vite 不会启动原生宿主。

- **开发运行**：桌面宿主通过标准输入输出连接随应用启动的引擎，不依赖 `9527` 端口。不要再对同一数据目录启动一个独立引擎。
- **生成安装包**：`pnpm desktop:build` 会重新编译 Sidecar 并构建 Tauri 安装包。默认还生成更新产物，需要更新签名私钥；只验证安装包时参考[无发布构建流程](./.github/workflows/verify-desktop.yml)。普通开发不需要发布私钥。

<details>
<summary>macOS 签名与发布检查</summary>

正式发布的 Intel 和 Apple 芯片版共用固定签名。GitHub Actions 在编译完成后从仓库 Secrets 读取 `OCIRA_MACOS_SIGNING_P12`（加密 PKCS#12 文件的 Base64）和 `OCIRA_MACOS_SIGNING_PASSWORD`，在临时钥匙串中签署主程序、引擎和插件运行时，打包结束后删除临时钥匙串。[签名脚本](./scripts/desktop-macos-signing.mjs)固定了证书的 SHA-256 指纹。缺少凭据、证书过期或指纹变化都会阻止发布。恢复构建时应使用原证书和私钥，同名新证书会改变签名身份。请勿将证书、私钥或密码提交到仓库。

从临时签名版首次升级时，macOS 可能再次要求授予屏幕录制、辅助功能或钥匙串访问权限。确认请求来自 Ocira 的 `agent-daemon` 后，在钥匙串提示中选择「始终允许」即可让后续同一签名身份的版本沿用授权。平台账号凭据保留在本机。系统定期确认、手动撤销权限或更换签名身份后可能仍需确认。参见 [Apple 的代码签名身份说明](https://developer.apple.com/library/archive/technotes/tn2206/_index.html)。

普通本地构建和拉取请求验证可使用 `signingIdentity: "-"` 校验完整性。此类构建的授权可能随每次编译失效。更新包的 `.sig` 仍由独立的 Tauri 更新密钥生成。固定自签名不提供 Apple 公证，站外分发的默认信任仍需 Developer ID 和 Apple 公证。

在 GitHub Actions 配置 Developer ID 时，将仓库变量 `APPLE_SIGNING_IDENTITY` 设为完整的 `Developer ID Application` 身份，将 Base64 编码的证书及私钥导出文件、导出密码、Apple 账号、App 专用密码和团队 ID 分别存入 Secrets 的 `APPLE_CERTIFICATE`、`APPLE_CERTIFICATE_PASSWORD`、`APPLE_ID`、`APPLE_PASSWORD`、`APPLE_TEAM_ID`。参考 [Tauri macOS 签名文档](https://v2.tauri.app/distribute/sign/macos/)。请勿将证书或密码提交到仓库。开启此模式后，凭据缺失、票据校验或 Gatekeeper 检查失败都会阻止上传。

在 Mac 上从仓库根目录运行 `node scripts/diagnostics/desktop-macos.mjs aarch64-apple-darwin --fixed-identity`，检查指定目标下的 DMG 与更新包。Intel 目标使用 `x86_64-apple-darwin`。仅验证开发安装包时将选项换成 `--installer-only`，验证正式公证时换成 `--developer-id`。脚本只读挂载 DMG，检查整包签名、三个可执行文件的架构、签名身份、版本和解包内容。在原生架构上还会使用临时数据目录测试引擎启动和重启。`node --test scripts/diagnostics/desktop-macos.test.mjs` 使用一次性测试证书和隔离钥匙串验证跨版本读取，无需发布密钥。

</details>

### Web 与云网关

仅需开发网页或云服务时，不必安装桌面构建工具。分别在两个终端启动服务。以下环境变量写法适用于 POSIX shell；PowerShell 可先用 `$env:CLOUD_RELAY_HOST = "127.0.0.1"` 设置变量。

```sh
# 终端 A：只监听本机
CLOUD_RELAY_HOST=127.0.0.1 pnpm relay:dev
```

```sh
# 终端 B：检查网关，再启动工作台
curl -fsS http://127.0.0.1:9600/healthz
pnpm --filter @myagent/web dev
```

健康检查应返回 `"status":"alive"`。打开 `http://localhost:3000/app`。开发环境不填数据库连接时使用本机 PGlite；未配置邮件服务时，验证码只打印在开发网关的终端里。**网关启动成功不代表已有可用模型。**

<details>
<summary>自托管：模型、账号、存储与生产检查</summary>

以 [Relay 环境变量样例](./apps/cloud-relay/.env.example) 为起点，在 `apps/cloud-relay/.env` 中配置服务端变量。不要把私钥、令牌或数据库连接写入任何 `NEXT_PUBLIC_*`、`EXPO_PUBLIC_*` 变量。

| 设置 | 用途 |
| --- | --- |
| `CLOUD_RELAY_HOST` / `CLOUD_RELAY_PORT` | 服务监听地址和端口。默认 `0.0.0.0:9600`，本地开发建议限制到回环地址 |
| `CLOUD_RELAY_PUBLIC_URL` / `WEB_APP_URL` | 网关和工作台对外地址，用于浏览器授权回调及跨域配置。生产环境使用 HTTPS |
| `NEXT_PUBLIC_CLOUD_API_URL` | Web 客户端的网关地址；本地默认 `http://127.0.0.1:9600`。在 Web 构建环境中设定 |
| `DATABASE_URL` / `AUTH_JWT_SECRET` | 生产 PostgreSQL 连接与会话签名密钥。开发数据默认位于 `~/.myagent-cloud-relay` |
| `OFFICIAL_MODELS_CONFIG` | 模型目录 JSON 文件的路径。参照[示例](./apps/cloud-relay/official-models.example.json)填写上游地址、模型 ID 与能力，通过 `apiKeyEnv` 引用服务端环境变量 |
| `SMTP_*` / `RESEND_API_KEY` | 生产验证码邮件。桌面浏览器授权还需配置对应的 GitHub 或 Google OAuth 应用 |

部署前执行 `pnpm --filter @myagent/cloud-relay check:prod`，检查反向代理是否支持 HTTPS、流式响应和 WebSocket 升级。真机上的 `127.0.0.1` 指手机自身；移动端应使用设备可访问、证书可信的网关。启动本机 Relay 不会自动改变已安装客户端的网关。

</details>

### 两种终端入口

| 入口 | 如何运行 | 连接目标 |
| --- | --- | --- |
| [交互式 CLI](./apps/cli) | 先在独立终端运行 `DAEMON_HOST=127.0.0.1 pnpm daemon:dev`，再运行 `pnpm cli` | WebSocket 引擎，默认连接 `ws://127.0.0.1:9527`；用 `AGENT_WORKSPACE` 明确指定工作目录 |
| [独立终端 Agent](./apps/terminal-agent) | `pnpm --filter @myagent/terminal-agent start --help` 查看登录和模型参数 | 直连云网关，自带工具调用循环；`OCIRA_CLOUD_URL` 默认指向本机 `9600` |

交互式 CLI 在 Git 仓库根目录下默认使用独立工作树。需要直接修改当前目录时，可以设置 `AGENT_ISOLATION=local`。设置 `AGENT_ISOLATION=worktree` 可要求使用工作树，无法创建时任务会报错。

独立引擎的默认绑定是 `0.0.0.0:9527`。本地使用请显式绑定 `127.0.0.1`，不要把执行端口直接暴露给公网。

### 移动端开发

使用 Node.js 24，在仓库根目录选择一个平台。安装命令会按各自的 npm 锁文件准备目标应用和[共享代码](./packages/mobile-shared/README.md)，无需安装其他客户端。

| 平台 | 首次安装 | 开发入口 | 本地验证 |
| --- | --- | --- | --- |
| [iOS](./apps/ios/README.md) | `pnpm ios:setup` | `pnpm ios:dev` 启动模拟器，`pnpm ios:device` 选择真机 | `pnpm ios:verify`、`pnpm ios:export` |
| [Android](./apps/android/README.md) | `pnpm android:setup` | `pnpm android:dev` 启动模拟器，`pnpm android:device` 选择真机 | `pnpm android:verify`、`pnpm android:export` |
| [HarmonyOS NEXT](./apps/harmony/README.md) | `pnpm harmony:setup` | `pnpm harmony:build` 生成离线资源，用 DevEco Studio 打开 `apps/harmony` | `pnpm harmony:typecheck`、`pnpm harmony:test` |

iOS 需要 Xcode 与 CocoaPods，Android 需要 JDK 与 Android SDK。两个 Expo 工程各自生成原生目录，导出命令仅生成 JS、资源和本地源映射。Android 内测 APK 与商店 AAB 见 [EAS 配置](./apps/android/eas.json)。鸿蒙使用 Stage 工程构建 HAP。离线推送按平台分别配置 APNs、FCM 或华为 Push Kit。

只启动 Metro 时使用 `pnpm ios:start` 或 `pnpm android:start`，原 `pnpm mobile:start` 默认启动 iOS。改动共享页面后可运行 `pnpm mobile:setup`、`pnpm mobile:typecheck` 和 `pnpm mobile:test`，再按[逐页清单](./docs/mobile-parity.md)比对三端产物。

手机端选中文档后，请确认预览中有正文。移动端对可读文本做限量预览，Office、PDF 等二进制文件可能只有名称与元信息。需要提取正文或生成可保存文件时，优先使用桌面端。

## 排查问题

| 现象 | 先检查什么 |
| --- | --- |
| 桌面一直在连接，或出现 `ENGINE_LOCKED` | 先查看引擎日志，确认是否有另一实例使用相同数据目录。退出重复实例再重试，不要直接删除数据库或锁文件 |
| 桌面没有登录按钮 | 检查网关能否访问、是否配置了 OAuth。Web 邮箱登录不会替桌面完成浏览器授权 |
| 模型可聊天却不能执行任务 | 核对模型 ID、工具调用能力、账号权限和可用通道。更换协议或 API 地址后重新填入匹配的密钥 |
| 收到截图却无法分析 | 确认所选模型实际支持图片输入，且个人模型已勾选图片识别。扫描 PDF 需要先做 OCR |
| 工作区里看不到 Agent 的改动 | 查看任务实际使用的分支和工作树；确认是否已选择「应用到工作区」，再检查暂存区 |
| 手机看得到历史却无法审批 | 云端历史只读。切到在线电脑，检查桌面端是否开放审批、允许该项目，以及配对是否仍有效 |
| 手机只在打开时收到通知 | 检查系统权限和通知渠道，再核对包内推送配置、服务端凭据及设备注册。在线通知与离线推送分开验证 |

## 开发与贡献

从对应入口开始查找实现，避免把同一条业务规则分别写进多个客户端。

| 位置 | 负责什么 |
| --- | --- |
| [apps/desktop](./apps/desktop) | 桌面工作区、编辑器、Tauri 宿主与 Sidecar 打包 |
| [packages/agent-daemon](./packages/agent-daemon) | 模型路由、任务编排、审批、文件、Git、终端、文档与本机持久化 |
| [packages/protocol-sdk](./packages/protocol-sdk) | 客户端和引擎共用的 RPC、事件、设置与类型约束 |
| [apps/cloud-relay](./apps/cloud-relay) · [apps/web](./apps/web) | 账号、模型网关、云端历史、中继和浏览器工作台 |
| [apps/ios](./apps/ios) | Expo Router 入口、iOS 导航与界面、APNs、Xcode 检查 |
| [apps/android](./apps/android) | Android 应用配置、原生文档模块、通知渠道与 FCM |
| [apps/harmony](./apps/harmony) | Stage 工程、ArkTS 系统桥、ArkWeb 与 Push Kit |
| [packages/mobile-shared](./packages/mobile-shared) | 共用页面、组件、状态、网关和设备通信 |

在根目录按改动范围选择检查。前两条覆盖 pnpm 工作区，移动端另跑上面的平台检查。

```sh
pnpm typecheck
pnpm test
node scripts/diagnostics/mobile-parity.mjs
```

最后一条不带参数时只检查路由和静态导入；要比对真实构建产物，按[跨端验证说明](./docs/mobile-parity.md)传入导出目录。原生签名、系统授权、离线推送、输入法和远控仍要用真机验证。

提交问题时请附上平台与版本、最小复现步骤、预期与实际结果，以及脱敏后的日志。提交代码时说明修改范围、执行过的检查和仍未覆盖的环境。涉及桌面端、引擎或协议的改动进入 `main` 后可能触发[桌面自动发版](./.github/workflows/auto-release-desktop.yml)，合并前应核对发布影响。

[任务执行与重试](./docs/TASK_EXECUTION.md) · [桌面设置验收](./docs/desktop-settings-validation.md) · [桌面构建与发布](./.github/workflows/release-desktop.yml) · [反馈问题](https://github.com/hwx-1/ocira/issues)

## 许可

仓库根目录尚未声明统一的项目许可证。第三方内容遵循各自的许可，例如 [Expo 许可声明](./packages/mobile-shared/LICENSE) 和 [Noto Sans SC 字体许可](./apps/desktop/src-tauri/notices/NotoSansSC-OFL.txt)。这些声明不代表整个仓库采用同一许可证。
