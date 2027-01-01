import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export type AppMode = "personal" | "commercial";
export type SandboxMode = "read-only" | "workspace-write" | "full-access";

/**
 * 数据主目录：服务化（launchd / 开机自启）运行时 cwd 不可依赖，
 * 所有持久化数据统一落在 MYAGENT_HOME（默认 ~/.myagent）。
 * 兼容旧行为：若 cwd 下存在历史 agent-daemon.db / experts（开发目录运行），优先沿用。
 */
const homeDir = process.env.MYAGENT_HOME || path.join(os.homedir(), ".myagent");

function preferLegacyLocal(localPath: string, homePath: string): string {
  return !process.env.VITEST && fs.existsSync(localPath) ? path.resolve(localPath) : homePath;
}

const VALID_SANDBOX_MODES: SandboxMode[] = ["read-only", "workspace-write", "full-access"];
const rawSandboxMode = (process.env.SANDBOX_MODE || "workspace-write") as SandboxMode;

export const daemonConfig = {
  mode: (process.env.APP_MODE as AppMode) || "personal",
  host: process.env.DAEMON_HOST || "127.0.0.1",
  port: Number(process.env.DAEMON_PORT || 9527),
  homeDir,
  logsDir: path.join(homeDir, "logs"),
  dbPath: process.env.DAEMON_DB_PATH || (process.env.VITEST && !process.env.MYAGENT_HOME
    ? ":memory:" : preferLegacyLocal("./agent-daemon.db", path.join(homeDir, "agent-daemon.db"))),
  expertsDir: process.env.EXPERTS_DIR || preferLegacyLocal("./experts", path.join(homeDir, "experts")),

  /** OS 级沙箱档位。受限终端缺少所需的系统隔离能力时拒绝启动。 */
  sandboxMode: VALID_SANDBOX_MODES.includes(rawSandboxMode) ? rawSandboxMode : "workspace-write",
  /** workspace-write / read-only 档位下是否放行网络（安装依赖、构建需要联网时保持 true） */
  sandboxAllowNetwork: process.env.SANDBOX_ALLOW_NETWORK !== "0",

  /**
   * 中风险审批（文件写入）挂起超时：超时自动视为拒绝，避免后台任务被永久卡死。
   * 高风险审批（终端命令）不设超时，始终等待人工决策。0 表示禁用超时。
   */
  approvalTimeoutMs: Number(process.env.APPROVAL_TIMEOUT_MS ?? 30 * 60_000),

  /** task_events 回放缓冲保留的最大事件条数（超出后从最旧开始裁剪） */
  taskEventBufferSize: Number(process.env.TASK_EVENT_BUFFER_SIZE || 100_000),

  /** 全局同时执行的任务数上限；超出的任务进入 queued 排队，槽位空出后按序启动 */
  maxConcurrentTasks: Number(process.env.MAX_CONCURRENT_TASKS || 3),
  /** 单个任务内同时执行的 DAG 专家节点数上限（保护模型池与本机资源） */
  maxNodesPerTask: Number(process.env.MAX_NODES_PER_TASK || 4),

  /**
   * 单个节点 / 子 Agent 的模型工具调用步数上限。
   * 复杂工程实现、多文件改造与构建调试常需要 40-80+ 步工具交互，上限过低会在做到关键处被截断。
   */
  taskNodeMaxSteps: Math.max(4, Number(process.env.TASK_NODE_MAX_STEPS) || 128),

  /** 独立于模型步数，在本轮可取消的等待窗口内接收构建与检查的最终退出码。 */
  taskJobWaitMs: Math.max(1_000, Number(process.env.TASK_JOB_WAIT_MS) || 600_000),

  /** 共享队列自动派发：空闲槽位自动认领 auto 模式积压任务；0 关闭（仅显式认领/派发） */
  queueAutoDispatch: process.env.TASK_QUEUE_AUTO !== "0",

  /**
   * 群任务板自动认领：任务板上出现待认领任务、或群内任务结算后，自动派发空闲 Bot 认领剩余任务。
   * 0 关闭（只在用户点击「让 Bot 认领并开工」时派发）。
   */
  groupBoardAutoDispatch: process.env.GROUP_BOARD_AUTO !== "0",

  /**
   * 群聊对话结论自动派活：讨论回合结束且回复里形成可执行结论时，自动把结论派给合适的空闲成员开工。
   * 0 关闭（仍需手动切到派活并选人）；单次派发还受冷却、窗口上限和幂等约束。
   */
  groupChatAutoDispatch: process.env.GROUP_CHAT_AUTO !== "0",

  /** 登录会话 Token 有效期（默认 30 天），到期后客户端需重新登录 */
  authTokenTtlMs: Number(process.env.AUTH_TOKEN_TTL_MS || 30 * 24 * 3600_000),

  /** 登录限流：滑动窗口内连续失败达到上限后临时拒绝登录尝试 */
  authLoginMaxFailures: Number(process.env.AUTH_LOGIN_MAX_FAILURES || 5),
  authLoginLockMs: Number(process.env.AUTH_LOGIN_LOCK_MS || 60_000)
};

// 确保服务化运行所需目录存在
fs.mkdirSync(homeDir, { recursive: true });
fs.mkdirSync(daemonConfig.logsDir, { recursive: true });
fs.mkdirSync(path.dirname(daemonConfig.dbPath), { recursive: true });
