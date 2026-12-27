# MyAgent Platform — 开发基线与当前开发进度

> **文档状态**：V1.0 基线冻结  
> **更新日期**：2026-12-09  
> **架构定位**：演进式双模全栈 AI 工程平台（Day 1 极客自用闭环 -> Day 100 商业化零重写）

---

## 一、 核心开发基线（Engineering Baselines）

为确保代码库在从“个人本地调试”向“公网多租户商业化”演进时不发生推倒重写，所有开发工作必须严格遵守以下五项架构基线：

### 1. 核壳分离基线（Core-Shell Decoupling）
* **规则**：所有核心执行逻辑（模型池路由、DAG 编排、伪终端沙箱、文件系统 Diff、SQLite 审计）全部下沉至无头后台守护进程 `packages/agent-daemon`。
* **禁止事项**：严禁将业务逻辑耦合进 Web 页面（Next.js）、桌面外壳（Tauri Rust）或终端 UI（Ink）中。所有客户端仅作为状态展示与远程遥控器，通过标准协议驱动 Daemon。

### 2. 协议契约唯一真源基线（Single Source of Truth）
* **规则**：所有跨端通信消息体（JSON-RPC 2.0）、自定义专家配置 Schema、DAG 节点状态机定义及模型能力枚举，必须统一沉淀在 `packages/protocol-sdk` 中并通过 `zod` 进行运行时强校验。
* **禁止事项**：严禁在子包中私自硬编码非标 WebSocket JSON 结构。

### 3. 模型路由抽象基线（Model Agnostic & Orca Pool）
* **规则**：上层编排器与自定义专家必须通过逻辑能力标签（`reasoning` / `coding` / `fast` / `vision` / `tool_use`）或逻辑模型 ID 请求 `ModelPoolGateway`。
* **高可用要求**：必须支持多 Key 加权轮询（Weighted Round-Robin）、连续失败 3 次触发 60 秒滑动窗口熔断，以及按 `fallbackIds` 自动无感降级。

### 4. 物理级权限隔离与人机协同基线（Sandbox & Human-in-the-Loop）
* **权限最小化**：自定义专家在调用大模型时，必须按其声明的 `allowedTools` 白名单物理裁剪工具集，未授权工具对模型不可见。
* **高危挂起审批**：凡涉及写/删文件（`fs.writeFile`）或非只读白名单终端命令（`pty.execCommand`），必须挂起当前 DAG 节点（`waiting_approval`），生成全局唯一 `approvalId` 并广播至所有在线终端（桌面端 / CLI），收到明确 `approve` 指令后方可落盘执行。

### 5. 双模环境切换基线（Personal vs Commercial）
* **自用模式（`personal`）**：支持 Tailscale 虚拟局域网内网直连（`0.0.0.0:9527`）、环境变量/本地 SQLite 存储自带 API Key，零服务器成本运行。
* **商业模式（`commercial`）**：云端账号 + 计费 + OpenAI 兼容 AI 云网关（`apps/cloud-relay`），三端共用同一账号与额度；本机执行能力只在桌面端。

---

## 二、 Monorepo 模块划分与当前开发进度总览

当前工程采用 **pnpm + Turborepo + TypeScript (ESM)** 架构组织，整体核心骨架已完成 **85%** 的代码落地：

