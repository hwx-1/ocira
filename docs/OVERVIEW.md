# Ocira — 一个账号、三端同额度的 AI 工程平台

> ⚠️ **本文档为 v0.2.9 时期的 README 归档，内容可能已过期。最新信息以仓库根目录 [README.md](../README.md) 为准。**

> **One Account · Cloud Gateway · Local Execution**
> 强模型拆解规划、多专家并行执行、本机沙箱审批执行；云端只负责账号、计费与模型供给。

[![monorepo](https://img.shields.io/badge/monorepo-pnpm%20%2B%20turborepo-blue)]()
[![desktop](https://img.shields.io/badge/desktop-Tauri%202%20%2B%20Rust-orange)]()
[![engine](https://img.shields.io/badge/engine-Node%20%2B%20AI%20SDK-green)]()
[![license](https://img.shields.io/badge/version-v0.2.9-lightgrey)]()

| 桌面端工作台 | 内置编辑器 + Diff 审阅 |
| :--- | :--- |
| ![桌面端](screenshots/desktop-four-features-chat.png) | ![编辑器](screenshots/desktop-editor-review.png) |

| Web 官网 | Web 纯对话工作台 |
| :--- | :--- |
| ![官网](screenshots/web-landing-full.png) | ![工作台](screenshots/web-app-desktop-chat.png) |

---

## 目录

- [一、构思起点：为什么要做这件事](#一构思起点为什么要做这件事)
- [二、演进历程：从单机自用到三端商业化](#二演进历程从单机自用到三端商业化)
- [三、当前架构全景](#三当前架构全景)
- [四、核心机制](#四核心机制)
- [五、商业化闭环](#五商业化闭环)
- [六、仓库结构](#六仓库结构)
- [七、快速开始](#七快速开始)
- [八、未来架构规划](#八未来架构规划)
- [九、架构基线（不可违背的约束）](#九架构基线不可违背的约束)
- [十、已知边界](#十已知边界)
- [十一、文档索引](#十一文档索引)

---

## 一、构思起点：为什么要做这件事

### 1.1 最初的三个痛点

做这个项目的起点不是「再造一个聊天框」，而是三个具体到让人难受的问题：

1. **单模型不够用，但多模型很难管。** 规划要强推理模型、写代码要编码模型、跑量要便宜模型；一个 Key 还会限流、偶发 5xx。手工在多个平台之间切换，成本远高于收益。
2. **AI 敢写，但用户不敢放。** Agent 一旦能写文件、能跑命令，信任问题立刻压倒能力问题。真正的门槛不是「能不能生成代码」，而是「生成之后怎么安全落盘」。
3. **能力散在各处，没有沉淀。** 每次都要重新描述项目规范、重新交代专家角色；模型池、专家、审批、会话各自为政，无法复用。

### 1.2 由此得出的四条设计主张

| 主张 | 含义 |
| :--- | :--- |
| **核壳分离** | 所有执行逻辑下沉到无头引擎（Daemon），Web / 桌面 / CLI / 手机只做展示与遥控。壳可以随便换，核不用重写。 |
| **协议唯一真源** | 跨端消息体、专家配置、DAG 状态机、模型能力枚举统一沉淀在 `protocol-sdk`，用 zod 运行时强校验。 |
| **本机执行，云端供给** | 读写文件、跑终端命令只在用户自己的机器上；云端只做账号、计费与模型目录供给。平台厂商 Key 永不下发。 |
| **人机协同而非全自动** | 写文件与高危命令必须挂起等人工放行；只读操作直接通过。风险分级，而不是一刀切。 |

### 1.3 一句话定位

> 让「多模型 + 多专家 + 本机安全执行」成为一套开箱即用的基础设施，
> 并且从第一天就按「个人自用 → 商业化多租户」的可演进路径设计，不在商业化时推倒重来。

---

## 二、演进历程：从单机自用到三端商业化

项目采用**演进式双模**路线：Day 1 极客自用闭环 → Day 100 商业化零重写。

### 阶段 0 · 引擎验证（v0.1）

- 打通最小闭环：模型池 → 专家 → DAG 编排 → 沙箱审批 → SQLite 审计。
- 验证核心假设：**一个无头引擎 + 一份协议，能否同时驱动多种形态的客户端。**

### 阶段 1 · 多端外壳与工程化（v0.2.0 – v0.2.2）

- Web（Next.js 15）、CLI（Ink 5）、桌面端（Tauri 2）三壳并行接入同一协议。
- 落地安装包流水线：macOS Apple Silicon / Intel `.dmg` + Windows NSIS `-setup.exe`，Bun 编译单文件 sidecar。
- 应用内更新（Tauri Updater）+ 推送 main 自动 patch bump 与打 tag 发版。

### 阶段 2 · 商业化底座（v0.2.3 – v0.2.6）

- `apps/cloud-relay` 落地：邮箱验证码免密登录（未注册自动建号）、GitHub / Google OAuth、双 Token 会话。
- 算力点计费闭环：套餐周期发放、余额预检、按 usage 原子扣减、兑换码运营与人工调账。
- OpenAI 兼容 AI 云网关 `/v1/ai/*`：SSE 透传、usage 计量、平台 Key 只存服务端。
- 品牌统一为 **Ocira**，全端图标 / 站点元数据 / 桌面 productName / 发布流水线对齐。

### 阶段 3 · 架构收敛（v0.2.7 – v0.2.9，当前）

这一阶段的关键词是**做减法**，三次关键收敛：

1. **移除设备接入与中继 Hub。** 早期设想「云端注册设备、跨端消息中继、离线推送」。实际推演后发现：账号与额度互通已经够了，读写本机文件只有桌面端能做——设备注册表、deviceToken、消息中继全是多余复杂度。改为**账号直连云网关**，云端不再有「设备」概念。
2. **Web 工作台收敛为纯对话。** 移除任务线程 / 群聊 / 文件 / 远程控制台 / 任务队列 / 审批面板，读写本机文件与执行终端命令明确引导至桌面端。浏览器不该也不能碰用户磁盘。
3. **桌面端引擎改为 stdio 子进程托管（零端口）。** 桌面端自己拉起引擎，请求写 stdin、事件读 stdout，不再占用本机端口；同时保留 WS 模式供 CLI 与服务化部署使用。

### 阶段 3 踩过的坑（都已修）

| 问题 | 根因 | 修复 |
| :--- | :--- | :--- |
| 新安装包打不开 | sidecar 编译为 Bun 单文件后 `import.meta.url` 指向 `$bunfs`，读 `package.json` 直接 ENOENT，进程启动即崩 | 版本读取加降级（`version.ts`），失败回落占位版本而不是抛错 |
| 静默复用不兼容的旧引擎 | 仅靠 TCP 端口探测判断「引擎是否在跑」，旧版本僵尸进程占着 9527，新客户端连上不兼容实例 | 引擎暴露无鉴权 `/health`（version / appVersion / pid / uptime），复用前校验版本，不匹配则起自带实例 |
| 断线重连刷爆请求 | 固定 2 秒重连间隔 | 指数退避（×1.6，带上限），连接成功后复位 |
| CI 发版与部署中断 | `pnpm-lock.yaml` 与实际依赖漂移，`--frozen-lockfile` 安装失败 | 依赖变更必须同步 lockfile |
| 更新检查失败常驻顶部报错 | 直接展示原始网络错误 | 转为友好提示，且仅在用户手动触发检查时展示 |

---

## 三、当前架构全景

### 3.1 分层视图

```text
+======================================================================================+
| 第 6 层：客户端表现与交互层 (Multi-Platform Clients)                                   |
|  ├─ [Web]      Next.js 15 + React 19 + Tailwind + shadcn/ui  官网 + /app 纯对话工作台  |
|  ├─ [CLI]      Ink 5 (React for CLI)  终端 TUI、Y/N 快捷审批、队列与认领命令           |
|  ├─ [Desktop]  Tauri 2 (Rust) + Vite + Monaco  对话 / 任务 / 文件 / 编辑器 / 设置     |
|  └─ [Mobile]   iOS / Android / HarmonyOS NEXT  云端对话 + 远程操作桌面端     |
+==========================================|===========================================+
                                           | JSON-RPC 2.0（Request/Response + Event Stream）
                                           v
+======================================================================================+
| 第 5 层：跨端通信与网络穿透层 (Transport Abstraction)                                  |
|  ├─ [本机 stdio] 桌面端持有引擎子进程，零端口（MYAGENT_TRANSPORT=stdio）               |
|  ├─ [本机 WS]    CLI / 服务化部署：ws://127.0.0.1:9527，端口单实例守卫 + /health       |
|  └─ [云端 HTTPS] Web / 手机端直连 cloud-relay /v1/ai/*（Bearer accessToken）           |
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
|  └─ [分发] GitHub Actions：macOS/Windows 矩阵打包、main 推送自动部署 relay + web      |
+======================================================================================+
```

### 3.2 三端链路

```text
Web 浏览器 ──HTTPS Bearer accessToken──▶ ┌────────────────────┐
手机 App   ──HTTPS Bearer accessToken──▶ │  cloud-relay       │──▶ 平台厂商模型
                                         │  /v1/ai/* 云网关    │   （Key 只存服务端）
桌面端 ──stdio / ws──▶ 本机引擎 ─────────┘                    │
                              （cloud.session 注入云账号会话）  └───────────────────
```

| 端 | 能力 | 连接方式 |
| :--- | :--- | :--- |
| Web（`/app`） | 纯对话（对齐 ChatGPT 网页版） | 浏览器直连 cloud-relay |
| 手机端（iOS / Android / 鸿蒙） | 纯对话 | App 直连 cloud-relay |
| 桌面端 | 对话 + 读写本机文件 + 跑任务 + 审批 + 内置编辑器 | 本机引擎（stdio 零端口 / WS 9527） |
| CLI | 终端内全功能（含队列认领、闪电审批） | 本机引擎 WS |

### 3.3 模块状态

| 模块 | 定位 | 技术栈 | 状态 |
| :--- | :--- | :--- | :--- |
| `packages/protocol-sdk` | 跨端共享契约与协议层 | TypeScript + Zod | 完成 |
| `packages/agent-daemon` | 无头执行引擎（大脑与手脚） | Node.js + Vercel AI SDK + node-pty + better-sqlite3 | 完成 |
| `apps/web` | 官网 + 纯对话工作台 | Next.js 15 + React 19 + Tailwind + shadcn/ui | 完成 |
| `apps/desktop` | 桌面外壳 + 内置 AI 编辑器 | Tauri 2 + Rust + Vite + Monaco | 完成 |
| `apps/cli` | 终端原生交互界面 | Ink 5 + ws | 完成 |
| `apps/cloud-relay` | 账号 + 计费 + AI 云网关 | Node.js + jose + Postgres（开发期内嵌 PGlite） | 完成（待生产部署） |
| `apps/ios` | iOS 客户端 | React Native + Expo Router | 独立工程 |
| `apps/android` | Android 客户端 | React Native + Expo Router + Kotlin | 独立工程 |
| `apps/harmony` | HarmonyOS NEXT 客户端 | ArkTS + ArkWeb | 独立工程 |
| `packages/mobile-shared` | 移动端会话和远程操作 | TypeScript + React | 三端共享 |

---

## 四、核心机制

### 4.1 模型池：把「模型」变成「能力」

上层从不直接点名厂商模型，只声明**需要什么能力**（`reasoning` / `coding` / `fast` / `vision` / `tool_use` / `structured_output`）或指向**逻辑模型 ID**，由网关决定实际走哪条通道。

- **加权轮询**：同一逻辑模型下多通道按权重分流，突破单 Key 并发限制。
- **熔断降级**：连续失败 3 次 → 熔断 60 秒；按 `fallbackIds` 链无感切换到备用模型。
- **主动探针**：`models.probeEndpoint` 测连通与延迟，通道状态实时可见。
- **四类供给**：
  - 官方目录（`official-models.json` / env 注入，标记 official，不可删除仅可禁用）
  - BYOK 自带 Key（走本机直连厂商，不经云网关、永远免费）
  - 本机 Ollama（零 Key）
  - 本机 Agent CLI（Claude Code / Codex / Gemini CLI，复用用户已有订阅与登录态；**只读非敏感配置，绝不读取或回传 Key / Token**）
- **任务级模型选择**：每个任务可选「自动」或「手动指定」；`strict` 模式下故障不降级。新任务默认 Auto，续跑默认沿用上轮选择。
- **能力驱动自动选择**：自动模式优先挑「有可用通道且匹配任务能力」的非旗舰模型，把成本压住。

### 4.2 多专家 DAG 编排与自愈

```text
[用户输入复合指令]
       │
       ▼
[主控强模型 Planner] ──(扫描 experts/*.md)──> 生成 JSON DAG 拓扑图
       │
       ├──(Stage 1 并行)──> [全栈编程专家]  写代码 → 生成 Diff → 挂起等审批
       ├──(Stage 1 并行)──> [安全审计专家]  只读权限 → 扫描漏洞
       ▼ (依赖汇聚)
[Stage 2 验证门禁专家] ──(tsc / 单测)──> 报错 [VERIFY_FAILED]
                                              │
                              ┌───────────────┴───────────────┐
                              ▼                               │
                    [动态插入修复节点] ──> [动态插入复测节点]（最多 2 次）
```

专家就是一个 Markdown 文件——frontmatter 只需声明领域、擅长关键词、能力包与验收清单，正文是系统提示词：

```markdown
---
id: expert-frontend-engineer
name: 前端体验专家
description: 负责 React、TypeScript、交互与页面性能
domain: engineering
skills: [React, TypeScript, CSS, 前端性能, 无障碍]
capabilities: [code, terminal, git]
verification: [类型检查通过, 关键交互已验证, 无控制台错误]
---
你是一位注重体验与工程质量的前端工程师。
……
```

能力包包括 `read`（读取搜索）、`code`（读写）、`terminal`（命令与后台任务）、`git`（差异）、`delegate`（子任务协作）、`computer`（电脑操控）和 `all`（全部工具）；旧版 `allowedTools`、`routingTriggers` 与 `modelPreference` 仍兼容。内置专家覆盖研发、AI 数据、产品设计、经营通用四大领域，支持语义候选排序、桌面端新建/编辑/复制/启停/恢复、Markdown 或 JSON 导入导出。

改文件即热加载（chokidar 监听 `experts/`），也支持在线新建落盘与**技能包插件**安装（文件夹或 zip，含 `plugin.json` 清单，卸载按登记清单清理）。

### 4.3 沙箱与审批：两层防护

**策略层（全平台）**

- 文件工具：工作区边界校验 → 生成 Unified Diff → 挂起审批 → 原子落盘。
- 终端工具：只读命令白名单直接放行，其余挂起高危审批。
- 路径校验取「最深已存在祖先的 realpath」再比对，软链文件 / 软链目录 / `../` 穿越全部拦截。
- 子 shell 不继承引擎全量环境，模型 API Key 等敏感凭据不透传。

**OS 层（macOS Seatbelt）**

即使命令被人工放行，内核仍强制限制写入范围（`sandbox-exec` 包装 node-pty）：

| 档位 | 文件写入 | 网络 | 适用 |
| :--- | :--- | :--- | :--- |
| `read-only` | 全部禁止 | 默认放行，可关 | 代码审计、只读检查 |
| `workspace-write` | 仅工作区 + 系统临时目录 | 默认放行，可关 | 日常编程任务（默认） |
| `full-access` | 不限制 | 不限制 | 用户明确信任的场景 |

非 macOS 自动回退策略层并打印一次告警。

**审批异步锁（Human-in-the-Loop）**

1. 工具拦截到写操作或高危命令，生成唯一 `approvalId` 落库，并在内存中创建未决 `Promise<boolean>`。
2. 执行协程在此 `await` 挂起——不占 CPU，不阻塞其他并行节点。
3. 通过事件广播到所有在线端（桌面端面板 / CLI 按 `Y`/`N`）。
4. 用户确认后 `approval.resolve` 唤醒 Promise，工具继续落盘或向模型返回「用户已拒绝」。
5. 超时策略：中风险（文件写入）默认 30 分钟自动视为拒绝；高风险（终端命令）永不超时。

### 4.4 断线续传：任务与连接彻底解耦

- 所有任务级事件（DAG 更新、pty stdout、审批、job 状态、任务终态）先写入 SQLite `task_events` **环形缓冲**（全局递增 `seq`，默认保留 2 万条），再广播。
- 客户端断开不影响 DAG 推进；重连后按 `lastSeq` 调 `task.events` 补拉，并重新弹出仍挂起的审批，按 `seq` / `approvalId` 去重。
- 引擎重启自动清理上一进程遗留状态：挂起审批标记 `expired`，running 任务标记 `interrupted`。

### 4.5 并发治理：信号量、文件锁、全链路取消

- **任务级信号量**：`MAX_CONCURRENT_TASKS`（默认 3）。槽位满则任务落 `queued` 并广播排队位次；FIFO 移交许可，无惊群。
- **节点级限流**：`MAX_NODES_PER_TASK`（默认 4），避免单任务瞬时打满模型池与 pty。
- **工作区文件锁**：按绝对路径的 promise 链互斥，跨任务 / 跨节点对同一文件的写入串行化。
- **丢失更新防护**：审批通过后在锁内重读文件，若与模型读到的 `oldContent` 不一致（等待期间被别处改写），返回 `conflict` 让模型重读合并，绝不盲目覆盖。
- **全链路取消**：`task.cancel` 的 AbortController 贯穿 编排器 → DAG 节点 → 模型调用 → pty 前台命令 → 文件工具；取消时该任务名下挂起审批全部自动拒绝，不留僵尸审批。

### 4.6 共享任务队列与主控派发

- `task.enqueue` 入队不立即执行；`claimMode=auto` 由派发泵在空闲槽位自动认领，`manual` 等 worker 显式认领。支持 `priority`（0–10）。
- `task.claim` 原子认领（条件 UPDATE 即互斥锁），并发抢同一任务只有一个成功；`task.release` 归还队列。
- 断线语义：认领客户端断开时，其名下未开跑的任务自动释放回队列；已开跑任务不受影响。
- 重启语义：running → `interrupted`；已认领排队 → 释放认领保留 `queued`；未认领积压原样存活，启动后自动消化。
- **主控派发**：全栈专家可用 `task.spawn` 把可并行的独立子工作派发为子任务（可指定专家、优先级默认父任务 +1），用 `task.query` 查进度。刻意**不提供阻塞等待**，避免父任务占槽互等。

### 4.7 Git worktree 隔离

对齐「并行任务互不污染」的需求：隔离任务在独立 worktree + 独立分支上执行，完成后自动提交，用户可 `worktree.diff` 审阅、`worktree.apply` 一键应用回本地工作区，或 `worktree.discard` 整体丢弃。所有 git 调用走 `execFileSync` 参数数组，杜绝 shell 注入。

### 4.8 后台长命令与系统级守护

- `pty.execCommand { background: true }` 以 detached 独立进程组启动，立即返回 `{ jobId, pid }`，不受前台超时限制；stdout/stderr 落盘。
- 配套工具：`job.status` / `job.output`（按字节 offset 增量读）/ `job.kill`（SIGTERM → 5s 宽限 → SIGKILL，负 pid 组杀不留孤儿）。沙箱与环境白名单对后台 job 同样生效，审批流程不变。
- 引擎重启后探活分流：存活则继续跟踪，死亡则标记 `interrupted`；kill 意图先落库为 `terminating`，跨实例 / 重启场景也能正确判定 `killed`。
- **防休眠**：任务与后台 job 共用引用计数，任一活跃时持有 `caffeinate -i`，全部结束即释放。
- **系统通知**：无已鉴权客户端在线时，任务完成 / 需要审批通过通知中心提醒，避免后台任务静默卡在审批点。
- **服务化**：macOS 注册为用户级 LaunchAgent（登录自启、崩溃自动拉起、10s 重启节流）；Windows 计划任务脚本已备（待实机验证）。

### 4.9 记忆与识图

- **三层记忆**：`global`（用户长期偏好）/ `project`（当前项目约定）/ `bot`（岗位经验），按需拼装进主控提示词与对话 system prompt，总量封顶避免挤占任务上下文。
- **图片附件**：客户端上传落盘并登记 DB，任务派发与对话识图以附件 id 引用（避免大 payload 在 RPC 间反复传输）；交给模型池中具备 `vision` 能力的通道分析，产出结构化描述并入任务上下文（按设计稿改 UI、截图报错定位）。

### 4.10 桌面端：工作台 + 内置编辑器

- 视图：任务 / 对话 / 群聊 / 文件 / 设置，侧栏面板：专家 / 模型 / 插件 / 记忆 / Bots。
- **编辑器模式**：文件树 + 多标签 Monaco（本地打包、深浅色跟随外壳）+ ⌘P 快速打开（子序列匹配，索引 30s 缓存）+ ⌘S 保存 + 状态栏。
- **Diff 审阅**：引擎 `fs.writeFile` 审批以左右对比内联呈现，支持**逐块接受**（只写入选中 hunk，其余保留磁盘原样）、拒绝回传专家重规划；磁盘被并发改动时退回补丁视图。补丁合并逻辑有 vitest 单测覆盖。
- **Bot 单聊**：在侧栏打开 Bot，使用其 SOUL、MEMORY 和模型进行多轮对话。切换到「执行任务」后，选择 Git 项目即可派发到独立工作树，审批入口与结果会回到会话。
- **群聊与自动化**：群内可用 @ 定向派发，也可让启用的 Bot 并行执行。定时、手动和 Webhook 自动化支持在 Bot 对话或已加入的群聊中交付。
- **Codex 式浏览器授权登录**：唤起系统浏览器完成授权，回调签发一次性兑换码（Token 不进 URL），桌面端轮询取走；含等待 / 取消 / 超时态与邮箱验证码备选。
- **个性化**：主题 / 强调色 / 字号 / 昵称 / 默认隔离模式 / 自动检查更新；左下角账户菜单聚合云账户额度、周期用量与兑换码。

---

## 五、商业化闭环

### 5.1 账号体系

- **邮箱验证码免密登录**（未注册邮箱自动建号）+ **GitHub / Google OAuth**（同邮箱自动合并账号）。
- **双 Token 会话**：`accessToken` 为 JWT（HS256，默认 15 分钟，客户端临期静默续期）；`refreshToken` 为不透明随机串（默认 30 天），**每次刷新旋转作废旧值**，服务端只存 SHA-256 摘要；旧 token 重放 → 吊销该用户全部会话。
- 登录限流：单 IP 滑动窗口；验证码哈希 + 10 分钟时效 + 5 次试错上限；OAuth `state` 防 CSRF。
- 桌面端浏览器授权走 `auth/oauth/desktop-start | desktop-poll | desktop-cancel`，回调暂存会话、桌面端一次性取走。
- 本地 personal 模式（本机访问密码解锁）原样保留，与云账号互不依赖。

### 5.2 计费

| 概念 | 口径 |
| :--- | :--- |
| 算力点（credits） | 统一计量单位（整数），模型费率 = 每 1K 输入 / 输出 token 折算点数 |
| 套餐 | free（10 万点 / 30 天）· pro（200 万点 / 30 天，¥49）· team（1000 万点 / 30 天，¥199） |
| 周期发放 | 惰性结算：访问账单或发起请求时跨周期自动发放；付费到期自动降回 free |
| 扣减 | 请求前预检余额（免费模型放行）→ 请求后按上游 usage 原子扣减；允许小幅透支，下次请求 402 拦截 |
| usage 兜底 | 上游不返回 usage 时按输出字符数 ≈ 4 字符 / token 估算，宁可粗估不可漏计 |
| BYOK | 用户自带 Key 走本机引擎直连厂商，**不经云网关、永远免费** |
| 收款 | 当前兑换码运营；订单表与下单 / 确认接口已预留，接支付时由回调触发同一发放逻辑 |

管理端（`x-admin-key`）：批量生成兑换码（明文仅本次返回）、兑换进度查询、人工调账、人工确认收款。

### 5.3 AI 云网关

- `GET /v1/ai/models` 模型目录（含费率）；`POST /v1/ai/chat/completions` 对话（SSE 流式，自动注入 `stream_options.include_usage`）。
- 同一公开 ID 下可配多个等价通道，相同上游账号的并发与冷却状态共享，首个有效 SSE 事件前可切换备用通道。
- 客户端中途断开：上游立即中止，已产生内容按 usage / 估算计量，状态记 `aborted`。

### 5.4 安全红线

> **平台厂商 Key 只存云服务器**（`official-models.json`，权限 600），绝不下发到本地或浏览器。
> 用户侧只持有平台签发的 accessToken；兑换码与 refreshToken 服务端只存 SHA-256 摘要。
> 本机 Agent CLI 接入只读取非敏感配置字段，绝不读取或回传 API Key / OAuth Token。

### 5.5 CI/CD

| 工作流 | 触发 | 职责 |
| :--- | :--- | :--- |
| `auto-release-desktop.yml` | main 上桌面端、协议 SDK 或引擎变更 | 更新四处补丁版本号，用 PAT 原子推送版本提交和标签。提交消息含 `chore(release):` 时跳过自动升版 |
| `release-desktop.yml` | `v*` 标签或手动触发 | 并行构建 Mac M 系列 ARM64、Mac Intel x64 和 Windows x64 三份安装包。全部验证通过后，由单个发布任务生成更新清单，发布步骤跨版本排队 |
| `deploy.yml` | main 推送（忽略 docs / 桌面 / 移动端 / CLI / 引擎） | runner 上构建 → rsync 产物到服务器 → 重启 systemd（服务器不参与构建） |

自动发版每次加一个补丁版本。补丁满 100 向次版本进位，次版本满 10 向主版本进位，例如 `0.2.99 → 0.3.0`、`0.9.99 → 1.0.0`。手动发版按相同规则归整输入，如 `0.2.101 → 0.3.1`。两条路径同步写入桌面端的 `package.json`、`tauri.conf.json`、`Cargo.toml` 和 `Cargo.lock`。

桌面端通过 `releases/latest/download/latest.json` 获取更新。`scripts/desktop-artifacts.mjs` 根据目标架构给安装包命名，分别收集两份 macOS `.app.tar.gz`、Windows 的 `-setup.exe` 和对应签名。更新清单包含 `darwin-aarch64`、`darwin-x86_64`、`windows-x86_64` 及对应的 `-app` 或 `-nsis` 条目。缺少任何安装包、更新包或签名会阻止发布。

发布任务逐页检查正式版，按 `v主版本.次版本.补丁版本` 的数字大小比较。较旧版本晚完成时仍会发布供直接下载，并保留较高版本的 Latest 标记。重跑任务不会修改已经公开的版本。手动触发时选择正式版标签才会发布，在 main 上运行只构建并保存分架构的 Rust 依赖缓存。可在仓库根目录运行 `node --test scripts/diagnostics/desktop-artifacts.test.mjs scripts/diagnostics/desktop-release-publish.test.mjs` 离线验证，无需 GitHub 凭据。

应用内更新从本仓库 GitHub Releases 下载 8–512 MiB 的包时，先探测 HTTP Range 和强 ETag，再用最多 4 个连接并行下载。单段中断后最多重试两次，续传未收到的字节。服务器不支持分段、文件发生变化或重试耗尽时，改由 Tauri 从头下载。安装前统一由 Tauri 验签，验签失败即停止。

如需镜像更新源，在仓库 Variables 配置 `UPDATE_MIRROR_LATEST_JSON`（HTTPS 地址，内容为与 Release 同步的 `latest.json`）。构建出的客户端会优先读取镜像清单，镜像不可达时自动回退到 GitHub Releases。镜像需自行同步每个版本的更新清单与安装包。

---

## 六、仓库结构

```text
my-agent-platform/
├── apps/
│   ├── web/            Next.js 15 官网 + /app 纯对话工作台
│   ├── desktop/        Tauri 2 外壳 + Monaco 编辑器（src-tauri 为 Rust 侧）
│   ├── cli/            Ink 5 终端界面
│   ├── cloud-relay/    账号 + 计费 + AI 云网关（migrations/ 为唯一 schema 真源）
│   ├── ios/            iOS 应用与 Xcode 配置
│   ├── android/        Android 应用、Gradle 配置和原生模块
│   └── harmony/        HarmonyOS Stage 工程和离线 Web 渲染器
├── packages/
│   ├── mobile-shared/  共享移动页面、业务状态与通信
│   ├── protocol-sdk/   跨端契约唯一真源（rpc / model-pool / expert / dag / cloud / billing / auth）
│   └── agent-daemon/   无头执行引擎（model-pool / orchestrator / sandbox / system / transport / db）
├── docs/               设计手册与 41 张全端截图
├── scripts/            冒烟测试、版本 bump、发布
├── release/            历史发布产物留档（不入库）
└── .github/workflows/  自动发版 / 构建发布 / 自动部署
```

---

## 七、快速开始

### 7.1 本地三端跑通（5 分钟）

```bash
pnpm install
pnpm relay:dev          # cloud-relay（PGlite + 控制台验证码，端口 9600）
pnpm daemon:dev         # 本机引擎（端口 9527）
pnpm --filter @myagent/web dev   # Web（端口 3000）
```

1. 打开 Web → `/login` 注册（验证码看 cloud-relay 控制台）→ 自动进入 `/app` 纯对话工作台。
2. 手机端：App 内服务器地址填 `http://127.0.0.1:9600`（模拟器与 Mac 共享回环），同一账号登录即可对话。
3. 桌面端：`pnpm desktop:dev` → 登录云账号 → 本机引擎收到会话 → 可用官方模型 + 本机文件读写。

### 7.2 常用命令

```bash
pnpm dev                     # 全量开发模式
pnpm build                   # 全量构建
pnpm typecheck               # 全量类型检查
pnpm relay:smoke             # 账号 / 会话安全端到端冒烟
pnpm --filter @myagent/cloud-relay smoke:billing   # 计费 34 项断言
pnpm --filter @myagent/cloud-relay check:prod      # 上线预检（实测数据库连通与表结构）
pnpm desktop:build           # 打包桌面端（含 sidecar 编译）
pnpm ios:setup && pnpm ios:dev             # iOS 模拟器
pnpm android:setup && pnpm android:dev     # Android 模拟器
pnpm harmony:setup && pnpm harmony:build   # 构建鸿蒙离线资源
pnpm mobile:setup && pnpm mobile:typecheck && pnpm mobile:test  # 三端验证
pnpm --filter @myagent/daemon service install      # 引擎注册为 macOS LaunchAgent
```

### 7.3 常用环境变量（引擎）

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

## 八、未来架构规划

### 8.1 近期：把「能跑」变成「好用」

| 方向 | 计划 |
| :--- | :--- |
| **代码感知增强** | 引入 `tree-sitter` AST 解析生成紧凑型 Repo Map，提升超大型代码库的上下文命中率与 Token 节省率 |
| **专家模板库** | 沉淀前端架构、数据库调优、单元测试、安全审计等开箱即用专家包，配合插件安装形成生态 |
| **编辑器深化** | 编辑器内 AI 快捷操作、多文件联动重构、诊断信息与任务上下文打通 |
| **Windows 补齐** | OS 级隔离（受限 Token + Job Object 或 WSL2）、原生防休眠与 toast 通知、服务化脚本实机验证 |
| **更新源可达性** | 解决 GitHub 网络不可达导致更新检查失败的问题（镜像源 / 自建更新服务） |

### 8.2 中期：把「自用」变成「可交付」

| 方向 | 计划 |
| :--- | :--- |
| **生产部署** | Supabase 连接串、OAuth 应用凭证、Resend 发信、HTTPS 域名与反代；预检必须全绿才上线 |
| **代码签名与公证** | 接入 Apple Developer 证书与 Windows 代码签名证书，消除安装拦截 |
| **在线支付** | 订单表与发放逻辑已预留，接入时只加「创建支付单 + 回调验签」两段（Stripe / 微信 / 支付宝） |
| **合规** | 企业主体认证、算法备案与大模型登记材料申报 |
| **可观测性** | 模型通道质量看板、任务耗时与失败归因、成本归因到任务 / 专家维度 |

### 8.3 远期：把「单机」变成「规模」

| 方向 | 计划 |
| :--- | :--- |
| **全平台移动端** | 基于共享 `protocol-sdk` 契约，按[逐页清单](mobile-parity.md)分别验收 iOS、Android 与 HarmonyOS NEXT |
| **跨机器共享队列** | 已落地基于 Postgres 租约与单调 fencing epoch 的跨宿主分布式队列（`/v1/queue/*` + `DistributedQueueWorker`），支持能力/工作区路由、自动续租、脑裂中止与超时故障转移 |
| **云端执行（可选）** | 保留「本机执行」为默认；桌面离线时支持通过离线 E2EE 指令邮箱排队等待宿主恢复，或通过 `/v1/remote/cloud-tasks` 触发云端回退执行并统一写入 `cloud_tasks`，**平台 Key 永不下发**原则不变 |
| **多租户与团队协作** | 团队套餐下的成员 / 项目 / 专家共享与权限模型，审计日志导出 |

### 8.4 明确不做的事

- **不做设备注册与跨端消息中继。** 已被证明是多余复杂度：账号与额度互通足够，本机能力不跨端。
- **不让浏览器碰用户磁盘。** Web 端保持纯对话，读写文件与执行命令只在桌面端。
- **不把平台厂商 Key 下发到任何客户端。** 这是安全红线，不因便利性妥协。
- **不在客户端里写业务逻辑。** 壳只做展示与遥控，执行逻辑一律在引擎。

---

## 九、架构基线（不可违背的约束）

为确保从「个人本地调试」向「公网多租户商业化」演进时不推倒重写，所有开发必须遵守：

1. **核壳分离**：模型池路由、DAG 编排、伪终端沙箱、文件 Diff、SQLite 审计全部在 `packages/agent-daemon`。严禁把业务逻辑耦合进 Web 页面、Tauri Rust 或 Ink UI。
2. **协议契约唯一真源**：跨端消息体、专家配置 Schema、DAG 节点状态机、模型能力枚举统一在 `packages/protocol-sdk` 并用 zod 运行时校验。严禁在子包私造非标结构。协议变动时同步核对 `packages/mobile-shared/src/lib` 中的客户端类型、各平台适配和兼容性测试。
3. **模型路由抽象**：上层只通过能力标签或逻辑模型 ID 请求模型池；必须支持多通道加权轮询、连续失败 3 次熔断 60 秒、按 `fallbackIds` 自动降级。
4. **物理级权限隔离 + 人机协同**：专家按 `allowedTools` 白名单裁剪工具集（未授权工具对模型不可见）；写 / 删文件与非只读命令必须挂起审批。
5. **双模环境切换**：`personal`（内网直连、零服务器成本）与 `commercial`（云账号 + 计费 + 云网关）共用同一套引擎与协议。
6. **依赖变更必须同步 lockfile**：否则 `--frozen-lockfile` 的 CI 会直接中断发版与部署。

---

## 十、已知边界

- 云网关当前单实例（用量账本靠 Postgres 行级原子性）；横向扩展无需额外改造。
- 桌面端引擎只在开机 / 启动桌面端时可用；本机文件读写能力不跨端。
- 手机号短信登录、微信扫码登录未实现（需服务商资质，契约层预留扩展位）。
- OS 级沙箱目前仅 macOS 生效；Windows / Linux 自动回退策略层审批防护。
- Windows 服务化脚本按文档编写，实机验证待做。
- 跨机器多引擎共享队列未实现（当前为单引擎内多客户端抢任务）。
- 在线支付未接入；代码签名与公证未接入。
- 生产环境部署尚未完成（账号 / 计费 / 网关代码已就绪并通过冒烟）。

---

## 十一、文档索引

| 文档 | 内容 |
| :--- | :--- |
| [BLUEPRINT_AND_FRAMEWORK.md](BLUEPRINT_AND_FRAMEWORK.md) | 六层技术框架全景、业务链路数据流、四阶段演进蓝图 |
| [BASELINE_AND_PROGRESS.md](BASELINE_AND_PROGRESS.md) | 五项工程基线、模块进度总览、待完成清单 |
| [ACCOUNT_AND_CLOUD.md](ACCOUNT_AND_CLOUD.md) | 账号体系设计、三端链路、本地跑通与生产部署清单 |
| [BILLING_AND_GATEWAY.md](BILLING_AND_GATEWAY.md) | 计费模型、接口清单、兑换码运营、云网关供给配置 |
| [OFFICIAL_MODEL_POOL.md](OFFICIAL_MODEL_POOL.md) | 官方模型目录与供给机制（目录层 / 供给层 / 兜底层） |
| [SANDBOX_AND_BACKGROUND.md](SANDBOX_AND_BACKGROUND.md) | 沙箱体系、后台运行、断线续传、并发治理、共享队列 |
| `screenshots/` | 41 张全端界面截图 |
