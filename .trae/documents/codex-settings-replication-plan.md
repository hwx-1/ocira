# 复刻 Codex 桌面端设置页（样式 + 交互 + 后端能力）

## Context

桌面端已经统一到 Codex 设计语言（编辑器页 + 其余页面均已重做并实测）。现在要把**设置页**按 OpenAI Codex 桌面端设置页完整复刻：左侧 4 组 21 个分区，样式与交互对齐 Codex，功能真实落地（含后端能力），不做假开关。

已确认的边界（用户拍板）：
- 语音输入、内置浏览器、电脑操控**真实落地**；远程操作**本轮不做**（云网关不在本仓库，仅标注需网关配合），「连接」分区只做「阻止休眠」。
- 界面语言只覆盖设置页 + 主框架（侧边导航、通用按钮），不做全量文案。
- Codex 分区清单（调研自公开资料，官方文档 403 无法直连）：个人设置（一般/导入/简介/外观/语音/构成/个性化/宠物/键盘快捷键/用量与计费/用量分析/账户）、集成（电脑操控/插件/浏览器）、编码（钩子/连接/Git/环境/Worktrees）、已归档（已归档会话）。

现状关键事实（已核对）：
- 引擎**没有**可持久化设置：`packages/agent-daemon/src/config.ts` 的 `daemonConfig` 是启动时冻结的环境变量常量；唯一 JSON 落盘先例是 `src/system/cloud-session.ts`（`~/.myagent/*.json`）。
- 沙箱档位读取点：`sandbox/pty-runner.ts:120-123`、`sandbox/background-jobs.ts:94-95`、`transport/ws-server.ts:133`（Semaphore 只构造一次）、`:511-515`（审批超时）、`:632`（ping 回显）、`:1336`（启动日志）、`:1348`（队列自动派发）。`sandbox/seatbelt.ts` 接收 mode 参数，无需改。
- 审批判定是**调用点硬编码**：`fs-safe.ts` 固定 medium；`pty-runner.ts:189-196` 只读命令白名单免审、其余 high；分发在 `ws-server.ts:481-542`。
- prompt 组装点：`ws-server.ts:1113-1114`（任务）、`:1181-1183`（续跑）、`:409-410`（对话）、`:946-948`（群聊）、`orchestrator/dag-engine.ts:77-86/286-309`；记忆注入统一走 `system/memory-context.ts` 的 `buildMemoryContext()`。
- 追问：`task.followUp` 明确拒绝执行中追加（`ws-server.ts:1160`）；`task.enqueue` 是「新建独立任务进共享队列」，**不能复用**做追问排队。
- 工具注册：`protocol-sdk/src/expert.ts` 的 `SystemToolNameSchema`（fs.*/git.*/pty.execCommand/job.*/task.*）+ `ws-server.ts:209` 的 `getAllSystemTools`。
- 工作树：`sandbox/git-worktree.ts` 硬编码分支 `myagent/<taskId>`、路径 `<gitCommonDir>/myagent-worktrees/<taskId>`、`applyWorktreeToWorkspace` 硬编码 `git merge --squash`。
- 已存在可复用：`system/keep-awake.ts`（macOS caffeinate 引用计数）、`system/notify.ts`（`notifyDesktop`）、`db/sqlite.ts`（`initSchema` + ALTER 迁移范式）、`usage_logs` 表（token/latency/success）、`system/account.ts`（30 天聚合范式）。
- 桌面端：偏好只在 `lib/prefs.ts`（localStorage `myagent.desktop.prefs`）；快捷键**散落**在 `FilesView.tsx`（⌘B/⌘P/⌘K/⌘S）、`Sidebar.tsx`、`editor/QuickOpen.tsx`、`editor/ProposalReview.tsx`；`useChat` 无归档；`store/shell.ts` 的 `PaneKind = terminal|editor|diff`；Tauri 已装 shell/updater/process/http/dialog，`tauri.conf.json` 无 `infoPlist`、无 global-shortcut。

