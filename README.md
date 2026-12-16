# Ocira — 一个账号、三端同额度的 AI 工程平台

> **One Account · Cloud Gateway · Local Execution**
> 强模型拆解规划、多专家并行执行、本机沙箱审批执行；云端只负责账号、计费与模型供给。

[![monorepo](https://img.shields.io/badge/monorepo-pnpm%20%2B%20turborepo-blue)](package.json)
[![desktop](https://img.shields.io/badge/desktop-Tauri%202%20%2B%20Rust-orange)](apps/desktop)
[![engine](https://img.shields.io/badge/engine-Node%20%2B%20AI%20SDK-green)](packages/agent-daemon)
[![mobile](https://img.shields.io/badge/mobile-React%20Native%20%2B%20Expo-blueviolet)](apps/mobile)
[![version](https://img.shields.io/badge/version-v0.2.25-lightgrey)](https://github.com/hwx-1/ocira/releases)

中文 · English（待补）

Ocira 是一个面向 AI 工程场景的多端协作平台：本机执行引擎负责读写文件、跑终端命令与沙箱审批，云端负责账号、计费与模型供给，桌面端、Web、手机端与 CLI 共享同一份账号与额度。强推理模型拆解规划、编码模型并行执行、便宜模型跑量，本机 Agent CLI（Claude Code / Codex / Gemini CLI / Kimi CLI / Antigravity）的订阅也能直接复用。

[下载桌面端](https://github.com/hwx-1/ocira/releases/latest) · [文档索引](#文档) · [快速开始](#快速开始)

![桌面端工作台](docs/screenshots/desktop-four-features-chat.png)

---

## 特性

| 特性 | 界面 |
| :--- | :--- |
| **桌面端工作台**：对话、任务、文件、群聊、设置一体化；侧栏聚合专家、模型、插件、记忆与 Bots。 | ![桌面端工作台](docs/screenshots/desktop-four-features-chat.png) |
| **内置编辑器 + Diff 审阅**：多标签 Monaco + ⌘P 快速打开；文件写入以左右对比内联呈现，支持逐块接受、拒绝回传专家重规划。 | ![编辑器](docs/screenshots/desktop-editor-review.png) |
| **任务线程与 DAG 编排**：主控强模型拆解结构化 DAG，入度为 0 的节点并行执行；验证门禁报错时动态插入修复与复测节点。 | ![任务线程](docs/screenshots/desktop-task-thread.png) |
| **群聊与任务板**：群内 @ 定向派发或让启用的 Bot 并行执行；任务板支持发布、认领、汇报、完成的完整闭环，条件 UPDATE 保证并发认领互斥。 | ![群聊](docs/screenshots/desktop-group-chat.png) |
| **Bots 单聊与会话内派发**：在侧栏打开 Bot 使用其 SOUL、MEMORY 和模型多轮对话；切换到「执行任务」后派发到独立工作树，审批入口与结果回到会话。 | ![Bots](docs/screenshots/desktop-bots-panel.png) |
| **Web 官网与下载**：Next.js 15 官网，`/api/download` 永远 302 到最新 Release 资产，发版无需改官网。 | ![官网](docs/screenshots/web-landing-full.png) |
| **Web 纯对话工作台**：浏览器不该也不能碰用户磁盘；读写本机文件与执行终端命令明确引导至桌面端。 | ![Web 工作台](docs/screenshots/web-app-desktop-chat.png) |
| **移动端（iOS）**：React Native + Expo，云端对话、远程操作桌面端、终端镜像、电脑操控、记忆管理；端到端加密（AES-256-GCM）与 Expo Push 离线通知。 | ![移动端设计稿](design/mobile/previews/04-chat@2x.png) |

**开箱即用还有：**

- **插件内核 v2**：12 类核心能力（Storage / SessionStore / Sandbox / Approval / AgentLoop / DagScheduler / QueueScheduler / ModelProvider / ToolProvider / SkillProvider / Transport / Ui）拆为独立、可声明依赖、可热替换的内置插件；兼容 DeepSeek Harness / Cordis 插件（首期支持 tools / skills / llm / models / config / events / effect / logger 服务子集）。
- **MCP 服务器接入**：`mcp.tool` 命名空间，外部 MCP 工具与本机工具统一调度。
- **技能包插件**：Markdown frontmatter 声明领域与能力包，chokidar 热加载，支持文件夹或 zip 安装。
- **Git worktree 隔离**：并行任务在独立 worktree + 独立分支上执行，完成后一键应用或整体丢弃。
- **后台长命令与系统级守护**：detached 进程组、日志落盘、offset 增量读、kill 进程组；macOS 注册为用户级 LaunchAgent。
- **断线续传**：所有任务级事件先写入 SQLite 环形缓冲，重连后按 `lastSeq` 补拉；引擎重启自动清理上一进程遗留状态。
- **并发治理**：任务级信号量 + 节点级限流 + 工作区文件锁 + 丢失更新防护 + 全链路取消。
- **三层记忆**：global（用户长期偏好）/ project（当前项目约定）/ bot（岗位经验），按需拼装进主控提示词。
- **桌面宠物**：8 个内置 + 1 个自定义，任务状态驱动显示。
- **视觉看板**：Agent 协同条、任务节点详情抽屉、群聊视觉看板、电脑操控迷你窗口。
- **远程控制（手机 ↔ 桌面）**：扫码 / 配对码配对（5 分钟有效、最多 5 次试错），E2EE v2（X25519 配对 pin + HKDF 双向密钥 + 严格递增 counter），中继只转发密文；支持任务列表同步（快照 + 行增量）、事件流订阅与补拉、终端镜像（只读输出 + 输入租约）、审批推送。
- **电脑操控**：让模型在已授权应用里截屏 / 点击 / 输入 / 按键 / 滚动；每个动作强制人工审批（审批策略「从不询问」也不放行）；仅 macOS（screencapture + osascript）。
- **Worker 体系**：把外部 agent CLI（Claude Code / Codex / Gemini / Kimi / 自定义命令）跑在真 PTY 里，首条指令走 argv 槽位，后续用 bracketed paste 注入；多 worker 并行 + 邮箱（mailbox）协作。
- **浏览器工具**：内置浏览器面板打开 URL + 按浏览器安全策略抓取网页正文供模型阅读；遵守设置页黑白名单。
- **语音输入**：桌面端录音 → 本机 whisper 优先，其次 openai-compatible 端点；两者都没有时明确报错。
- **外部会话导入**：幂等导入外部工具会话历史（工具类型 + 外部 ID 派生固定会话 ID，重复导入不产生重复条目）。
- **云端历史同步**：三端云端对话与任务历史、私有附件（OSS）。

---

## 支持的模型与 Agent

**四类模型供给：**

| 供给类型 | 说明 |
| :--- | :--- |
| 官方目录 | 引擎主目录 `~/.myagent/official-models.json`（兼容仓库当前目录），标记 official，不可删除仅可禁用；平台厂商 Key 只存云端，绝不下发。 |
| BYOK 自带 Key | 走本机直连厂商，不经云网关、永远免费。 |
| 本机 Ollama | 零 Key，本地模型。 |
| 本机 Agent CLI | Claude Code / Codex / Gemini CLI / Kimi CLI / Antigravity 等，复用用户已有订阅与登录态；只读非敏感配置，绝不读取或回传 Key / Token。 |

**插件与扩展：**

- **插件内核 v2**：遵循 DeepSeek Harness「万物皆可插件」原则，12 类核心能力可替换；兼容 DSH / Cordis 插件（首期支持 tools / skills / llm / models / config / events / effect / logger 服务子集，`dsh` 子进程宿主）。
- **MCP 服务器**：`mcp.tool` 命名空间，外部 MCP 工具与本机工具统一调度。
- **技能包**：Markdown frontmatter 声明领域与能力包，chokidar 热加载，支持文件夹或 zip 安装。
- **专家目录**：Markdown frontmatter 声明领域、技能、能力包与验收清单；改文件即热加载，支持在线新建与导入导出。

---

## 安装

### 桌面端 — macOS / Windows

- **GitHub Releases**：[macOS universal `.dmg`](https://github.com/hwx-1/ocira/releases/latest) · [Windows NSIS `-setup.exe`](https://github.com/hwx-1/ocira/releases/latest)
- **官网下载**：访问官网首页，下载按钮自动指向最新 Release 资产（`/api/download?platform=mac|windows`）。
- **应用内更新**：Tauri Updater 自动检查并下载增量更新。

### 移动端 — iOS（源码构建）

移动端当前需从源码构建（React Native + Expo）：

```bash
pnpm mobile:start            # Expo 开发服务器（apps/mobile 需先 npm install）
pnpm mobile:ios              # 构建并运行 iOS 模拟器
pnpm mobile:ios:device       # 真机 Debug（需连接 Metro）
pnpm mobile:ios:release      # 真机 Release（不依赖 Metro）
```

### 从源码运行

```bash
pnpm install
pnpm relay:dev          # cloud-relay（PGlite + 控制台验证码，端口 9600）
pnpm daemon:dev         # 本机引擎（端口 9527）
pnpm --filter @myagent/web dev   # Web（端口 3000）
pnpm desktop:dev        # 桌面端（端口 1420）
```

1. 打开 Web → `/login` 注册（验证码看 cloud-relay 控制台）→ 自动进入 `/app` 纯对话工作台。
2. 手机端：App 内服务器地址填 `http://127.0.0.1:9600`（模拟器与 Mac 共享回环），同一账号登录即可对话。
3. 桌面端：`pnpm desktop:dev` → 登录云账号 → 本机引擎收到会话 → 可用官方模型 + 本机文件读写。

---

## 架构全景

### 分层视图

```text
+======================================================================================+
| 第 6 层：客户端表现与交互层 (Multi-Platform Clients)                                   |
|  ├─ [Web]      Next.js 15 + React 19 + Tailwind + shadcn/ui  官网 + /app 纯对话工作台  |
|  ├─ [CLI]      Ink 5 (React for CLI)  终端 TUI、Y/N 快捷审批、队列与认领命令           |
|  ├─ [Desktop]  Tauri 2 (Rust) + Vite + Monaco  对话 / 任务 / 文件 / 编辑器 / 设置     |
|  └─ [Mobile]   共享 React 页面 (iOS / Android Expo，鸿蒙 ArkWeb + ArkTS)     |
+==========================================|===========================================+
                                           | JSON-RPC 2.0（Request/Response + Event Stream）
                                           v
+======================================================================================+
| 第 5 层：跨端通信与网络穿透层 (Transport Abstraction)                                  |
|  ├─ [本机 stdio] 桌面端持有引擎子进程，零端口（MYAGENT_TRANSPORT=stdio）               |
|  ├─ [本机 WS]    CLI / 服务化部署：ws://127.0.0.1:9527，端口单实例守卫 + /health       |
|  ├─ [云端 HTTPS] Web / 手机端直连 cloud-relay /v1/ai/*（Bearer accessToken）           |
|  └─ [云端中继]   /v1/remote/ws 按配对 id 转发密文帧（E2EE），中继不见明文              |
+==========================================|===========================================+
                                           v
+======================================================================================+
| 第 4 层：多专家协同 DAG 编排与自愈引擎 (Agent & Orchestrator Runtime)                  |
|  ├─ [主控规划] 强推理模型读取专家目录，拆解结构化 DAG 依赖图                            |
|  ├─ [拓扑并发] 入度为 0 的节点并行执行，上下文精准隔离注入                              |
|  ├─ [权限隔离] 按专家 allowedTools 白名单物理裁剪工具集                                 |
|  ├─ [自愈闭环] 验证门禁捕获报错 → 动态插入修复节点与复测节点（最多 2 次）               |
|  └─ [并发治理] 任务级信号量 + 节点级限流 + 全链路取消 + 共享队列认领                    |
+==========================================|===========================================+
                                           | 能力路由请求 (tier / logicalModelId)
                                           v
+======================================================================================+
| 第 3 层：多模型聚合路由引擎 (Model Pool Gateway)                                       |
|  ├─ [智能路由] 按能力标签 (reasoning/coding/fast/vision/tool_use/structured_output)   |
|  ├─ [负载均衡] 同逻辑模型多通道加权轮询，突破单 Key 并发限制                            |
|  ├─ [熔断降级] 连续失败 3 次熔断 60 秒，按 fallbackIds 无感切换备用通道                |
|  ├─ [供给多样] 官方目录 / BYOK 自带 Key / 本机 Ollama / 本机 Agent CLI 复用订阅        |
|  └─ [统一适配] Vercel AI SDK 屏蔽 Anthropic / OpenAI / Google / Azure / Bedrock 差异  |
+==========================================|===========================================+
                                           | 受限沙箱工具调用
                                           v
+======================================================================================+
| 第 2 层：本地安全沙箱与审计持久化层 (Workspace Sandbox & Storage)                      |
|  ├─ [文件沙箱] 工作区边界校验（防软链 / 路径穿越）→ Unified Diff → 挂起审批 → 原子落盘 |
|  ├─ [终端沙箱] node-pty 伪终端 → 只读白名单放行 / 高危挂起审批锁                       |
|  ├─ [OS 沙箱]  macOS Seatbelt 三档：read-only / workspace-write / full-access         |
|  ├─ [后台作业] detached 长命令、日志落盘、offset 增量读、kill 进程组                  |
|  ├─ [隔离执行] Git worktree 独立分支，任务完成后一键应用或整体丢弃                     |
|  └─ [本地存储] SQLite (WAL) 持久化会话、DAG、审批、事件回放缓冲、模型通道、Token 审计  |
+==========================================|===========================================+
                                           v
+======================================================================================+
| 第 1 层：商业化云端与自动化分发基建 (Cloud & CI/CD)                                    |
|  ├─ [账号] 邮箱验证码免密 + GitHub/Google OAuth + 双 Token 旋转会话                   |
|  ├─ [计费] 套餐周期发放算力点、余额预检、原子扣减、兑换码、人工调账                   |
|  ├─ [云网关] OpenAI 兼容 /v1/ai/*，SSE 透传 + usage 计量，平台 Key 只存服务端         |
|  ├─ [远程中继] /v1/remote/ws 按配对 id 转发密文帧（E2EE），中继不见明文                |
|  └─ [分发] GitHub Actions：macOS/Windows 矩阵打包、main 推送自动部署 relay + web      |
+======================================================================================+
```

### 四条设计主张

| 主张 | 含义 |
| :--- | :--- |
| **核壳分离** | 所有执行逻辑下沉到无头引擎（Daemon），Web / 桌面 / CLI / 手机只做展示与遥控。壳可以随便换，核不用重写。 |
| **协议唯一真源** | 跨端消息体、专家配置、DAG 状态机、模型能力枚举统一沉淀在 `protocol-sdk`，用 zod 运行时强校验。 |
| **本机执行，云端供给** | 读写文件、跑终端命令只在用户自己的机器上；云端只做账号、计费与模型目录供给。平台厂商 Key 永不下发。 |
| **人机协同而非全自动** | 写文件与高危命令必须挂起等人工放行；只读操作直接通过。风险分级，而不是一刀切。 |

### 端 × 能力 × 连接方式

| 端 | 能力 | 连接方式 |
| :--- | :--- | :--- |
| Web（`/app`） | 纯对话（对齐 ChatGPT 网页版） | 浏览器直连 cloud-relay |
| 手机端（iOS） | 云端对话 + 远程操作桌面端（配对 + E2EE） | App 直连 cloud-relay（HTTPS + `/v1/remote/ws` 中继） |
| 桌面端 | 对话 + 读写本机文件 + 跑任务 + 审批 + 内置编辑器 | 本机引擎（stdio 零端口 / WS 9527） |
| CLI | 终端内全功能（含队列认领、闪电审批） | 本机引擎 WS |

---

## 商业化

### 账号体系

- **邮箱验证码免密登录**（未注册邮箱自动建号）+ **GitHub / Google OAuth**（同邮箱自动合并账号）。
- **双 Token 会话**：`accessToken` 为 JWT（HS256，默认 15 分钟，客户端临期静默续期）；`refreshToken` 为不透明随机串（默认 30 天），每次刷新旋转作废旧值，服务端只存 SHA-256 摘要；旧 token 重放 → 吊销该用户全部会话。
- 桌面端浏览器授权走 `auth/oauth/desktop-start | desktop-poll | desktop-cancel`，回调暂存会话、桌面端一次性取走。
- 本地 personal 模式（本机访问密码解锁）原样保留，与云账号互不依赖。

### 计费

| 概念 | 口径 |
| :--- | :--- |
| 算力点（credits） | 统一计量单位（整数），模型费率 = 每 1K 输入 / 输出 token 折算点数 |
| 套餐 | free（10 万点 / 30 天）· pro（200 万点 / 30 天，¥49）· team（1000 万点 / 30 天，¥199） |
| 周期发放 | 惰性结算：访问账单或发起请求时跨周期自动发放；付费到期自动降回 free |
| 扣减 | 请求前预检余额（免费模型放行）→ 请求后按上游 usage 原子扣减；允许小幅透支，下次请求 402 拦截 |
| 收款 | 当前兑换码运营；订单表与下单 / 确认接口已预留，接支付时由回调触发同一发放逻辑 |
| 计费开关 | 默认关闭（不校验余额、不扣点，便于自建 / 演示环境）；设 `MYAGENT_ENFORCE_CREDITS=1` 恢复计费 |
| BYOK | 用户自带 Key 走本机引擎直连厂商，不经云网关、永远免费 |

### AI 云网关

- `GET /v1/ai/models` 模型目录（含费率）；`POST /v1/ai/chat/completions` 对话（SSE 流式，自动注入 `stream_options.include_usage`）。
- 同一公开 ID 下可配多个等价通道，相同上游账号的并发与冷却状态共享，首个有效 SSE 事件前可切换备用通道。

### 安全红线

> **平台厂商 Key 只存云服务器**（`official-models.json`，权限 600），绝不下发到本地或浏览器。
> 用户侧只持有平台签发的 accessToken；兑换码与 refreshToken 服务端只存 SHA-256 摘要。
> 本机 Agent CLI 接入只读取非敏感配置字段，绝不读取或回传 API Key / OAuth Token。

---

## 路线图

### 近期：把「能跑」变成「好用」

| 方向 | 计划 |
| :--- | :--- |
| **代码感知增强** | 引入 `tree-sitter` AST 解析生成紧凑型 Repo Map，提升超大型代码库的上下文命中率与 Token 节省率 |
| **专家模板库** | 沉淀前端架构、数据库调优、单元测试、安全审计等开箱即用专家包，配合插件安装形成生态 |
| **编辑器深化** | 编辑器内 AI 快捷操作、多文件联动重构、诊断信息与任务上下文打通 |
| **Windows 补齐** | OS 级隔离（受限 Token + Job Object 或 WSL2）、原生防休眠与 toast 通知、服务化脚本实机验证 |
| **更新源可达性** | 解决 GitHub 网络不可达导致更新检查失败的问题（镜像源 / 自建更新服务） |

### 中期：把「自用」变成「可交付」

| 方向 | 计划 |
| :--- | :--- |
| **生产部署** | Supabase 连接串、OAuth 应用凭证、Resend 发信、HTTPS 域名与反代；预检必须全绿才上线 |
| **代码签名与公证** | 接入 Apple Developer 证书与 Windows 代码签名证书，消除安装拦截 |
| **在线支付** | 订单表与发放逻辑已预留，接入时只加「创建支付单 + 回调验签」两段（Stripe / 微信 / 支付宝） |
| **合规** | 企业主体认证、算法备案与大模型登记材料申报 |
| **可观测性** | 模型通道质量看板、任务耗时与失败归因、成本归因到任务 / 专家维度 |

### 远期：把「单机」变成「规模」

| 方向 | 计划 |
| :--- | :--- |
| **全平台移动端** | iOS、Android、HarmonyOS NEXT 共享页面和云端协议；按 [对齐验收清单](docs/mobile-parity.md) 验证系统能力、签名和发布 |
| **跨机器共享队列** | 当前队列与认领在单引擎内闭环；多机场景需设计跨实例同步与租约机制（等真实多机需求出现再做） |
| **云端执行（可选）** | 保留「本机执行」为默认；未来为无本机环境的用户提供云端沙箱执行，但平台 Key 永不下发与本机优先两条原则不变 |
| **多租户与团队协作** | 团队套餐下的成员 / 项目 / 专家共享与权限模型，审计日志导出 |

### 明确不做的事

- **不做明文中继与设备注册表。** 远程控制的中继只转发密文（E2EE），不解析、不存储业务帧；设备配对由宿主签发配对码，不做云端设备注册。
- **不让浏览器碰用户磁盘。** Web 端保持纯对话，读写文件与执行命令只在桌面端。
- **不把平台厂商 Key 下发到任何客户端。** 这是安全红线，不因便利性妥协。
- **不在客户端里写业务逻辑。** 壳只做展示与遥控，执行逻辑一律在引擎。

---

## 仓库结构

```text
my-agent-platform/
├── apps/
│   ├── web/            Next.js 15 官网 + /app 纯对话工作台
│   ├── desktop/        Tauri 2 外壳 + Monaco 编辑器（src-tauri 为 Rust 侧）
│   ├── cli/            Ink 5 终端界面
│   ├── cloud-relay/    账号 + 计费 + AI 云网关 + 远程中继（migrations/ 为唯一 schema 真源）
│   ├── mobile/         React Native 移动端（云端对话 + 远程操作）
│   └── terminal-agent/ 终端 Agent（直连云网关，自带工具循环与人工审批）
├── packages/
│   ├── protocol-sdk/   跨端契约唯一真源（rpc / model-pool / expert / dag / cloud / billing / auth / remote / bots / plugin-kernel）
│   └── agent-daemon/   无头执行引擎（model-pool / orchestrator / sandbox / system / transport / db / plugin-kernel / dsh / mcp / skills / workers）
├── docs/               设计手册与 41 张全端截图
├── design/             移动端设计稿与预览图
├── scripts/            冒烟测试、版本 bump、发布、远控 E2EE 向量
├── release/            历史发布产物留档（不入库）
└── .github/workflows/  自动发版 / 构建发布 / 自动部署
```

---

## 快速开始

本地三端跑通见 [安装 → 从源码运行](#从源码运行)。以下是日常开发命令：

### 常用命令

```bash
pnpm dev                     # 全量开发模式
pnpm build                   # 全量构建
pnpm typecheck               # 全量类型检查
pnpm relay:smoke             # 账号 / 会话安全端到端冒烟
pnpm --filter @myagent/cloud-relay smoke:billing   # 计费端到端冒烟
pnpm --filter @myagent/cloud-relay check:prod      # 上线预检（实测数据库连通与表结构）
pnpm desktop:build           # 打包桌面端（含 sidecar 编译）
pnpm mobile:start            # 移动端 Expo 开发服务器（apps/mobile 需先 npm install）
pnpm mobile:ios              # 构建并运行 iOS 模拟器
pnpm --filter @myagent/daemon service install      # 引擎注册为 macOS LaunchAgent
```

### 常用环境变量（引擎）

| 变量 | 默认 | 说明 |
| :--- | :--- | :--- |
| `MYAGENT_HOME` | `~/.myagent` | 数据主目录（db / experts / logs / uploads） |
| `MYAGENT_TRANSPORT` | `ws` | `stdio` = 桌面端持有的零端口子进程 |
| `SANDBOX_MODE` | `workspace-write` | OS 沙箱档位（macOS Seatbelt 生效） |
| `SANDBOX_ALLOW_NETWORK` | `1` | 前两档下是否放行网络 |
| `APPROVAL_TIMEOUT_MS` | `1800000` | 中风险审批超时（0 禁用；高风险永不超时） |
| `MAX_CONCURRENT_TASKS` | `3` | 全局并发任务上限 |
| `MAX_NODES_PER_TASK` | `4` | 单任务并发节点上限 |
| `TASK_QUEUE_AUTO` | `1` | 共享队列自动派发开关 |
| `TASK_EVENT_BUFFER_SIZE` | `20000` | 事件回放缓冲条数 |

---

## 文档

| 文档 | 内容 |
| :--- | :--- |
| [移动端三端对齐验收](docs/mobile-parity.md) | iOS、Android、HarmonyOS NEXT 路由清单、原生能力与测试矩阵 |
| [桌面编辑器迁移](docs/desktop-editor-migration.md) | 从 VS Code、Cursor、Codex 迁移配置和项目，预览、撤销及兼容范围 |
| [BLUEPRINT_AND_FRAMEWORK.md](docs/BLUEPRINT_AND_FRAMEWORK.md) | 六层技术框架全景、业务链路数据流、四阶段演进蓝图 |
| [BASELINE_AND_PROGRESS.md](docs/BASELINE_AND_PROGRESS.md) | 五项工程基线、模块进度总览、待完成清单 |
| [ACCOUNT_AND_CLOUD.md](docs/ACCOUNT_AND_CLOUD.md) | 账号体系设计、三端链路、本地跑通与生产部署清单 |
| [BILLING_AND_GATEWAY.md](docs/BILLING_AND_GATEWAY.md) | 计费模型、接口清单、兑换码运营、云网关供给配置 |
| [OFFICIAL_MODEL_POOL.md](docs/OFFICIAL_MODEL_POOL.md) | 官方模型目录与供给机制（目录层 / 供给层 / 兜底层） |
| [SANDBOX_AND_BACKGROUND.md](docs/SANDBOX_AND_BACKGROUND.md) | 沙箱体系、后台运行、断线续传、并发治理、共享队列 |
| [OVERVIEW.md](docs/OVERVIEW.md) | 旧版 README 归档（v0.2.9 时期的长篇设计文档） |
| `docs/screenshots/` | 41 张全端界面截图 |
| `design/mobile/previews/` | 移动端设计稿与预览图 |

---

## 社区与支持

- **GitHub Issues**：提交反馈或 bug 报告 → [hwx-1/ocira/issues](https://github.com/hwx-1/ocira/issues)
- **Show Support**：[Star](https://github.com/hwx-1/ocira) 这个仓库以关注我们的进展。

---

## 贡献

欢迎贡献！请先 fork 仓库，创建特性分支，提交更改后发起 Pull Request。

- 确保代码通过 `pnpm typecheck` 与 `pnpm test`。
- 依赖变更必须同步 `pnpm-lock.yaml`（否则 CI `--frozen-lockfile` 会失败）。
- 改协议必须同步更新移动端契约类型 `apps/mobile/src/lib/types.ts`。

---

## 许可证

本仓库暂未附带开源许可证（LICENSE 文件缺失），所有包均为 `private: true`。如需开源，请先补充 LICENSE 文件。
