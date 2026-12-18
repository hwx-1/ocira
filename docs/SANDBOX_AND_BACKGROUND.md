# 沙箱与后台运行实现说明

> 2026-12-07 落地。覆盖：macOS Seatbelt OS 级沙箱、daemon 服务化（launchd）、断线续传、审批超时与相关安全修复。
> 当前桌面权限和审批行为另见 [桌面权限说明](desktop-permissions.md)；下文保留各阶段历史记录。

## 一、沙箱体系（两层防护）

### 1. 策略层（原有，全平台生效）
- 文件工具：工作区路径边界校验 + Unified Diff 人工审批（`sandbox/fs-safe.ts`）
- 终端工具：只读命令白名单直接放行，其余挂起高危审批（`sandbox/pty-runner.ts`）

### 2. OS 层（新增，macOS Seatbelt）
即使命令被人工放行，内核仍强制限制其写入范围。实现于 `sandbox/seatbelt.ts`，
通过 `/usr/bin/sandbox-exec -f <profile>` 包装 node-pty 的 shell 启动。

三档模式（环境变量 `SANDBOX_MODE`，默认 `workspace-write`）：

| 档位 | 文件写入 | 网络 | 适用场景 |
|---|---|---|---|
| `read-only` | 全部禁止（终端设备除外） | 默认放行，可关 | 代码审计、只读检查 |
| `workspace-write` | 仅工作区 + 系统临时目录 | 默认放行，可关 | 日常编程任务（默认） |
| `full-access` | 不限制（不启用 OS 沙箱） | 不限制 | 用户明确信任的场景 |

- `SANDBOX_ALLOW_NETWORK=0` 可在前两档下整体断网（适合离线审计任务）。
- 非 macOS 平台自动回退到策略层防护，并打印一次告警。Windows/Linux 的 OS 级隔离（受限 Token / bubblewrap）为后续规划。

### 3. 本次安全修复
- **软链接逃逸**：`resolveSafePath` 由字符串前缀判断改为「最深已存在祖先 realpath 后校验」，软链文件/软链目录/`../` 穿越均已回归测试拦截。
- **环境变量白名单**：子 shell 不再继承 daemon 全量环境（模型 API Key 等敏感凭据不再透传），仅保留 PATH/HOME/代理等基础变量。

## 二、后台运行（daemon 与 GUI 生命周期解耦）

### 1. 单实例保护
- 端口绑定是权威判据：`WebSocketServer` 遇 `EADDRINUSE` 时本进程打印提示并以退出码 0 静默结束。
- `~/.myagent/daemon.pid` 记录 pid 供诊断，正常退出时清理。
- Tauri 桌面端启动时先探测 `127.0.0.1:9527`（`daemon_already_running()`），已有实例（launchd 服务或另一进程）则直接复用，不再拉起 sidecar。

### 2. launchd 服务化（macOS）

```bash
cd packages/agent-daemon

# 开发模式（node + dist/index.js，需先 pnpm build）
pnpm service install

# 发行模式（Bun 编译的单文件 sidecar）
pnpm service install --bin ../../apps/desktop/src-tauri/binaries/agent-daemon-aarch64-apple-darwin

# 管理
pnpm service status | start | stop | restart | uninstall
```

- 注册为用户级 LaunchAgent（`com.myagent.daemon`）：登录自启（RunAtLoad）、崩溃自动拉起（KeepAlive.SuccessfulExit=false）、10s 重启节流。
- 服务默认监听 `127.0.0.1:9527`（比开发默认 `0.0.0.0` 更收敛）；需要局域网内其他客户端接入时 `--host 0.0.0.0` 重装。
- 数据与日志统一在 `MYAGENT_HOME`（默认 `~/.myagent`）：`agent-daemon.db`、`experts/`、`logs/daemon.{out,err}.log`。开发目录下已有的 db/experts 仍优先沿用（向后兼容）。
- Windows 服务化（计划任务 / WinSW）为后续规划。

### 3. 断线续传
- 所有任务级事件（DAG 更新、pty stdout、审批、task.finished）先写入 SQLite `task_events` 环形缓冲（全局递增 `seq`，默认保留 2 万条），再对在线客户端广播；广播事件附带 `seq`。
- 任务执行与 WS 连接完全脱钩：客户端断开不影响 DAG 推进；`tasks` 表记录任务终态（completed / failed / interrupted）。
- 新增 RPC：
  - `task.events { taskId?, sinceSeq, limit }` → 按 seq 补拉错过的事件
  - `task.list { limit }` → 任务列表与状态
  - `approval.list` → 当前仍挂起的审批
