# 沙箱与后台运行实现说明

> 当前桌面权限和审批行为见 [桌面权限说明](desktop-permissions.md)。下文保留早期实现记录，运行行为以本节为准。

## 多实例执行

在「设置 → 通用 → 任务执行」选择并发预设。慢、标准、快分别允许每个任务同时运行 **2、4、8** 个独立的沙箱工具。自定义配置沿用 `execution.maxNodesPerTask`。引擎的总上限取可用 CPU 并行度（约束在 8 到 16 之间）与 `maxConcurrentTasks × maxNodesPerTask` 的较小值。提高上限后立即调度排队请求，降低上限时不打断已启动的命令。

在「设置 → 审批与模型 → 配置与诊断 → 运行诊断」查看当前占用、上限、排队、待审批数量和进程启动以来的峰值。

同一轮可以发出多条 `fs.readFile`、`fs.readFiles`、`fs.listDir`、`fs.listRoots`、`fs.searchCode`、`git.status`、`git.diff` 或只读 `pty.execCommand`。例如并行读取配置、查找入口、查询 Git 状态，再根据结果修改文件。需要写缓存、安装依赖或构建的命令保留原档位。

| 模块 | 运行约定 |
| --- | --- |
| `sandbox/runtime/instance-pool.ts` | 每个守护进程共享一个实例池。每次调用单独分配身份，终端各自启动新进程。优先调度占用较少的任务。相同或嵌套路径的读写冲突按提交顺序处理。排队和待审批合计达到 256 时，新调用返回 `SANDBOX_BUSY`。 |
| `sandbox/runtime/workspace-tools.ts` | 在排队后复核任务和目录。批量读取按文件逐个判断冲突，工作区写入按目标路径互斥。写入范围未知的命令占用整个授权工作区，完全访问的可写命令独占。启用工具钩子后保守调度。 |
| `sandbox/runtime/tool-batch.ts` | 第三方 Provider 只并发提交连续的、由宿主标记的只读调用。每次最多提交 16 条未完成的调用，有空位就继续提交。写入、审批交互、插件或未知工具前后按顺序等待。AI SDK 同时发起的调用也经过同一实例池。 |
| `sandbox/runtime/workspace-reader.ts`、`text-page.ts` | 异步执行 Git、遍历和分段读取。非 Git 目录的普通关键词直接匹配，正则匹配使用独立、可中止的工作线程。 |
| `transport/tasks/approval-manager.ts` | 人工或 Guardian 审批期间释放执行名额。同一任务中有冲突的后续操作继续等待。获批后重新申请名额并核对任务和目录。 |
| `transport/tasks/task-preparation.ts` | 整轮退出先撤销排队请求、结束并等待前台工具，再运行结束钩子。已登记的独立后台作业由作业管理器继续跟踪。 |

终端的 `readOnly: true` 要求操作系统强制只读，仍按审批策略判断。工作区可写档位下，已识别的简单查询命令也自动收紧到只读。工具实例共享已授权的工作目录，多个实例不会为同一文件自动创建不同副本。需要隔离改动时沿用任务工作树。

两个任务使用同一 Git 仓库的不同工作树时，可分别在自己的工作树中并行构建。只读源仓库只供文件和 Git 工具选择。若两条可写命令共享一个额外可写目录，调度器会让它们依次执行。

终端进程可读取 `OCIRA_SANDBOX_INSTANCE_ID`。前台 `pty.stdout` 附带 `sandboxId` 和 `toolCallId`，实时展示和历史回放按实例合并。模型收到的结果按原始请求顺序配对。单条命令失败不会取消同批的其他命令。

## 当前终端运行流程

前台命令、后台作业、项目初始化和任务钩子都由 `packages/agent-daemon/src/sandbox/` 下的同一组模块管理。审批决定命令是否获准执行，操作系统后端决定进程能访问什么。受限档位缺少所需的隔离能力时，启动前直接拒绝命令。