## 实施方案（分 6 阶段，每阶段可独立交付与验证）

### Phase 0 — 地基：引擎设置存储 + 设置页骨架
- 协议：`protocol-sdk/src/settings.ts`（`EngineSettingsSchema` + 默认值，双端共享），`rpc.ts` 的 method 枚举加 `settings.get / settings.update / settings.reset / settings.export`；改完 `pnpm --filter @myagent/protocol-sdk build`。
- 引擎：新增 `src/system/settings.ts`（`~/.myagent/settings.json` + 内存缓存 + 原子写 + mtime/watch 支持手改生效；env 仍是默认值，settings 覆盖）；把上列 7 处沙箱/并发/审批超时/队列读取改为**动态读 settings**（Semaphore 改可变上限）；`ws-server.ts` 加 4 个 RPC 分支。
- 桌面端：`components/settings/SettingsShell.tsx`（左 4 组 21 项 + 搜索 + 内容区）、`primitives.tsx`（Row/Switch/Segmented/Select/KeyRecorder/DangerConfirm）、`hooks/useDaemonSettings.ts`、`lib/shortcuts.ts`（集中注册表 + 迁移现有散落注册 + 冲突检测）、`lib/i18n.ts` + `locales/{zh,en}.ts`（仅设置页与主框架）、⌘, 打开设置；现有 `SettingsView.tsx` 四张卡迁入「账户 / 用量与计费 / 个性化」。
- 验收：typecheck/build/单测通过；改 settings.json 或 UI 后 `system.ping` 的 sandboxMode 立即变化；mock.html 里 21 个分区可切换。

### Phase 1 — 个人设置（不依赖新能力）
- 一般：权限档位展示与切换（read-only / workspace-write / full-access + 网络放行）、项目外任务目录、文件默认打开方式（外部编辑器，扩 `shell:allow-open` 到本机应用）、集成终端 shell（settings → `terminal.create` 的 shell 参数）、语言（i18n 骨架）、默认终端位置（`store/shell.ts`）、速度（三档映射 `maxConcurrentTasks / maxNodesPerTask / queueAutoDispatch`）、插件全局许可、上下文用量显示（`usage_logs.trace_id` = taskId 可关联）、追问行为（新增 `task.followUpQueue` + `task_followups` 表 + `finishTask` 成功后自动 round+1 续跑；「打断」保持现状）、发送快捷键。
- 导入：导出/导入 `settings.json` + 导出项目/会话清单；外部工具（Claude Code / Cursor）会话历史导入**标注不支持**（不放假开关）。
- 简介 + 用量分析：新增 `usage.stats` RPC（累计 token、按日热力图、连续使用天数、按模型/按来源）；`usage_logs` 加 `source` 列并在 4 处写入（任务 `dag-engine`、对话 `ws-server.ts:416`、Git 起草 `git/integration.ts:184`、视觉 `model-pool/vision.ts:34`）；新增 `tool_calls` 表并在 `dag-engine.ts` 工具执行 choke point 记录；桌面端纯 SVG 图表（热力图/条形/趋势），不引新依赖。
- 外观：主题 3 档 + 强调色 + **背景色自定义** + 主题 JSON 导入导出。
- 个性化：全局系统指令 + 输出详细度（`buildDirectives()` 追加到上列 4 处 prompt 组装点）、本地记忆自动生成开关（后台模型提炼，带预算与失败降级）、删除记忆。
- 宠物：8 个内置 + 自定义（emoji/短文本），悬浮组件由任务事件驱动，快捷键切换显示。
- 键盘快捷键：列表 + 搜索 + 重绑定 + 同 scope 冲突检测。
- 用量与计费 / 账户：复用 `lib/cloud-client.ts`（套餐、余额、周期与重置时间、兑换码）；模型单独限额按云端能力标注；账户页打开 Web 账户管理 + 退出登录。
- 验收：真实数据渲染；全局指令在下一任务 system 中可见；执行中追问入队后自动续跑。

