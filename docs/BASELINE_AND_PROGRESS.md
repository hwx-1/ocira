# MyAgent Platform — 开发基线与当前开发进度

> **文档状态**：V1.0 基线冻结  
> **更新日期**：2026-12-07  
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
* **高危挂起审批**：凡涉及写/删文件（`fs.writeFile`）或非只读白名单终端命令（`pty.execCommand`），必须挂起当前 DAG 节点（`waiting_approval`），生成全局唯一 `approvalId` 并广播至所有在线终端（PC/手机/CLI），收到明确 `approve` 指令后方可落盘执行。

### 5. 双模环境切换基线（Personal vs Commercial）
* **自用模式（`personal`）**：支持 Tailscale 虚拟局域网内网直连（`0.0.0.0:9527`）、环境变量/本地 SQLite 存储自带 API Key，零服务器成本运行。
* **商业模式（`commercial`）**：预留云端中继网关（Cloud Relay）穿透接口、中心化模型池计费流水（`usage_logs`）及合规备案公示位。

---

## 二、 Monorepo 模块划分与当前开发进度总览

当前工程采用 **pnpm + Turborepo + TypeScript (ESM)** 架构组织，整体核心骨架已完成 **85%** 的代码落地：

| 模块路径 | 模块定位 | 核心技术栈 | 当前状态 | 已完成功能明细 |
| :--- | :--- | :--- | :--- | :--- |
| **`packages/protocol-sdk`** | 跨端共享契约与协议层 | TypeScript + Zod | ✅ **100% 完成** | • `rpc.ts`：JSON-RPC 2.0 请求与事件广播定义<br>• `model-pool.ts`：逻辑模型、能力标签与通道状态视图<br>• `expert.ts`：自定义专家配置结构与系统工具白名单<br>• `dag.ts`：DAG 任务图与节点状态机 Schema |
| **`packages/agent-daemon`** | 无头后台执行引擎（大脑与手脚） | Node.js + Vercel AI SDK + `node-pty` + `better-sqlite3` | ✅ **95% 完成** | • `db/sqlite.ts`：会话、DAG 节点、审批记录、Token 审计与持久化通道表<br>• `model-pool/gateway.ts`：Orca 聚合路由、加权轮询、熔断降级与主动健康探针<br>• `experts/loader.ts`：监听 `experts/*.md` 热加载、在线新建落盘与工具白名单物理过滤<br>• `orchestrator/dag-engine.ts`：主控强模型拆解 DAG、多专家并发调度与报错自愈闭环<br>• `sandbox/`：路径防逃逸文件 Diff 生成 + `node-pty` 伪终端与高危命令挂起审批锁 |
| **`apps/web`** | 双模产品官网 + 纯对话台 + 远程控制审批中心 | Next.js 15 + React 19 + Tailwind CSS + shadcn/ui | ✅ **95% 完成** | • `LandingShowcase.tsx`：Evose.ai 级深空网格聚光灯官网、3 步交互演示框、Bento 能力矩阵与双轨定价<br>• 纯对话工作台：Vercel AI SDK 流式对话、Markdown 代码高亮、GFM 表格、一键复制及「派发到桌面端执行」<br>• 桌面控制与审批中心：DAG 拓扑可视化看板、红绿着色 Diff 预览、在线创建自定义专家弹窗<br>• `ModelPoolManager.tsx`：Orca 模型池可视化监控、在线增删改通道与实时连通性测试 |
| **`apps/cli`** | 终端原生交互界面（对齐 Claude Code） | Ink 5 (React for CLI) + `ws` | ✅ **90% 完成** | • 自动绑定当前终端目录 (`process.cwd()`)<br>• 实时渲染 DAG 节点矩阵与流式输出<br>• 支持快捷键 `Y`（放行）/ `N`（拒绝）闪电审批 |
| **`apps/desktop`** | 跨平台原生桌面外壳与安装包构建 | Tauri 2 + Rust + Vite + GitHub Actions | ✅ **85% 完成** | • Rust 侧实现 Sidecar 进程拉起与系统托盘常驻保活（关闭窗口不杀后台引擎）<br>• 配置 macOS (`.dmg`) 与 Windows NSIS 安装向导 (`-setup.exe`) 构建脚本与 GitHub Actions 流水线 |
| **`apps/cloud-relay`** | 商业化云端账号体系 + 跨端消息中继网关 | Node.js + `ws` + `jose` + Supabase Postgres（开发期内嵌 PGlite） | ✅ **90% 完成** | • 账号层：邮箱+密码注册（验证码激活）、GitHub / Google OAuth、双 Token 会话（JWT accessToken + 旋转式 refreshToken，重放检测全端下线）<br>• 数据层：`migrations/001_init.sql` 唯一 schema 真源，生产 Supabase / 开发 PGlite 双驱动<br>• 中继 Hub：桌面 Daemon 出站 WSS（deviceToken）↔ 手机/Web（accessToken），按 userId 硬隔离路由 JSON-RPC 与事件广播<br>• 审批离线推送：Bark / Telegram / 飞书 Webhook 秒级唤醒<br>• 端到端冒烟测试 `scripts/smoke-relay.mjs` 全绿 |
| **`apps/mobile-ios`** | iOS 原生远程控制端（对齐 Codex Remote 体验） | SwiftUI + URLSessionWebSocketTask + Keychain | ✅ **v0.1 落地** | • 账号：邮箱注册/登录、双 Token Keychain 持久化与静默续期<br>• 远控：设备发现与切换、任务列表、DAG 时间线实时流、审批放行/拒绝（Diff 预览）、worktree 变更审查与应用、追加指令续跑<br>• 韧性：WSS 指数退避重连 + seq 断线补拉 + approval.list 对账、前台回归重建连接<br>• 契约：Swift 模型与 protocol-sdk 逐字段对齐<br>• 交互层：筛选/搜索/滑动停止/上下文菜单、时间线跟随开关、高风险二次确认、Diff 按文件分组审查、续跑建议 chip、深色模式、设计系统组件（DesignSystem.swift）<br>• 验证：`pnpm ios:uitest` 三项 UI 自动化全部通过（远控主流程：筛选→Diff应用→审批放行→续跑→停止；Keychain 杀进程重启持久化；深色模式），协议层审批→沙箱落盘链路亦验证通过 |

---

## 三、 待完成事项清单（Backlog）

1. ~~**移动端离线推送唤醒（Webhook 通知钩子）**~~：✅ 已落地（cloud-relay 中继侧：审批挂起且无在线客户端时推送 Bark / Telegram / 飞书，用户可在 Web「账号与设备」页配置个人渠道）。
2. ~~**商业化公网中继网关（`apps/cloud-relay`）**~~：✅ 已落地（账号体系 + WebSocket 路由转发；断线补拉复用 Daemon 的 task_events/approval 持久化回放，无需独立离线队列；规模化后可加 Redis 做横向扩展）。剩余：生产部署（Supabase 连接串 + OAuth 应用凭证 + Resend 发信 + HTTPS 域名）。
3. **代码签名与公证（Code Signing & Notarization）**：商业发版前接入 Apple Developer 证书与 Windows 代码签名证书。
4. **原生移动端 App**：✅ iOS 端已先行落地（`apps/mobile-ios`，SwiftUI 原生，复用 cloud-relay 账号与中继契约）；Android / 纯血鸿蒙后续按 Flutter-OH 一套代码补齐，APNs / 厂商系统级 Push 通道待接入。
5. **云端计费中心**：基于 `usage_logs` 升级为云端实时余额扣减与订阅制计费（cloud-relay 账号体系已就绪，可直接挂接）。