| 阶段 | 入口 | 约束 |
| --- | --- | --- |
| 能力检查 | `terminal-isolation.ts`、`os-sandbox.ts` | 宿主能力上报和命令执行共用后端选择。显式的 `networkMode` 优先，旧配置沿用 `allowNetwork`。 |
| 授权 | `pty-runner.ts`、`../transport/tasks/approval-manager.ts` | 审批前记录策略和各根目录的真实路径、设备号、文件编号。授权范围变更或原目录被替换后需要重新发起。 |
| 会话 | `terminal-session.ts` | 在异步准备后复核取消信号和当前权限。代理、启动器和描述符清理覆盖启动失败、拒绝、正常退出及中止。 |
| 启动 | `terminal-launch.ts`、`env-policy.ts` | 按后端组装参数和环境，校验实际返回的隔离标识。Linux 需要 Seccomp 时，所有入口都传递 fd 3。 |
| 执行 | `terminal-process.ts`、`configured-command.ts` | 前台与脚本异步运行。取消和超时会请求终止，并等待进程退出。结果最多保留开头 8,000 和结尾 16,000 个字符，前台继续推送实时输出。 |
| 后台 | `background-jobs.ts` | 进程启动并登记 PID 后才返回作业编号。作业单独持有代理直到退出。重启后只能跟踪遗留 PID，不能凭旧 PID 发送停止信号。 |

任务钩子在本轮权限上下文内执行。任务取消后不再启动新的结束钩子。已启动的独立后台作业仍由作业管理器负责，普通前台取消不会替代 `job.kill`。

### 网络与临时目录

- `full-access` 关闭系统沙箱。以下网络策略适用于 `read-only` 和 `workspace-write`。
- `full` 允许直接联网。`off` 要求后端提供断网隔离，并清除继承的代理配置。
- `restricted` 要求系统能将出站连接限制到本次命令的鉴权代理。当前由 macOS Seatbelt 提供。域名黑名单优先，空白名单拒绝所有目标。Linux 和 Windows 目前会拒绝启动这种命令。
- macOS 工作区可写模式默认还允许系统临时目录。需要排除时分别设置 `excludeTmpdirEnvVar` 和 `excludeSlashTmp`。没有项目的任务仅获准使用自己的 `MYAGENT_HOME/workspaces/<taskId>` 项目目录，其他引擎数据继续受保护。

### 本地回归

在仓库根目录使用与原生依赖匹配的 Node.js 22 运行下列检查。操作系统专属测试需要对应的宿主，Linux 和 Windows 的验收条件见 `.github/workflows/verify-native-sandboxes.yml`。

```sh
pnpm --filter @myagent/daemon exec tsc --noEmit
pnpm --filter @myagent/daemon exec vitest run src/sandbox src/transport/task-sandbox.test.ts src/transport/sandbox-multicall.test.ts src/transport/sandbox-stdio.test.ts src/transport/task-resume-stdio.test.ts src/model-provider-runtime/task-runner.test.ts src/system/settings.test.ts
pnpm --filter @myagent/daemon exec vitest run --dir src --maxWorkers=3
```

在 macOS 上还可以直接验证本机构建的 ARM64 守护进程。测试启动独立进程和本地流式模型接口，检查同轮多工具、历史回放、动态调节并发，以及取消一个项目后另一个项目的审批和写入。测试目录使用独立的临时配置与数据库。

```sh
OCIRA_TEST_SIDECAR="$PWD/apps/desktop/src-tauri/binaries/agent-daemon-aarch64-apple-darwin" \
  pnpm --filter @myagent/daemon exec vitest run src/transport/sandbox-stdio.test.ts
```

### 多开压测

在支持只读和断网隔离的宿主上运行。脚本在临时目录中创建独立数据库、项目和配置，固定模型请求，实际执行审批、操作系统沙箱、命令和事件落库。每组在同一目录读取 8 个不同的文件，先预热，再按 1、4、8 个并发名额各跑三次。脚本逐条核对输出、调用编号、实例编号、并发峰值和资源回收，打印三轮中位数。结果不含在线推理延迟。

```sh
pnpm --filter @myagent/daemon sandbox:bench
pnpm --filter @myagent/daemon sandbox:bench --no-delay
```

默认在 macOS 和 Linux 上每条命令先等待 120 毫秒，模拟相互独立的 I/O。传 `--no-delay` 只执行文件读取。Windows 使用 `Get-Content`，没有附加等待。

## 历史实现记录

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
- macOS 安装守护进程依赖时，[安装脚本](../packages/agent-daemon/scripts/prepare-pty.mjs) 会核对 node-pty 的 `spawn-helper`。缺少执行位时创建独立副本，仅为文件所有者增加执行权限。