| 模块路径 | 模块定位 | 核心技术栈 | 当前状态 | 已完成功能明细 |
| :--- | :--- | :--- | :--- | :--- |
| **`packages/protocol-sdk`** | 跨端共享契约与协议层 | TypeScript + Zod | ✅ **100% 完成** | • `rpc.ts`：JSON-RPC 2.0 请求与事件广播定义<br>• `model-pool.ts`：逻辑模型、能力标签与通道状态视图<br>• `expert.ts`：自定义专家配置结构与系统工具白名单<br>• `dag.ts`：DAG 任务图与节点状态机 Schema |
| **`packages/agent-daemon`** | 无头后台执行引擎（大脑与手脚） | Node.js + Vercel AI SDK + `node-pty` + `better-sqlite3` | ✅ **95% 完成** | • `db/sqlite.ts`：会话、DAG 节点、审批记录、Token 审计与持久化通道表<br>• `model-pool/gateway.ts`：Orca 聚合路由、加权轮询、熔断降级与主动健康探针<br>• `experts/loader.ts`：监听 `experts/*.md` 热加载、在线新建落盘与工具白名单物理过滤<br>• `orchestrator/dag-engine.ts`：主控强模型拆解 DAG、多专家并发调度与报错自愈闭环<br>• `sandbox/`：路径防逃逸文件 Diff 生成 + `node-pty` 伪终端与高危命令挂起审批锁 |
| **`apps/web`** | 官网 + 纯对话工作台（对齐 ChatGPT 网页版） | Next.js 15 + React 19 + Tailwind CSS + shadcn/ui | ✅ **95% 完成** | • `/`：深空网格聚光灯官网、Bento 能力矩阵、套餐定价（云服务下发）与合规公示<br>• `/app`：纯对话工作台——云网关模型目录与选择、SSE 流式对话、Markdown 代码高亮、GFM 表格、一键复制；**不接触本机文件**<br>• 账号与账单：登录/注册、账号面板、账单与订阅（套餐/余额/用量/兑换码）<br>• `/login` · `/download` · `/auth/desktop-done`（桌面端浏览器授权回跳）· `/privacy` · `/terms` · 404 / error / robots / sitemap |
| **`apps/cli`** | 终端原生交互界面（对齐 Claude Code） | Ink 5 (React for CLI) + `ws` | ✅ **90% 完成** | • 自动绑定当前终端目录 (`process.cwd()`)<br>• 实时渲染 DAG 节点矩阵与流式输出<br>• 支持快捷键 `Y`（放行）/ `N`（拒绝）闪电审批 |
| **`apps/desktop`** | 跨平台原生桌面外壳 + 内置 AI 编辑器（对齐 Cursor）与安装包构建 | Tauri 2 + Rust + Vite + Monaco + GitHub Actions | ✅ **90% 完成** | • Rust 侧以 stdio 子进程托管本机引擎（零端口）与系统托盘常驻保活（关闭窗口不杀后台引擎）<br>• **编辑器模式**：文件树 + 多标签 Monaco（本地打包、深浅色跟随外壳）+ ⌘P 快速打开（子序列匹配，索引 30s 缓存）+ ⌘S 保存 + 状态栏；引擎 `fs.writeFile` 审批以左右对比内联审阅，支持**逐块接受**（只写入选中的 hunk，其余保留磁盘原样）、拒绝回传专家重规划，磁盘被并发改动时退回补丁视图；补丁合并逻辑 `unified-diff` 有 9 条 vitest 单测<br>• 本机访问密码解锁 + 云账号登录，云会话经 `cloud.session` 推给引擎；配置 macOS (`.dmg`) 与 Windows NSIS 安装向导 (`-setup.exe`) 构建脚本与 GitHub Actions 流水线（Bun 编译单文件 Sidecar） |
| **`apps/cloud-relay`** | 商业化云端账号体系 + 计费 + AI 云网关 | Node.js + `jose` + Supabase Postgres（开发期内嵌 PGlite） | ✅ **90% 完成** | • 账号层：邮箱验证码免密登录、GitHub / Google OAuth、双 Token 会话（JWT accessToken + 旋转式 refreshToken，重放检测全端下线）<br>• 数据层：`migrations/*.sql` 唯一 schema 真源，生产 Supabase / 开发 PGlite 双驱动<br>• AI 云网关：`/v1/ai/models` + `/v1/ai/chat/completions`（SSE 透传、usage 计量、余额预检与原子扣减）<br>• 端到端冒烟测试 `scripts/smoke-account.mjs` / `smoke-billing.mjs` 全绿 |
| **`apps/ios`** | iOS 客户端 | Expo + React Native | 独立工程 | 原生导航、iOS 视图、APNs 和 Xcode 生成检查 |
| **`apps/android`** | Android 客户端 | Expo + React Native + Kotlin | 独立工程 | 系统文件选择、文档预览、通知渠道、FCM 和 Gradle 生成检查 |
| **`apps/harmony`** | HarmonyOS NEXT 客户端 | Stage + ArkTS + ArkWeb | 独立工程 | 离线资源、原生桥接和 Push Kit |
| **`packages/mobile-shared`** | 移动端云端对话与远程操作 | TypeScript + React | 三端共享 | • 账号：邮箱验证码免密登录、双 Token 安全存储与静默续期<br>• 对话：云网关模型目录与费率、模型选择记忆、多轮上下文、SSE 流式回复、Markdown 渲染、中途停止、清空会话<br>• 远程操作：扫码 / 粘贴链接配对桌面宿主，中继 WebSocket + AES-256-GCM 端到端加密；任务列表与进度、审批处理、追加指令、停止任务、变更 diff 与后台命令输出<br>• 韧性：流式请求带请求标识（旧请求收尾不覆盖新状态）、停止/清空立即放弃当前流、远控断线指数退避重连、换号或登出作废本机配对<br>• 契约：TS 类型与 protocol-sdk / 云网关逐字段对齐（`src/lib/types.ts`） |

---

## 三、 待完成事项清单（Backlog）

1. **云端账号与 AI 云网关（`apps/cloud-relay`）**：✅ 已落地（账号体系 + 双 Token 会话 + `/v1/ai` 云网关 + 算力点计费）。剩余：生产部署（Supabase 连接串 + OAuth 应用凭证 + Resend 发信 + HTTPS 域名）。
2. **三端同账号（Web / 桌面端 / 手机端）**：✅ 已落地。Web 与手机端直连云网关纯对话；桌面端本机引擎 + 云账号会话，读写本机文件与任务执行只在桌面端。云端不承载任何设备注册、跨端中继或离线推送。
3. **代码签名与公证（Code Signing & Notarization）**：商业发版前接入 Apple Developer 证书与 Windows 代码签名证书。
4. **移动端 App** 分别在 iOS、Android 和 HarmonyOS NEXT 真机上按[逐页清单](mobile-parity.md)验收权限、通知、输入法和后台恢复。
5. **云端计费中心**：✅ 已落地（套餐周期发放、余额预检、按 usage 原子扣减、兑换码与人工调账）。剩余：接入在线支付（需商户资质）。