- CLI 与 Web 客户端已接入：重连后自动按 `lastSeq` 回放 + 重新弹出挂起审批，按 seq / approvalId 去重。
- daemon 重启时自动清理上一进程的遗留状态：挂起审批标记 `expired`，running 任务标记 `interrupted`。

### 4. 审批超时策略
- 中风险（文件写入）：挂起超过 `APPROVAL_TIMEOUT_MS`（默认 30 分钟）自动视为拒绝，避免后台任务被永久卡死；设 `0` 禁用。
- 高风险（终端命令）：永不超时，始终等待人工决策。

## 三、验证记录（2026-12-07）

- 全仓 `pnpm -r typecheck` 通过；daemon `tsc` 构建通过；Tauri `cargo check` 通过。
- Seatbelt 冒烟 7/7：工作区内写 ✅ / 工作区外写被拒 ✅ / 外部读允许 ✅ / API Key 不透传 ✅ / PATH 保留 ✅ / read-only 全拒 ✅ / full-access 正常 ✅
- 服务化与续传冒烟 12/12：单实例退出 ✅ / ping 携带沙箱档位 ✅ / 失败任务终态 ✅ / 事件带 seq ✅ / 重连补拉一致 ✅ / 无重复回放 ✅ / 中风险超时拒绝 ✅ / 高风险挂起可见可放行 ✅
- launchd 实机往返：install → state running → uninstall ✅
- fs 逃逸回归 3/3：软链文件 / 软链目录 / 路径穿越均拦截 ✅
- 环境修复：node-pty prebuild `spawn-helper` 丢失执行位已 `chmod +x`（pnpm 解包问题，重装依赖后如复现同样处理）。

## 四、第二批落地（2026-12-07）：长命令后台化 / 防休眠 / 通知 / Windows 服务化

### 1. 后台长命令 Job 系统（`sandbox/background-jobs.ts`）
- `pty.execCommand` 新增参数：
  - `background: true`：detached 独立进程组启动，立即返回 `{ jobId, pid }`，不受前台超时限制；stdout/stderr 落盘 `~/.myagent/logs/jobs/<jobId>.log`
  - `timeoutSec`：前台命令超时可调，默认 60s，上限 600s
- 新增系统工具（已加入 `SystemToolName`，内置构建验证专家已授权）：
  - `job.status`：查单个 job（含日志尾部）或列出任务全部 job
  - `job.output`：按字节 offset 增量拉取日志（用返回的 `nextOffset` 续读）
  - `job.kill`：SIGTERM → 5s 宽限 → SIGKILL，负 pid 组杀不留孤儿
- Seatbelt 沙箱与环境变量白名单对后台 job 同样生效；审批流程不变（background 命令同样走高危审批）。
- 持久化与重启恢复：`jobs` 表记录 pid/状态/日志路径；daemon 重启后探活分流——存活则继续轮询跟踪（死亡标记 `exited`），死亡则标记 `interrupted`。
- 事件 `job.started` / `job.finished` 走统一回放缓冲（带 seq，断线可补拉）；新增 `job.list` RPC 供客户端查询。

### 2. 防休眠 + 系统通知（`system/keep-awake.ts` / `system/notify.ts`）
- 任务与后台 job 共用引用计数：任一活跃时持有 `caffeinate -i` 防空闲休眠，全部结束即释放（macOS；Windows 原生断言待做）。
- 无任何已鉴权客户端在线时，任务完成 / 需要审批通过 macOS 通知中心提醒（osascript），避免后台任务静默卡在审批点。

### 3. Windows 服务化（`scripts/service-win.mjs`，`pnpm service:win`）
- 计划任务（schtasks ONLOGON，当前用户级、免管理员）+ 生成的 `daemon-launcher.cmd` 注入环境变量并循环拉起（崩溃 10s 重启，正常退出不重启）。
- `install / uninstall / status / start / stop` 全套；stop 走停止标志文件 + pid 结束。
- ⚠️ 在 macOS 上开发、按 schtasks 文档编写，Windows 实机验证待做。