### Phase 2 — 构成 + 编码 + 集成（后端行为）
- 构成：审批三档（新增 `sandbox/policy.ts`：always / by-risk / never + 命令前缀与可写路径允许列表；自动决策仍写 `approvals` 并广播 `approval.resolved` 保留审计）、沙箱档位 UI（全开放二次确认）、网页搜索（映射为联网放行）、输出详细度、打开配置文件、模型能力筛选（隐藏/限制可选模型）、诊断（`system.diagnostics`）、重置设置、版本信息。
- 钩子：settings/表存事件（pre/post task、pre/post tool）+ 命令白名单 + 强制审批 + 超时；插在 `run()` 开头与 `finishTask` 尾部。
- 环境：项目级初始化脚本（`projects` 加字段 + `project.setEnv`），任务启动前在 executionRoot 执行（超时/失败策略）。
- Git：分支命名模板、合并策略（merge / squash / rebase，替换硬编码 `--squash`）、PR 自动合并（`gh pr merge --auto`）；**保持禁 force push**。
- Worktrees：根目录、保留数量（默认 15）、自动清理（`worktree.list / worktree.prune`，跳过运行中与已固定）、归档时删目录但**保留分支**以便恢复。
- 插件：`plugins` 表加 `enabled` + `plugin.toggle` + `experts/loader.ts` 按 DB 过滤 + 全局开关。
- 归档：`tasks` / `chat_sessions` 加 `archived_at`（沿用 `sqlite.ts` 的 PRAGMA + ALTER 范式）+ `task.archive/unarchive`、`chat.archiveSession/restoreSession` + 归档分区 UI。
- 连接：阻止休眠（复用 `system/keep-awake.ts`，加「始终阻止休眠」开关）；远程操作标注需云网关配合。
- 验收：切档后新任务的 seatbelt profile 变化；审批档位生效且有审计；归档可恢复；钩子/环境脚本按配置执行。

### Phase 3 — 语音输入
- Tauri：`tauri-plugin-global-shortcut`（Cargo + `capabilities/default.json` + `lib.rs` 注册）、`tauri.conf.json` 的 `bundle.macOS.infoPlist` 加 `NSMicrophoneUsageDescription`。
- 链路：渲染层 `MediaRecorder` 录音 → 新 RPC `voice.transcribe`（引擎用 `model_endpoints` 里 openai-compatible 端点的 base_url + api_key 调 `/audio/transcriptions`，密钥不下发渲染层；或 settings 指定的本机 whisper 可执行文件）→ 词典后处理 → 注入当前输入框。
- 设置页语音分区：热键（按住/切换）、词典增删、最近录音（本地保留最近 20 条）；语音朗读（TTS）按端点能力可选。
- 验收：热键录音 → 文本进 composer；未配置识别端点时明确提示而不是静默失败。

### Phase 4 — 内置浏览器
- `store/shell.ts` 的 `PaneKind` 加 `browser` + `components/shell/BrowserPane.tsx`；Rust 子 webview 命令（`browser_open / set_bounds / navigate / close`，`WebviewBuilder` 的 `on_navigation / on_download / on_new_window` + `disable_javascript`）；`BrowserPane` 用 ResizeObserver → `setBounds`（注意 scale factor、标签隐藏时 hide、弹窗打开时先 hide）。
- 安全开关：域名黑白名单、禁下载、禁弹窗、JS 开关；浏览器预览模式退化为 iframe 并提示 X-Frame-Options 限制。
- 验收：分屏可浏览、尺寸跟随、拦截生效。