## 四、第二批落地（2026-12-07）：长命令后台化 / 防休眠 / 通知 / Windows 服务化

### 1. 后台长命令 Job 系统（`sandbox/background-jobs.ts`）
- `pty.execCommand` 新增参数：
  - `background: true`：detached 独立进程组启动，立即返回 `{ jobId, pid }`，不受前台超时限制；stdout/stderr 落盘 `~/.myagent/logs/jobs/<jobId>.log`
  - 前台命令的 `timeoutSec` 默认 180 秒，上限 600 秒。后台作业由宿主按作业编号、所属任务和实际命令核对。节点等待预算由 `TASK_JOB_WAIT_MS` 控制，默认 600 秒，可取消。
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

## 八、第六批落地（2026-12-19）：三端 OS 沙箱对标 Codex / 离线远控邮箱与云端回退 / 跨多机分布式租约队列

### 1. 跨操作系统 OS 沙箱统一补齐（对标 Codex）
- 统一调度层 `sandbox/os-sandbox.ts` + 只读保护子路径 `sandbox/protected-subpaths.ts`：
  - **三端统一启用**：在 `read-only` 与 `workspace-write` 模式下，macOS / Linux / Windows **无论审批策略为何**均自动启用经探针验证的 OS 级沙箱，失败时 fail-closed 不宣称隔离。
  - **保护子路径对标 Codex**：`workspace-write` 模式下默认将 `.git`（含 Git worktree `gitdir:` 指向目标）、`.myagent`、`.ocira`、`.codex`、`.agents` 以及引擎数据目录锁定为只读，防止子进程篡改仓库元数据或权限配置。
  - **macOS (`sandbox/seatbelt.ts`)**：`sandbox-exec` 探针验证 + `require-not` 与尾部显式 `deny file-write*` 保护子路径 + `deny file-read-data` 敏感凭据读阻断（`~/.ssh` / `~/.aws` / `~/.gnupg` / `~/.kube` / 引擎密钥与 DB）+ 禁剪贴板/辅助功能 Mach 服务 + 三档网络（`full` / `restricted` 内核锁定 `localhost:<proxyPort>` / `off`）+ `extraWritableRoots` / `excludeTmpdirEnvVar` / `excludeSlashTmp`。
  - **Linux (`sandbox/linux-sandbox.ts` + `sandbox/linux-seccomp.ts`)**：`/usr/bin/bwrap` 覆盖 `read-only` 与 `workspace-write` 全审批策略，`--ro-bind` 覆写保护子路径，`--unshare-net` 强制断网；新增纯 TypeScript 生成的 `x86_64` / `aarch64` **Seccomp-BPF** 过滤器经 `bwrap --seccomp 3` 注入内核，阻断 `ptrace` / `io_uring_*` / `bpf` / `userfaultfd` / `perf_event_open` / `mount` / `setns` / `unshare` 及断网下的非 `AF_UNIX` 套接字。
  - **Windows (`sandbox/windows-sandbox.ts`)**：双后端（`sandbox.windowsBackend`: `auto | restricted-token | wsl2`）+ Win32 设备命名空间（`\\?\` / `\\.\`）与 DOS 保留设备名（`NUL`/`CON`/`COM1`）拦截：
    1. 原生 `windows-restricted-token`：内置纯 C# Win32 启动器（`.NET csc.exe` 原子编译缓存），实现 `CreateRestrictedToken(DISABLE_MAX_PRIVILEGE | LUA_TOKEN + 禁用 Administrators S-1-5-32-544)`、低完整性级别（`S-1-16-4096` MIC + 退出 `finally` 自动恢复中完整性避免污染 ACL + 保护子路径与 `--deny-read` 敏感目录保护）、`Job Object`（`KILL_ON_JOB_CLOSE` + `ACTIVE_PROCESS=64` + `JOB_MEMORY=4GiB` + `BasicUIRestrictions` 禁剪贴板/桌面逃逸）与断网模式下的无网络能力位 `AppContainer`；
    2. `windows-wsl2`：`wsl.exe --exec /usr/bin/bwrap` 映射盘符路径并构建完整命名空间与 `--unshare-net` 隔离；
    - ⚠️ Windows 实机内核运行验证仍需在 Windows 宿主上执行，未实机验证前探针会自动按结果 fail-closed。
  - **托管网络过滤代理 (`sandbox/network-proxy.ts`) + 环境变量策略 (`sandbox/env-policy.ts`) + 拦截分类器 (`sandbox/denial-detector.ts`)**：
    - `networkMode="restricted"` 时启动每会话独立鉴权的 `127.0.0.1` HTTP/HTTPS `CONNECT` 过滤代理，支持 `allowedDomains` / `blockedDomains` 通配匹配、DNS 级 SSRF/私网/云元数据（`169.254.169.254` / `127.0.0.0/8` / RFC1918 / `::1`）阻断与审计记录；
    - 统一环境变量清洗强制剥离一切密钥/令牌变量并注入 `OCIRA_SANDBOX*` 标识；命令遭沙箱拒绝时自动标注 `sandboxDenied` / `denialCategory`（`filesystem-write | filesystem-read | network | syscall`）与非绕过提示。
  - 同步补齐 Windows `SetThreadExecutionState` 防休眠（`system/keep-awake.ts`）与 WinRT Toast 通知（`system/notify.ts`）。

### 2. 解除桌面宿主在线依赖（离线指令邮箱 + 云端回退执行）
- **离线远控指令邮箱（`apps/cloud-relay/src/remote/offline-queue.ts` + 迁移 `012_distributed_queue_and_offline.sql`）**：
  - 桌面离线时，移动端/Web 可提交 `task.start` / `task.enqueue` / `task.followUp` / `task.cancel` / `approval.resolve` / `task.reviewBotResult` / `worktree.apply` / `worktree.discard` 到 `POST /v1/remote/offline-commands`（支持 `clientCommandId` 幂等、查询与执行前取消）；
  - v2 配对客户端支持非交互式 X25519 + HKDF-SHA256 + AES-256-GCM 离线零知识封包（`sealOfflineCommandWeb` / `sealOfflineCommandMobile` → 宿主 `openOfflineCommand`），中继全程不可见业务明文；
  - 桌面宿主上线后 `RemoteManager.drainOfflineCommands()` 自动拉取、解密、复核 `checkScope()` 权限边界后本地派发并 ACK，同时修复 Web 端 v2 客户端离线时误触发握手超时与缺失自动重连的问题。
- **云端自主回退执行器（`apps/cloud-relay/src/remote/cloud-executor.ts`）**：
  - 全部桌面宿主离线时，支持调用 `POST /v1/remote/cloud-tasks` 直接在云端执行任务与多轮追问，结果按标准 `cloud_tasks` / `cloud_task_rounds` / `cloud_task_events`（`device_id = "cloud-runner"`）落库，三端历史视图零特殊逻辑即可统一查阅。

### 3. 跨多台开发机的分布式共享任务队列与租约机制
- **云端分布式队列与租约状态机（`apps/cloud-relay/src/queue/service.ts`）**：
  - 复用 `remote_hosts` 扩展宿主心跳、沙箱能力、工作区清单与并发槽位（并修复 `onlineHosts` 多配对引用计数）；
  - `distributed_tasks` 表以 Postgres 事务条件更新实现跨开发机互斥认领，每次认领签发唯一 `leaseToken` 并递增单调 `lease_epoch`（fencing token）；
  - 支持能力/工作区/目标宿主亲和路由、`renewLease` 续租、`markRunning` / `complete` / `release` 强 fencing 校验、超时自动回收故障转移与超 `max_attempts` 转入 `dead_letter`。
- **宿主分布式队列守护（`packages/agent-daemon/src/system/distributed-queue.ts`）与本地 SQLite 租约**：
  - 与本机 `taskSemaphore` 共享并发槽位，每 `ttl / 3` 自动续租；一旦续租返回 `lease_lost` / `task_cancelled` 立即中止本地执行防脑裂；优雅停机自动释放租约实现零等待转移；
  - 本地 SQLite `tasks` 表同步补齐 `lease_token / lease_expires_at / lease_epoch` 与 `task.renewLease` RPC，RPC 新增 `queue.distributed.*` 与 `remote.offlineQueue.drain`。

## 九、待实机验证项
- Windows 原生受限 Token + Job Object + AppContainer 及 WSL2 沙箱、Windows 防休眠/Toast 与 `pnpm service:win` 需在真实 Windows 10/11 宿主环境执行实机冒烟验证。