### 4. 第二批验证记录
- 后台 job 冒烟 15/15：启动/事件/计数 ✅ 增量输出与 offset 续读 ✅ 终态与退出码 ✅ 沙箱对后台 job 生效（外部写被拒/内部写正常）✅ kill ✅ 重启接管存活孤儿→exited ✅ 死 pid→interrupted ✅ caffeinate 引用计数持有/释放 ✅
- hub 集成 5/5：job.list RPC ✅ background=true 返回 jobId ✅ timeoutSec=1 前台超时生效 ✅ 默认前台执行 ✅
- 全仓 typecheck + daemon 构建通过；service-win.mjs 语法检查通过。

## 五、第三批落地（2026-12-07）：Web 端后台任务管理界面

- 新增「后台任务」导航标签（`#jobs`，`components/JobConsole.tsx`）：
  - 左侧 job 列表：状态徽章（运行中/终止中/已完成/失败/已终止/已退出/已中断）、命令、耗时、退出码；`job.started/finished` 事件实时驱动刷新
  - 右侧日志查看：按字节 offset 增量拉取、2s 跟随轮询（可暂停）、自动吸底（上翻不打断）、显示工作区/pid/日志路径
  - 运行中 job 可终止：两步确认按钮，防误触
- 新增 RPC：`job.output`（offset 增量读日志，单次上限 64KB）、`job.kill`；共享类型 `BackgroundJobInfo` / `JobOutputResult` 入协议 SDK。
- kill 语义加固：kill 意图立即落库为 `terminating`，持有 exit 监听的实例（含重启后接管的孤儿轮询）据此正确判定 `killed`，修复跨实例/重启场景被误记为 `failed` 的边界。
- 验证：job RPC 端到端 7/7、job 系统回归 15/15、相关五包 typecheck 通过、daemon 构建通过、Web `next build` 生产构建通过。

## 六、第四批落地（2026-12-07）：多 agent 并发治理（排队限流 / 文件锁 / 全链路取消）

### 1. 并发信号量：任务级排队 + DAG 节点级限流
- `system/semaphore.ts`：FIFO 计数信号量（`acquire/release/available/queueLength`），release 直接把许可移交队首等待者，无惊群。
- 任务级：`MAX_CONCURRENT_TASKS`（默认 3）。槽位满时任务落库 `queued` 并广播 `task.queued{taskId,position}`；获得槽位后转 `running` 并广播 `task.started`。排队/运行期间均持有防休眠引用，`finishTask` 统一释放。
- 节点级：`MAX_NODES_PER_TASK`（默认 4）。DAG 同一层就绪节点经每任务独立信号量限流后并发执行，避免单任务瞬时打满模型池与 pty。
- 取消后的槽位语义：`task.cancel` 只是发起中止，槽位在任务实际收尾（模型请求/子进程退出）后释放；期间新任务先排队、随后自动开跑。

### 2. 工作区文件锁 + 写冲突检测
- `sandbox/file-locks.ts`：`withFileLock(key, fn)` 按绝对路径的 promise 链互斥，跨任务/跨节点对同一文件的写入串行化。
- `fs.writeFile` 丢失更新防护：审批通过后在锁内重读文件，若当前内容与模型读到的 `oldContent` 不一致（审批等待期间被其他任务改写），返回 `{status:"conflict"}` 提示模型重读合并后重试，绝不盲目覆盖。

### 3. task.cancel 全链路取消
- 新增 RPC `task.cancel`：AbortController 贯穿 编排器 → DAG 节点 → 模型调用（generateObject/stream 与降级链，中止不降级不计故障）→ pty 前台命令（abort 即 kill）→ 文件工具。
- 排队中任务取消：立即移出队列并终结为 `cancelled`，不占执行槽位；运行中任务取消：节点标 `⏹ 任务已取消`，不触发自动修复闭环，终态 `cancelled`。
- 取消时该任务名下挂起审批全部自动拒绝（resolvedBy=`task-cancelled`），不留僵尸审批。
- 后台 job 独立于任务生命周期：任务取消后 job 继续运行（工具 hint 已注明），需 `job.kill` 单独终止。
- 客户端：桌面端面板新增「进行中任务」卡片（运行中/排队中徽章 + 取消按钮）；CLI 新增 `/cancel`（取消最近一次任务），排队时有提示。

### 4. 第四批验证记录
- 并发/锁/取消综合冒烟 16/16：信号量挂起/移交/恢复 ✅ 同 key 文件锁串行 ✅ 慢审批写冲突被阻止且保留先落盘内容 ✅ 并发上限 1 时第二任务 queued ✅ 取消排队任务立即 cancelled ✅ 取消运行任务终态 cancelled ✅ 挂起审批自动拒绝 ✅ 取消后槽位回收（新任务最终开跑）✅
- 回归：后台 job 冒烟 15/15；相关五包 typecheck、daemon 构建、Web `next build` 全部通过。