### Phase 5 — 电脑操控
- `protocol-sdk/src/expert.ts` 的 `SystemToolNameSchema` 加 `computer.screenshot / click / type / keys / scroll`；引擎 `sandbox/computer-use.ts`（`screencapture -x` + `osascript` System Events），在 `ws-server.ts:209` 的 `getAllSystemTools` 注册；目标应用用 bundle id 白名单（settings）判定；**强制走审批**（riskLevel high + 新 actionType）；权限引导（辅助功能 + 屏幕录制）；非 macOS 隐藏分区并返回 unsupported。
- 验收：授权应用内可截屏/点击/输入；未授权应用被拒；审批卡片可取消。

## 关键文件

- 协议：`packages/protocol-sdk/src/rpc.ts`、`src/settings.ts`（新增）、`src/expert.ts`
- 引擎：`packages/agent-daemon/src/system/settings.ts`（新增）、`src/config.ts`、`src/transport/ws-server.ts`、`src/sandbox/{pty-runner,background-jobs,fs-safe,git-worktree,policy,computer-use}.ts`（后两个新增）、`src/db/sqlite.ts`、`src/system/{memory-context,keep-awake,plugins,account}.ts`、`src/orchestrator/dag-engine.ts`、`src/git/integration.ts`
- 桌面端：`apps/desktop/src/components/settings/*`（新增）、`src/lib/{prefs,shortcuts,i18n,cloud-client}.ts`、`src/hooks/{useWorkspace,useChat,useDaemonSettings}.ts`、`src/store/shell.ts`、`src/components/shell/BrowserPane.tsx`、`src/App.tsx`、`src/components/Workspace.tsx`
- Tauri：`apps/desktop/src-tauri/{Cargo.toml,src/lib.rs,capabilities/default.json,tauri.conf.json}`

## 风险与需确认的遗留点

- **安全敏感**：沙箱「全开放」、审批「从不」、钩子执行任意命令、电脑操控授权 → 一律默认关闭 + 显式二次确认 + 审计落库；钩子默认只允许白名单命令并走审批。
- 全局热键可能与 macOS 输入法/系统快捷键冲突 → 默认键可选 + 允许重绑定。
- 子 webview 与 React 弹窗层级冲突 → 必要时改为独立窗口。
- 语音识别依赖 BYOK 的 OpenAI 兼容端点或本机 whisper 二进制（云网关 ASR 不可用，网关不在本仓库）。
- 插件禁用后，引用该专家的 bot / 任务会 fallback 到默认专家。
- Windows / Linux：OS 级沙箱与电脑操控当前仅 macOS（`seatbelt.ts` 其他平台回退策略层），UI 需标注。

## 不做 / 明确标注的项

- 远程操作（连接分区其余项）：需云网关配合，另行排期。
- 外部 AI 工具（Claude Code / Cursor）会话历史导入：仅导入可映射的设置项，历史不迁。
- Codex 的「推理摘要」「工作区依赖（内置 Node/Python）」「模型单独限额」：本平台无对应能力，分区内标注。

## 验证方式

- 静态：`pnpm --filter @myagent/protocol-sdk build`、`pnpm --filter @myagent/daemon typecheck`、`pnpm --filter @myagent/desktop typecheck && build && test`（13 个单测）。
- 引擎实跑（隔离 DB）：`cd packages/agent-daemon && MYAGENT_HOME=/tmp/x DAEMON_DB_PATH=/tmp/x/x.db EXPERTS_DIR=/tmp/x/experts DAEMON_PORT=1953X DAEMON_HOST=127.0.0.1 node --import tsx src/index.ts`，逐项验证 settings 动态生效、审批三档、钩子/环境脚本、工作树清理、归档恢复、语音转写、电脑操控。
- 界面：`cd apps/desktop && pnpm dev --port 142X --strictPort` + `mock.html`（需给 `src/dev/mock-daemon.ts` 补新 RPC 的假数据），用浏览器逐分区检查布局/交互/深色模式。
- 收尾：删除临时文件、停掉后台进程、`lsof -nP -iTCP -sTCP:LISTEN | grep -E ":(1420|1421|1422|1423|9527|1952[89]|1953[012]|19600|9700|9701|9600|3000)\b"` 确认为空；**不提交 git**。