## 七、第五批落地（2026-12-07）：共享任务队列 + 原子认领 + 主控派发

### 1. 共享队列底座（平等抢任务形态）
- tasks 表新增 `priority / claimed_by / parent_task_id / claim_mode / expert_id`（自动迁移，老库无损升级）。
- 新 RPC：
  - `task.enqueue`：入队不立即执行。`claimMode=auto`（默认）由派发泵在空闲槽位自动认领；`manual` 仅等 worker 显式认领。支持 priority（0–10，越大越先）。
  - `task.claim`：原子认领（条件 UPDATE 即互斥锁，并发抢同一任务只有一个成功）。可定向认领指定任务或按优先级认领下一个；槽位满时认领成功先排队，断线/释放则归还队列。
  - `task.release`：未开跑的认领释放回队列；已开跑的任务由 daemon 持有执行权，只能 `task.cancel`。
- 派发泵 `pumpQueue`：入队 / 任务终态释放槽位 / 认领释放 / daemon 启动 四个触发点，按优先级消化 auto 积压；`TASK_QUEUE_AUTO=0` 可关闭自动派发。
- 断线语义：认领客户端断开时，其名下尚未开跑的任务自动释放回队列（`task.released` 事件）供其他 worker 认领；已开跑任务不受影响。
- 重启语义升级：running → interrupted；已认领排队 → 释放认领保留 queued；未认领积压原样存活，启动后派发泵自动恢复消化（此前 queued 一律 interrupted）。
- 新事件：`task.enqueued / task.claimed / task.released`（走持久化回放缓冲，断线续传覆盖）。

### 2. 主控派发（主 agent 派活形态）
- 新系统工具 `task.spawn` / `task.query`，已授权给全栈主力编程专家（experts/fullstack-coder.md，已同步 ~/.myagent/experts）：
  - `task.spawn`：把可并行的独立子工作派生为子任务入共享队列，可指定专家（如 expert-test-verifier）；`parentTaskId` 关联、优先级默认父任务 +1（子任务先于普通积压获得槽位）。
  - `task.query`：查指定任务状态与已完成节点产出节选；无参列出自己派生的全部子任务。
- 死锁防护：只提供「派发 + 查询」，不提供阻塞等待；提示词要求派发后继续本节点工作、轮询不超过 2 次，避免父任务占槽互等。

### 3. 客户端
- Web 派发控制台「任务队列」卡片：运行中/排队中/待认领/积压徽章 + 优先级 + 指令摘要；积压任务可「认领执行」，全部可取消；连接建立时从 task.list 种子化（回放窗口外的积压也可见）。
- CLI 新命令：`/queue`（队列清单）、`/claim [taskId]`（认领下一个或定向认领）、`/enqueue [--manual] <指令>`（入队）。
- 协议 SDK 增 `TaskSummary` 共享类型；本机直连客户端（桌面端 / CLI）同步补齐 listTasks/enqueueTask/claimTask/releaseTask。

### 4. 第五批验证记录
- 队列综合冒烟 23/23：auto 入队即派发 ✅ manual 不被自动派发 ✅ 槽位满积压 ✅ 槽位满仍可认领排队 ✅ 并发抢同一任务互斥 ✅ 主动释放回队列 ✅ 断线自动释放 ✅ 槽位空出积压自动接力 ✅ 积压直接取消 ✅ 子任务父关联/优先级继承/指定专家 ✅ task.query 两种形态 ✅ 重启三种恢复语义 ✅
- 回归：并发/锁/取消 16/16、后台 job 15/15；五包 typecheck、daemon 构建、Web `next build` 全部通过。

## 八、后续规划（未实现）
- Windows OS 级隔离（受限 Token + Job Object 或 WSL2）：需 Windows 实机开发验证，当前 Windows 保持策略层审批防护。
- Windows 防休眠（SetThreadExecutionState 原生调用）与 toast 通知。
- Windows 服务化脚本（`pnpm service:win`）实机验证。
- 跨机器多 daemon 实例共享队列：当前队列/认领在单 daemon 内闭环（多客户端抢任务）；跨实例同步与租约机制待有真实多机场景再设计。