import { randomUUID } from "node:crypto";
import fs from "node:fs";
import { createServer, type Server } from "node:http";
import path from "node:path";
import { createInterface } from "node:readline";
import { WebSocketServer, WebSocket } from "ws";
import type { CoreMessage } from "ai";
import { AUTH_RPC_ERRORS, ChatSendInputSchema, RpcRequestSchema, TaskModelChoiceSchema, type BotInfo, type GroupInfo, type GroupMemberState, type SystemToolName } from "@myagent/protocol-sdk";
import { AuthRpcError, authService } from "../auth/service.js";
import { daemonConfig } from "../config.js";
import { daemonDb, type BotRow, type GroupRow, type TaskRow } from "../db/sqlite.js";
import { expertRegistry } from "../experts/loader.js";
import { modelPool } from "../model-pool/gateway.js";
import { scanLocalAgents } from "../model-pool/local-agents.js";
import { analyzeImages } from "../model-pool/vision.js";
import { MultiExpertDagOrchestrator, type TaskModelSelection } from "../orchestrator/dag-engine.js";
import { createWorkspaceTools } from "../sandbox/fs-safe.js";
import type { ApprovalDecision } from "../sandbox/approvals.js";
import { APP_VERSION, DAEMON_VERSION } from "../version.js";
import {
  applyWorktreeToWorkspace,
  commitWorktreeChanges,
  createWorktree,
  discardWorktree,
  repoRootOf,
  worktreeDiff,
  type WorktreeInfo
} from "../sandbox/git-worktree.js";
import { PtySandboxRunner } from "../sandbox/pty-runner.js";
import { BackgroundJobManager } from "../sandbox/background-jobs.js";
import { KeepAwake } from "../system/keep-awake.js";
import { notifyDesktop } from "../system/notify.js";
import { Semaphore } from "../system/semaphore.js";
import { createQueueTools } from "../system/queue-tools.js";
import { requireAttachments, saveAttachment } from "../system/attachments.js";
import { installPlugin, listPlugins, uninstallPlugin } from "../system/plugins.js";
import { buildMemoryContext } from "../system/memory-context.js";
import { createEntry, deleteEntry, listDir, readFile, renameEntry, writeFile } from "../system/fs-ops.js";
import { buildAccountOverview } from "../system/account.js";
import { cloudSession } from "../system/cloud-session.js";

interface PendingApproval {
  resolve: (decision: ApprovalDecision) => void;
  taskId: string;
  timer?: NodeJS.Timeout;
}

const CHAT_SYSTEM_PROMPT =
  "你是一个多模型协同 AI 助手（MyAgent 对话模式）。如果需要执行本地代码或操作文件，请提示用户将任务派发至已连接的桌面端 Agent Daemon。";

/** 从对话消息 content（字符串或多模态 parts）提取纯文本 */
function chatTextOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .filter((p): p is { type: "text"; text: string } => p?.type === "text" && typeof p.text === "string")
      .map((p) => p.text)
      .join("\n");
  }
  return "";
}

/** 从对话消息 content 提取图片 dataURL 列表 */
function chatImagesOf(content: unknown): string[] {
  if (!Array.isArray(content)) return [];
  return content
    .filter((p): p is { type: "image"; image: string } => p?.type === "image" && typeof p.image === "string")
    .map((p) => p.image);
}

interface ActiveChat {
  controller: AbortController;
  owner: WebSocket;
}

/**
 * stdio 模式下的虚拟客户端：只实现 ws-server 用到的那部分 WebSocket 成员
 * （send / readyState / on），让 1400 行 RPC 处理逻辑无需区分传输层。
 * 发送 = 写入 stdout 一行；接收 = stdin 每行投递一次 message。
 */
class StdioClient {
  public readyState: number = WebSocket.OPEN;
  private messageHandlers: ((raw: unknown) => void)[] = [];
  private closeHandlers: (() => void)[] = [];

  public send(data: string) {
    process.stdout.write(`${data}\n`);
  }

  public on(event: "message" | "close", handler: (arg?: unknown) => void) {
    if (event === "message") this.messageHandlers.push(handler as (raw: unknown) => void);
    else this.closeHandlers.push(handler as () => void);
  }

  public deliver(line: string) {
    for (const handler of this.messageHandlers) handler(line);
  }

  public disconnect() {
    this.readyState = WebSocket.CLOSED;
    for (const handler of this.closeHandlers) handler();
    this.closeHandlers = [];
  }
}

export class DaemonControlHub {
  private wss: WebSocketServer;
  /** stdio 模式下不创建 HTTP server（零端口） */
  private httpServer: Server | null = null;
  private clients = new Set<WebSocket>();
  /** 已完成连接级鉴权的 socket -> 会话 Token（未初始化密码时所有连接视为已鉴权） */
  private authedSockets = new Map<WebSocket, string>();
  private pendingApprovals = new Map<string, PendingApproval>();
  private activeChats = new Map<string, ActiveChat>();
  private ptyRunner: PtySandboxRunner;
  private orchestrator: MultiExpertDagOrchestrator;
  private jobManager: BackgroundJobManager;
  private keepAwake = new KeepAwake();
  private eventCountSincePrune = 0;
  /** 全局任务并发上限；超出的任务排队等待槽位 */
  private taskSemaphore = new Semaphore(daemonConfig.maxConcurrentTasks);
  /** 运行/排队中的任务 -> 取消控制器与启动状态 */
  private activeTasks = new Map<string, { controller: AbortController; started: boolean }>();
  /** 认领客户端 -> 其认领且尚未开跑的任务；断线时释放回共享队列 */
  private queueClaims = new Map<WebSocket, Set<string>>();
  /** 群聊派发的任务 -> 归属群与机器人（任务事件聚合进群消息流的事实来源） */
  private groupTasks = new Map<string, { groupId: string; botId: string }>();

  /** 端口绑定结果：true = 启动成功；false = 端口被占用（已有实例）或启动失败 */
  public ready: Promise<boolean>;

  /**
   * 传输方式：
   * - ws：独立服务（CLI / 服务化部署），监听端口，保留 /health 与单实例守卫；
   * - stdio：桌面端持有的子进程，不监听任何端口，由 Tauri 经 stdin/stdout 驱动同一条连接。
   */
  private transport: "ws" | "stdio";

  constructor(transport: "ws" | "stdio" = "ws") {
    this.transport = transport;
    this.wss = new WebSocketServer({ noServer: true });
    if (transport === "stdio") {
      // 零端口模式：连接在 attachStdio() 时接入
      this.ready = Promise.resolve(true);
    } else {
      // 裸 HTTP 只提供一个无鉴权的 /health（版本/存活探测），其余请求仍要求升级为 WebSocket
      const httpServer = createServer((req, res) => {
        if (req.method === "GET" && req.url?.split("?")[0] === "/health") {
          res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
          res.end(
            JSON.stringify({
              service: "agent-daemon",
              version: DAEMON_VERSION,
              appVersion: APP_VERSION,
              pid: process.pid,
              uptimeSec: Math.round(process.uptime())
            })
          );
          return;
        }
        res.writeHead(426, { "Content-Type": "text/plain; charset=utf-8" });
        res.end("Upgrade Required");
      });
      this.httpServer = httpServer;
      httpServer.on("upgrade", (req, socket, head) => {
        this.wss.handleUpgrade(req, socket, head, (ws) => this.wss.emit("connection", ws, req));
      });
      this.ready = new Promise<boolean>((resolve) => {
        httpServer.once("listening", () => resolve(true));
        httpServer.once("error", (err: NodeJS.ErrnoException) => {
          if (err.code === "EADDRINUSE") {
            console.log(
              `[Daemon] 端口 ${daemonConfig.port} 已被占用：已有 daemon 实例在运行，本进程退出（单实例保护）`
            );
          } else {
            console.error(`[Daemon] WebSocket 服务启动失败: ${err.message}`);
          }
          resolve(false);
        });
        httpServer.listen(daemonConfig.port, daemonConfig.host);
      });
    }
    this.ptyRunner = new PtySandboxRunner(
      (taskId, chunk) => this.broadcast({ type: "pty.stdout", taskId, chunk }),
      (req) => this.requestApproval(req)
    );
    // 后台长命令 job：与任务共用防休眠引用计数
    this.jobManager = new BackgroundJobManager(
      (event) => this.broadcast(event),
      (delta) => (delta > 0 ? this.keepAwake.acquire() : this.keepAwake.release())
    );
    this.orchestrator = new MultiExpertDagOrchestrator({
      broadcast: (event) => this.broadcast(event),
      getAllSystemTools: (workspaceRoot, taskId, abortSignal) => {
        const fsTools = createWorkspaceTools(workspaceRoot, taskId, (req) => this.requestApproval(req), abortSignal);
        return {
          ...fsTools,
          "pty.execCommand": this.ptyRunner.createExecTool(workspaceRoot, taskId, this.jobManager, abortSignal),
          ...this.jobManager.createTools(workspaceRoot, taskId),
          ...createQueueTools(
            {
              spawn: (p) => this.spawnSubTask(p),
              query: (currentTaskId, targetTaskId) => this.queryTaskStatus(currentTaskId, targetTaskId)
            },
            workspaceRoot,
            taskId
          )
        } as Record<SystemToolName, any>;
      }
    });
    this.bindEvents();
  }

  /**
   * stdio 模式启动：把 stdin 的每一行投递给与 WebSocket 完全相同的连接处理逻辑，
   * 响应与事件写回 stdout。父进程（桌面端）退出导致 stdin EOF 时，本进程同步退出，
   * 因此不会留下孤儿引擎。
   */
  public attachStdio() {
    if (this.transport !== "stdio") throw new Error("attachStdio 仅适用于 stdio 传输模式");
    const client = new StdioClient();
    // 复用同一条连接处理链路：直接向 wss 投递一次 connection 事件
    this.wss.emit("connection", client as unknown as WebSocket, { socket: { remoteAddress: "stdio" } });

    const reader = createInterface({ input: process.stdin, crlfDelay: Infinity });
    reader.on("line", (line) => {
      if (!line.trim()) return;
      client.deliver(line);
    });
    reader.on("close", () => {
      client.disconnect();
      process.exit(0);
    });
  }

  /**
   * 连接是否已鉴权。未设置访问密码前保持开放接入（兼容历史 Web / CLI）；
   * 设置后必须 login / verify，且会话 Token 过期即失效。
   */
  private isAuthed(ws: WebSocket): boolean {
    if (authService.isOpenAccess()) return true;
    const token = this.authedSockets.get(ws);
    if (!token) return false;
    if (!authService.isTokenValid(token)) {
      this.authedSockets.delete(ws);
      return false;
    }
    return true;
  }

  /**
   * 任务级事件先落 SQLite 回放缓冲（附带全局 seq），再对在线客户端广播。
   * 客户端断线重连后可通过 task.events 按 seq 补拉错过的事件。
   * 鉴权启用后，事件只广播给已登录连接，防止未鉴权端窃取任务数据。
   */
  public broadcast(event: Record<string, unknown>) {
    let outbound = event;
    if (typeof event.taskId === "string") {
      try {
        const seq = daemonDb.appendTaskEvent(event.taskId, event);
        outbound = { ...event, seq };
        if (++this.eventCountSincePrune >= 500) {
          this.eventCountSincePrune = 0;
          daemonDb.pruneTaskEvents(daemonConfig.taskEventBufferSize);
        }
      } catch (err) {
        console.error(`[Daemon] 事件持久化失败（不影响广播）: ${String(err)}`);
      }
      // 群聊任务：把执行事件聚合为群内进度/结果/审批消息与成员状态
      try {
        this.relayGroupEvent(event.taskId, outbound);
      } catch (err) {
        console.error(`[Daemon] 群事件聚合失败（不影响广播）: ${String(err)}`);
      }
    }
    this.emit(outbound);
  }

  /** 仅广播不持久化（群消息/成员状态等已有独立持久化通道的事件） */
  private emit(event: Record<string, unknown>) {
    const payload = JSON.stringify({ jsonrpc: "2.0", method: "daemon.event", params: event });
    for (const client of this.clients) {
      if (client.readyState === WebSocket.OPEN && this.isAuthed(client)) {
        client.send(payload);
      }
    }
  }

  /**
   * 群聊进度同步：任务事件 → 群消息（持久化）+ 成员状态 pill（实时）。
   * 确定性状态机语义：只有关键状态跃迁落群消息，过程流（node running/pty 输出）不刷屏。
   */
  private relayGroupEvent(taskId: string, event: Record<string, unknown>) {
    let gt = this.groupTasks.get(taskId);
    if (!gt) {
      const task = daemonDb.getTask(taskId);
      if (!task?.groupId || !task.botId) return;
      gt = { groupId: task.groupId, botId: task.botId };
      this.groupTasks.set(taskId, gt);
    }
    const { groupId, botId } = gt;
    const post = (kind: "progress" | "result" | "approval", content: string, meta?: Record<string, unknown>) => {
      const message = daemonDb.appendGroupMessage({ groupId, sender: "bot", botId, kind, content, taskId, meta: meta ?? null });
      this.emit({ type: "group.message", groupId, message });
    };
    const setStatus = (status: GroupMemberState) => this.emit({ type: "group.member_status", groupId, botId, taskId, status });
    const type = String(event.type);
    if (type === "task.queued") {
      setStatus("queued");
      post("progress", "已进入执行队列，等待空闲槽位", { status: "queued" });
    } else if (type === "task.started") {
      setStatus("running");
      post("progress", "开始执行任务", { status: "running" });
    } else if (type === "dag.node_update") {
      const status = String(event.status ?? "");
      const title = typeof event.title === "string" && event.title ? event.title : String(event.nodeId ?? "");
      if (status === "completed") post("progress", `步骤完成：${title}`, { status, nodeTitle: title });
      else if (status === "failed") post("progress", `步骤失败：${title}`, { status, nodeTitle: title });
    } else if (type === "task.vision_analyzed") {
      post("progress", `已分析 ${Array.isArray(event.attachmentIds) ? event.attachmentIds.length : 0} 张图片附件，视觉产出并入上下文`, {
        status: "running"
      });
    } else if (type === "approval.required") {
      setStatus("awaiting_approval");
      post("approval", String(event.summary ?? "等待人工审批"), {
        approvalId: String(event.approvalId ?? ""),
        riskLevel: event.riskLevel as "medium" | "high",
        actionType: String(event.actionType ?? ""),
        command: (event.payload as { command?: string })?.command,
        filePath: (event.payload as { filePath?: string })?.filePath
      });
    } else if (type === "approval.resolved") {
      const approved = Boolean(event.approved);
      post("progress", approved ? "审批已允许，继续执行" : "审批已拒绝", { status: approved ? "running" : "failed" });
      setStatus(this.groupMemberStateOf(daemonDb.getTask(taskId)));
    } else if (type === "worktree.committed") {
      post("progress", `工作树变更已提交到分支 ${String(event.branch ?? "")}（${Number(event.changedFiles ?? 0)} 个文件）`, {
        changedFiles: Number(event.changedFiles ?? 0),
        branch: String(event.branch ?? "")
      });
    } else if (type === "task.finished") {
      const status = String(event.status ?? "failed") as GroupMemberState;
      setStatus(status);
      const label = status === "completed" ? "任务完成" : status === "cancelled" ? "任务已取消" : "任务失败";
      post("result", label, { status });
    }
  }

  /** 成员状态事实来源：最近一次群派发任务的状态 + 挂起审批 */
  private groupMemberStateOf(task: TaskRow | undefined): GroupMemberState {
    if (!task) return "idle";
    if (task.status === "running" || task.status === "queued") {
      const pending = daemonDb.listPendingApprovals().some((a) => a.taskId === task.id);
      return pending ? "awaiting_approval" : task.status;
    }
    return task.status;
  }

  /** 对话流事件只发给发起请求的客户端，避免多端互串 */
  private sendTo(ws: WebSocket, event: Record<string, unknown>) {
    if (ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({ jsonrpc: "2.0", method: "daemon.event", params: event }));
    }
  }

  /**
   * 多轮对话流：会话历史由 daemon 持久化并按 sessionId 续接，
   * 用户消息（含图片）在 chat.send  handler 中已落库，这里只负责流式生成与助手消息落库。
   */
  private async runChatStream(
    ws: WebSocket,
    chatId: string,
    sessionId: string,
    parsed: { messages: { role: string; content: unknown }[]; preferredModelId?: string; strict?: boolean }
  ) {
    const controller = new AbortController();
    this.activeChats.set(chatId, { controller, owner: ws });

    // 从 DB 重建上下文（最近 40 条），图片以多模态 parts 传给视觉通道
    const history = daemonDb.getChatMessages(sessionId, 40);
    const messages: CoreMessage[] = history.map((m) => {
      if (m.role === "user" && m.images && m.images.length > 0) {
        return {
          role: "user",
          content: [
            ...(m.content ? [{ type: "text" as const, text: m.content }] : []),
            ...m.images.map((img) => ({ type: "image" as const, image: img }))
          ]
        };
      }
      return { role: m.role, content: m.content };
    });
    const hasImages = history.some((m) => m.images && m.images.length > 0);
    const memory = buildMemoryContext();
    const system = memory ? `${CHAT_SYSTEM_PROMPT}\n\n${memory}` : CHAT_SYSTEM_PROMPT;

    let routed: { endpointId: string; logicalModelId: string } | null = null;
    let assistantText = "";
    try {
      const result = modelPool.streamWithFallback({
        traceId: chatId,
        expertId: "user-chat",
        tier: parsed.preferredModelId ? undefined : hasImages ? "vision" : "fast",
        preferredModelId: parsed.preferredModelId,
        strict: parsed.strict,
        system,
        messages,
        abortSignal: controller.signal,
        onRoute: (info) => {
          routed = info;
        }
      });

      // 消费 fullStream 而非 textStream：ai v4 的 textStream 会吞掉错误导致请求永不收敛，
      // fullStream 的 error part 可显式抛出，finish part 携带真实 usage
      let usageInfo: { promptTokens?: number; completionTokens?: number } | undefined;
      for await (const part of result.fullStream) {
        if (part.type === "text-delta") {
          assistantText += part.textDelta;
          this.sendTo(ws, { type: "chat.delta", chatId, sessionId, delta: part.textDelta });
        } else if (part.type === "error") {
          throw part.error instanceof Error ? part.error : new Error(String(part.error));
        } else if (part.type === "finish") {
          usageInfo = part.usage;
        }
      }

      if (assistantText.trim()) {
        daemonDb.appendChatMessage({ sessionId, role: "assistant", content: assistantText });
      }
      const hit = routed as { endpointId: string; logicalModelId: string } | null;
      this.sendTo(ws, {
        type: "chat.done",
        chatId,
        sessionId,
        logicalModelId: hit?.logicalModelId ?? "",
        endpointId: hit?.endpointId ?? "",
        fellBack: Boolean(parsed.preferredModelId && hit && hit.logicalModelId !== parsed.preferredModelId),
        usage: usageInfo
          ? { inputTokens: usageInfo.promptTokens ?? 0, outputTokens: usageInfo.completionTokens ?? 0 }
          : undefined
      });
    } catch (err) {
      if (controller.signal.aborted) {
        // 手动停止：已生成的部分也落库，保留对话现场
        if (assistantText.trim()) {
          daemonDb.appendChatMessage({ sessionId, role: "assistant", content: assistantText });
        }
        const hit = routed as { endpointId: string; logicalModelId: string } | null;
        this.sendTo(ws, {
          type: "chat.done",
          chatId,
          sessionId,
          logicalModelId: hit?.logicalModelId ?? "",
          endpointId: hit?.endpointId ?? "",
          fellBack: false
        });
      } else {
        this.sendTo(ws, { type: "chat.error", chatId, sessionId, message: err instanceof Error ? err.message : String(err) });
      }
    } finally {
      this.activeChats.delete(chatId);
    }
  }

  public requestApproval(params: {
    taskId: string;
    riskLevel: "medium" | "high";
    actionType: "pty.execCommand" | "fs.writeFile";
    summary: string;
    payload: { command?: string; filePath?: string; unifiedDiff?: string };
  }): Promise<ApprovalDecision> {
    const approvalId = `app_${randomUUID().slice(0, 8)}`;
    daemonDb.createApproval({
      id: approvalId,
      taskId: params.taskId,
      actionType: params.actionType,
      summary: params.summary,
      payload: params.payload
    });

    this.broadcast({
      type: "approval.required",
      approvalId,
      ...params
    });

    // 无人在线时通过系统通知提醒审批，避免后台任务静默卡在审批点
    if (!this.hasOnlineClients()) {
      notifyDesktop("MyAgent 等待审批", params.summary);
    }

    return new Promise<ApprovalDecision>((resolve) => {
      const pending: PendingApproval = { resolve, taskId: params.taskId };
      // 中风险审批超时自动拒绝，避免后台任务被永久卡死；高风险始终等待人工决策
      if (params.riskLevel === "medium" && daemonConfig.approvalTimeoutMs > 0) {
        pending.timer = setTimeout(() => {
          console.log(`[Daemon] 审批 ${approvalId} 超时（${daemonConfig.approvalTimeoutMs}ms），自动视为拒绝`);
          this.resolveApproval(approvalId, false, "timeout");
        }, daemonConfig.approvalTimeoutMs);
      }
      this.pendingApprovals.set(approvalId, pending);
    });
  }

  /** content：逐块接受时由客户端回传的最终文件内容（仅 fs.writeFile 审批使用）；feedback：拒绝时附带的审阅意见 */
  public resolveApproval(approvalId: string, approved: boolean, resolvedBy = "client", content?: string, feedback?: string) {
    const pending = this.pendingApprovals.get(approvalId);
    if (!pending) return false;

    this.pendingApprovals.delete(approvalId);
    if (pending.timer) clearTimeout(pending.timer);
    daemonDb.resolveApproval(approvalId, approved, resolvedBy);
    pending.resolve({
      approved,
      ...(approved && typeof content === "string" ? { content } : {}),
      ...(feedback ? { feedback } : {})
    });

    this.broadcast({
      type: "approval.resolved",
      approvalId,
      taskId: pending.taskId,
      approved
    });
    return true;
  }

  private bindEvents() {
    this.wss.on("connection", (ws, req) => {
      this.clients.add(ws);
      console.log(`[Daemon] 终端接入: ${req.socket.remoteAddress} (在线: ${this.clients.size})`);

      ws.on("close", () => {
        this.clients.delete(ws);
        this.authedSockets.delete(ws);
        // 该客户端断开时终止其名下所有进行中的对话流，避免空转烧 Token
        for (const [chatId, chat] of this.activeChats) {
          if (chat.owner === ws) chat.controller.abort();
        }
        // 认领客户端断线：尚未开跑的认领任务释放回共享队列，供其他 worker 认领；
        // 已开跑的任务由 daemon 持有执行权，不受客户端断线影响
        const claims = this.queueClaims.get(ws);
        if (claims) {
          this.queueClaims.delete(ws);
          for (const taskId of claims) {
            this.releaseUnstartedClaim(taskId, "认领客户端断线");
          }
          this.pumpQueue();
        }
      });

      ws.on("message", async (raw) => {
        let requestId: string | number | undefined;
        try {
          const parsed = RpcRequestSchema.safeParse(JSON.parse(raw.toString()));
          if (!parsed.success) {
            ws.send(JSON.stringify({ jsonrpc: "2.0", error: { code: -32600, message: "Invalid RPC Request" } }));
            return;
          }

          const { id, method, params = {} } = parsed.data;
          requestId = id;

          // ---------- 鉴权路由（无需登录即可调用） ----------
          if (method === "auth.status") {
            ws.send(JSON.stringify({ jsonrpc: "2.0", id, result: authService.status(this.isAuthed(ws)) }));
            return;
          }
          if (method === "auth.setup") {
            const session = authService.setup(params);
            this.authedSockets.set(ws, session.token);
            ws.send(JSON.stringify({ jsonrpc: "2.0", id, result: session }));
            return;
          }
          if (method === "auth.login") {
            const session = authService.login(params);
            this.authedSockets.set(ws, session.token);
            ws.send(JSON.stringify({ jsonrpc: "2.0", id, result: session }));
            return;
          }
          if (method === "auth.verify") {
            const result = authService.verify(params);
            if (result.valid) this.authedSockets.set(ws, String(params.token));
            ws.send(JSON.stringify({ jsonrpc: "2.0", id, result }));
            return;
          }
          if (method === "auth.logout") {
            const result = authService.logout(params);
            if (this.authedSockets.get(ws) === String(params.token)) this.authedSockets.delete(ws);
            ws.send(JSON.stringify({ jsonrpc: "2.0", id, result }));
            return;
          }

          // ---------- 连接级鉴权门禁：其余业务方法必须已登录 ----------
          if (method !== "system.ping" && !this.isAuthed(ws)) {
            ws.send(
              JSON.stringify({
                jsonrpc: "2.0",
                id,
                error: { code: AUTH_RPC_ERRORS.UNAUTHORIZED, message: "连接未鉴权，请先登录（auth.login / auth.verify）" }
              })
            );
            return;
          }

          if (method === "system.ping") {
            ws.send(
              JSON.stringify({
                jsonrpc: "2.0",
                id,
                result: {
                  status: "alive",
                  mode: daemonConfig.mode,
                  sandboxMode: daemonConfig.sandboxMode,
                  ts: Date.now(),
                  auth: authService.status(this.isAuthed(ws))
                }
              })
            );
          } else if (method === "experts.list") {
            ws.send(JSON.stringify({ jsonrpc: "2.0", id, result: expertRegistry.listExperts() }));
          } else if (method === "experts.save") {
            const saved = expertRegistry.saveExpertToDisk(params);
            ws.send(JSON.stringify({ jsonrpc: "2.0", id, result: saved }));
          } else if (method === "models.snapshot") {
            await modelPool.syncOfficialModels();
            ws.send(JSON.stringify({ jsonrpc: "2.0", id, result: modelPool.getSnapshot() }));
          } else if (method === "models.addPersonal") {
            const snap = await modelPool.addPersonalModel(params);
            ws.send(JSON.stringify({ jsonrpc: "2.0", id, result: snap }));
            this.broadcast({ type: "models.updated" });
          } else if (method === "models.addEndpoint") {
            const snap = modelPool.addAndPersistEndpoint(params);
            ws.send(JSON.stringify({ jsonrpc: "2.0", id, result: snap }));
            this.broadcast({ type: "models.updated" });
          } else if (method === "models.toggleEndpoint") {
            const snap = modelPool.toggleEndpoint(String(params.endpointId), Boolean(params.enabled));
            ws.send(JSON.stringify({ jsonrpc: "2.0", id, result: snap }));
            this.broadcast({ type: "models.updated" });
          } else if (method === "models.deleteEndpoint") {
            const snap = modelPool.deleteEndpoint(String(params.endpointId));
            ws.send(JSON.stringify({ jsonrpc: "2.0", id, result: snap }));
            this.broadcast({ type: "models.updated" });
          } else if (method === "models.probeEndpoint") {
            const res = await modelPool.probeEndpoint(String(params.endpointId));
            ws.send(JSON.stringify({ jsonrpc: "2.0", id, result: res }));
          } else if (method === "models.createLogicalModel") {
            const snap = modelPool.createLogicalModel(params);
            ws.send(JSON.stringify({ jsonrpc: "2.0", id, result: snap }));
            this.broadcast({ type: "models.updated" });
          } else if (method === "models.deleteLogicalModel") {
            const snap = modelPool.deleteLogicalModel(String(params.logicalModelId));
            ws.send(JSON.stringify({ jsonrpc: "2.0", id, result: snap }));
            this.broadcast({ type: "models.updated" });
          } else if (method === "models.fetchRemoteModels") {
            const res = await modelPool.fetchRemoteModels(params as any);
            ws.send(JSON.stringify({ jsonrpc: "2.0", id, result: res }));
          } else if (method === "local.scanAgents") {
            const knownIds = modelPool.getSnapshot().logicalModels.map((m) => m.id);
            const res = await scanLocalAgents(knownIds);
            ws.send(JSON.stringify({ jsonrpc: "2.0", id, result: res }));
          } else if (method === "local.importAgent") {
            const snap = modelPool.importLocalAgent(params);
            ws.send(JSON.stringify({ jsonrpc: "2.0", id, result: snap }));
            this.broadcast({ type: "models.updated" });
          } else if (method === "chat.send") {
            const parsed = ChatSendInputSchema.parse(params);
            const chatId = `chat_${randomUUID().slice(0, 8)}`;
            const lastMsg = parsed.messages[parsed.messages.length - 1];
            const lastText = chatTextOf(lastMsg?.content);
            const lastImages = chatImagesOf(lastMsg?.content);

            let sessionId = parsed.sessionId ? String(parsed.sessionId) : "";
            const existing = sessionId ? daemonDb.getChatSession(sessionId) : undefined;
            if (existing) {
              // 续接会话：只落库本轮新用户消息，历史由 DB 提供
              if (lastMsg?.role === "user") {
                daemonDb.appendChatMessage({ sessionId, role: "user", content: lastText, images: lastImages });
              }
              if (existing.title === "新对话" && lastText.trim()) {
                daemonDb.renameChatSession(sessionId, lastText.trim().slice(0, 40));
              }
            } else {
              // 新会话：客户端带来的消息全部作为初始历史落库
              sessionId = `cs_${randomUUID().slice(0, 8)}`;
              const firstUser = parsed.messages.find((m) => m.role === "user");
              const title = chatTextOf(firstUser?.content).trim().slice(0, 40) || "新对话";
              daemonDb.createChatSession(sessionId, title);
              for (const m of parsed.messages) {
                if (m.role === "system") continue;
                daemonDb.appendChatMessage({
                  sessionId,
                  role: m.role as "user" | "assistant",
                  content: chatTextOf(m.content),
                  images: chatImagesOf(m.content)
                });
              }
            }
            ws.send(JSON.stringify({ jsonrpc: "2.0", id, result: { chatId, sessionId, status: "accepted" } }));
            void this.runChatStream(ws, chatId, sessionId, parsed);
          } else if (method === "chat.cancel") {
            const chat = this.activeChats.get(String(params.chatId));
            if (chat && chat.owner === ws) chat.controller.abort();
            ws.send(JSON.stringify({ jsonrpc: "2.0", id, result: { cancelled: Boolean(chat) } }));
          } else if (method === "chat.sessions") {
            ws.send(JSON.stringify({ jsonrpc: "2.0", id, result: daemonDb.listChatSessions(Number(params.limit || 100)) }));
          } else if (method === "chat.history") {
            const sessionId = String(params.sessionId || "");
            if (!daemonDb.getChatSession(sessionId)) throw new Error(`会话不存在: ${sessionId}`);
            const messages = daemonDb.getChatMessages(sessionId, Number(params.limit || 200)).map((m) => ({
              id: m.id,
              sessionId: m.sessionId,
              role: m.role,
              content: m.content,
              images: m.images ?? undefined,
              createdAt: m.createdAt
            }));
            ws.send(JSON.stringify({ jsonrpc: "2.0", id, result: { sessionId, messages } }));
          } else if (method === "chat.renameSession") {
            const title = String(params.title || "").trim();
            if (!title) throw new Error("会话标题不能为空");
            const ok = daemonDb.renameChatSession(String(params.sessionId || ""), title.slice(0, 60));
            if (!ok) throw new Error("会话不存在");
            ws.send(JSON.stringify({ jsonrpc: "2.0", id, result: { renamed: true } }));
          } else if (method === "chat.deleteSession") {
            const ok = daemonDb.deleteChatSession(String(params.sessionId || ""));
            ws.send(JSON.stringify({ jsonrpc: "2.0", id, result: { deleted: ok } }));
          } else if (method === "project.add") {
            const projectPath = path.resolve(String(params.path || "").trim());
            if (!projectPath || !fs.existsSync(projectPath) || !fs.statSync(projectPath).isDirectory()) {
              throw new Error(`项目目录不存在或不是文件夹: ${projectPath}`);
            }
            const name = String(params.name || "").trim() || path.basename(projectPath);
            const isNew = !daemonDb.listProjects().some((p) => p.path === projectPath);
            daemonDb.addProject(projectPath, name);
            if (isNew) this.broadcast({ type: "project.added", path: projectPath, name });
            ws.send(JSON.stringify({ jsonrpc: "2.0", id, result: { path: projectPath, name, createdAt: Date.now() } }));
          } else if (method === "project.remove") {
            const projectPath = path.resolve(String(params.path || "").trim());
            const removed = daemonDb.removeProject(projectPath);
            if (removed) this.broadcast({ type: "project.removed", path: projectPath });
            ws.send(JSON.stringify({ jsonrpc: "2.0", id, result: { removed } }));
          } else if (method === "project.list") {
            ws.send(JSON.stringify({ jsonrpc: "2.0", id, result: daemonDb.listProjects() }));
          } else if (method === "attachment.upload") {
            const info = saveAttachment(params as { name?: string; mimeType?: string; data: string });
            ws.send(JSON.stringify({ jsonrpc: "2.0", id, result: info }));
          } else if (method === "plugin.list") {
            ws.send(JSON.stringify({ jsonrpc: "2.0", id, result: listPlugins() }));
          } else if (method === "plugin.install") {
            const info = installPlugin(String(params.source || ""));
            this.broadcast({ type: "plugin.installed", pluginId: info.id, name: info.name, expertIds: info.expertIds });
            ws.send(JSON.stringify({ jsonrpc: "2.0", id, result: info }));
          } else if (method === "plugin.uninstall") {
            const res = uninstallPlugin(String(params.pluginId || ""));
            this.broadcast({ type: "plugin.uninstalled", pluginId: String(params.pluginId), expertIds: res.expertIds });
            ws.send(JSON.stringify({ jsonrpc: "2.0", id, result: res }));
          } else if (method === "memory.list") {
            const projectPath = params.projectPath ? path.resolve(String(params.projectPath)) : undefined;
            const botId = params.botId ? String(params.botId) : undefined;
            ws.send(JSON.stringify({ jsonrpc: "2.0", id, result: daemonDb.listMemories(projectPath, botId) }));
          } else if (method === "memory.add") {
            const content = String(params.content || "").trim();
            if (!content) throw new Error("记忆内容不能为空");
            const scope = params.scope === "project" ? "project" : params.scope === "bot" ? "bot" : "global";
            const projectPath = scope === "project" ? path.resolve(String(params.projectPath || "").trim()) : null;
            if (scope === "project" && !projectPath) throw new Error("项目级记忆必须指定 projectPath");
            const botId = scope === "bot" ? String(params.botId || "").trim() : null;
            if (scope === "bot" && !daemonDb.getBot(botId!)) throw new Error("机器人级记忆必须指定存在的 botId");
            const memId = `mem_${randomUUID().slice(0, 8)}`;
            daemonDb.addMemory({ id: memId, scope, projectPath, botId, content: content.slice(0, 500) });
            this.broadcast({ type: "memory.updated" });
            ws.send(JSON.stringify({ jsonrpc: "2.0", id, result: { id: memId, scope, projectPath, botId, content, createdAt: Date.now(), updatedAt: Date.now() } }));
          } else if (method === "memory.update") {
            const content = String(params.content || "").trim();
            if (!content) throw new Error("记忆内容不能为空");
            const ok = daemonDb.updateMemory(String(params.id || ""), content.slice(0, 500));
            if (!ok) throw new Error("记忆条目不存在");
            this.broadcast({ type: "memory.updated" });
            ws.send(JSON.stringify({ jsonrpc: "2.0", id, result: { updated: true } }));
          } else if (method === "memory.delete") {
            const ok = daemonDb.deleteMemory(String(params.id || ""));
            if (ok) this.broadcast({ type: "memory.updated" });
            ws.send(JSON.stringify({ jsonrpc: "2.0", id, result: { deleted: ok } }));
          } else if (method === "bot.create") {
            const name = String(params.name || "").trim();
            if (!name) throw new Error("机器人名称不能为空");
            const expertId = String(params.expertId || "");
            if (!expertRegistry.listExperts().some((e) => e.id === expertId)) throw new Error(`专家不存在: ${expertId}`);
            const botId = `bot_${randomUUID().slice(0, 8)}`;
            daemonDb.createBot({
              id: botId,
              name: name.slice(0, 40),
              avatar: String(params.avatar || "🤖").slice(0, 8),
              expertId,
              persona: String(params.persona || "").slice(0, 2000),
              preferredModelId: params.preferredModelId ? String(params.preferredModelId) : null
            });
            this.emit({ type: "bot.updated", botId });
            ws.send(JSON.stringify({ jsonrpc: "2.0", id, result: this.botView(daemonDb.getBot(botId)!) }));
          } else if (method === "bot.update") {
            const botId = String(params.botId || "");
            if (!daemonDb.getBot(botId)) throw new Error(`机器人不存在: ${botId}`);
            const patch: { name?: string; avatar?: string; expertId?: string; persona?: string; preferredModelId?: string | null } = {};
            if (params.name !== undefined) {
              const name = String(params.name).trim();
              if (!name) throw new Error("机器人名称不能为空");
              patch.name = name.slice(0, 40);
            }
            if (params.avatar !== undefined) patch.avatar = String(params.avatar).slice(0, 8);
            if (params.expertId !== undefined) {
              const expertId = String(params.expertId);
              if (!expertRegistry.listExperts().some((e) => e.id === expertId)) throw new Error(`专家不存在: ${expertId}`);
              patch.expertId = expertId;
            }
            if (params.persona !== undefined) patch.persona = String(params.persona).slice(0, 2000);
            if (params.preferredModelId !== undefined) patch.preferredModelId = params.preferredModelId ? String(params.preferredModelId) : null;
            daemonDb.updateBot(botId, patch);
            this.emit({ type: "bot.updated", botId });
            ws.send(JSON.stringify({ jsonrpc: "2.0", id, result: this.botView(daemonDb.getBot(botId)!) }));
          } else if (method === "bot.delete") {
            const botId = String(params.botId || "");
            const affected = daemonDb.listGroups().filter((g) => g.memberIds.includes(botId)).map((g) => g.id);
            const ok = daemonDb.deleteBot(botId);
            if (ok) {
              this.emit({ type: "bot.updated", botId });
              for (const groupId of affected) this.emit({ type: "group.updated", groupId });
            }
            ws.send(JSON.stringify({ jsonrpc: "2.0", id, result: { deleted: ok } }));
          } else if (method === "bot.list") {
            ws.send(JSON.stringify({ jsonrpc: "2.0", id, result: daemonDb.listBots().map((b) => this.botView(b)) }));
          } else if (method === "group.create") {
            const name = String(params.name || "").trim();
            if (!name) throw new Error("群聊名称不能为空");
            const projectPath = path.resolve(String(params.projectPath || "").trim());
            if (!fs.existsSync(projectPath) || !fs.statSync(projectPath).isDirectory()) throw new Error(`项目目录不存在: ${projectPath}`);
            const isolation = params.isolation === "local" ? "local" : "worktree";
            if (!daemonDb.listProjects().some((p) => p.path === projectPath)) {
              daemonDb.addProject(projectPath, path.basename(projectPath));
              this.broadcast({ type: "project.added", path: projectPath, name: path.basename(projectPath) });
            }
            const groupId = `grp_${randomUUID().slice(0, 8)}`;
            daemonDb.createGroup({ id: groupId, name: name.slice(0, 60), projectPath, isolation });
            for (const botId of Array.isArray(params.memberIds) ? params.memberIds.map(String) : []) {
              if (daemonDb.getBot(botId)) daemonDb.addGroupMember(groupId, botId);
            }
            this.emit({ type: "group.updated", groupId });
            ws.send(JSON.stringify({ jsonrpc: "2.0", id, result: this.groupView(daemonDb.getGroup(groupId)!) }));
          } else if (method === "group.rename") {
            const groupId = String(params.groupId || "");
            const name = String(params.name || "").trim();
            if (!name) throw new Error("群聊名称不能为空");
            if (!daemonDb.renameGroup(groupId, name.slice(0, 60))) throw new Error("群聊不存在");
            this.emit({ type: "group.updated", groupId });
            ws.send(JSON.stringify({ jsonrpc: "2.0", id, result: { renamed: true } }));
          } else if (method === "group.delete") {
            const groupId = String(params.groupId || "");
            const ok = daemonDb.deleteGroup(groupId);
            if (ok) this.emit({ type: "group.updated", groupId });
            ws.send(JSON.stringify({ jsonrpc: "2.0", id, result: { deleted: ok } }));
          } else if (method === "group.list") {
            ws.send(JSON.stringify({ jsonrpc: "2.0", id, result: daemonDb.listGroups().map((g) => this.groupView(g)) }));
          } else if (method === "group.addMember") {
            const groupId = String(params.groupId || "");
            const botId = String(params.botId || "");
            if (!daemonDb.getGroup(groupId)) throw new Error("群聊不存在");
            if (!daemonDb.getBot(botId)) throw new Error("机器人不存在");
            const added = daemonDb.addGroupMember(groupId, botId);
            if (added) this.emit({ type: "group.updated", groupId });
            ws.send(JSON.stringify({ jsonrpc: "2.0", id, result: { added } }));
          } else if (method === "group.removeMember") {
            const groupId = String(params.groupId || "");
            const removed = daemonDb.removeGroupMember(groupId, String(params.botId || ""));
            if (removed) this.emit({ type: "group.updated", groupId });
            ws.send(JSON.stringify({ jsonrpc: "2.0", id, result: { removed } }));
          } else if (method === "group.messages") {
            const groupId = String(params.groupId || "");
            if (!daemonDb.getGroup(groupId)) throw new Error("群聊不存在");
            ws.send(JSON.stringify({ jsonrpc: "2.0", id, result: { groupId, messages: daemonDb.getGroupMessages(groupId, Number(params.limit || 300)) } }));
          } else if (method === "group.members") {
            const groupId = String(params.groupId || "");
            if (!daemonDb.getGroup(groupId)) throw new Error("群聊不存在");
            const members = daemonDb.listGroupMembers(groupId).map((botId) => {
              const task = daemonDb.latestGroupTask(groupId, botId);
              return { botId, taskId: task?.id ?? null, status: this.groupMemberStateOf(task), updatedAt: task?.updatedAt ?? 0 };
            });
            ws.send(JSON.stringify({ jsonrpc: "2.0", id, result: members }));
          } else if (method === "group.send") {
            const groupId = String(params.groupId || "");
            const group = daemonDb.getGroup(groupId);
            if (!group) throw new Error("群聊不存在");
            const content = String(params.content || "").trim();
            if (!content) throw new Error("消息内容不能为空");
            const bots = daemonDb
              .listGroupMembers(groupId)
              .map((id) => daemonDb.getBot(id))
              .filter((b): b is BotRow => Boolean(b));
            if (bots.length === 0) throw new Error("群内还没有机器人，请先添加成员");
            // @ 路由：显式 @ 的机器人接力；无 @ = 全员并行开工（Orca Bot Group 语义）
            const mentioned = bots.filter((b) => content.includes(`@${b.name}`));
            const targets = mentioned.length > 0 ? mentioned : bots;
            const userMsg = daemonDb.appendGroupMessage({ groupId, sender: "user", botId: null, kind: "text", content, taskId: null, meta: null });
            this.emit({ type: "group.message", groupId, message: userMsg });
            const groupCtx = this.buildGroupContext(groupId);
            const dispatches: { botId: string; botName: string; taskId: string; status: string }[] = [];
            for (const bot of bots.filter((b) => targets.includes(b))) {
              const taskId = `task_${randomUUID().slice(0, 8)}`;
              try {
                let worktree: WorktreeInfo | null = null;
                if (group.isolation === "worktree") worktree = createWorktree(group.project_path, taskId);
                daemonDb.createTask({
                  id: taskId,
                  prompt: content,
                  workspacePath: group.project_path,
                  isolation: group.isolation,
                  worktreePath: worktree?.worktreePath,
                  branchName: worktree?.branch,
                  baseRef: worktree?.baseRef,
                  worktreeState: worktree ? "active" : undefined,
                  expertId: bot.expert_id,
                  groupId,
                  botId: bot.id
                });
                this.groupTasks.set(taskId, { groupId, botId: bot.id });
                if (worktree) {
                  this.broadcast({ type: "worktree.created", taskId, worktreePath: worktree.worktreePath, branch: worktree.branch, baseRef: worktree.baseRef });
                }
                const memory = buildMemoryContext(path.resolve(group.project_path), bot.id);
                const persona = bot.persona ? `【你的角色设定（Soul）】\n${bot.persona}\n\n` : "";
                const effectivePrompt = `${persona}${memory ? `${memory}\n\n` : ""}${groupCtx}【群聊任务指令】${content}`;
                const modelSelection = bot.preferred_model_id ? { preferredModelId: bot.preferred_model_id, strict: false } : undefined;
                const status = this.launchTask(taskId, effectivePrompt, worktree?.worktreePath ?? group.project_path, bot.expert_id, modelSelection, 1, []);
                dispatches.push({ botId: bot.id, botName: bot.name, taskId, status });
              } catch (err) {
                // 单个机器人派发失败不阻断其他成员：失败原因作为系统消息落群
                const message = daemonDb.appendGroupMessage({
                  groupId,
                  sender: "system",
                  botId: bot.id,
                  kind: "text",
                  content: `派发 ${bot.name} 失败：${err instanceof Error ? err.message : String(err)}`,
                  taskId: null,
                  meta: { error: err instanceof Error ? err.message : String(err) }
                });
                this.emit({ type: "group.message", groupId, message });
                dispatches.push({ botId: bot.id, botName: bot.name, taskId, status: "failed" });
              }
            }
            ws.send(JSON.stringify({ jsonrpc: "2.0", id, result: { groupId, messageId: userMsg.id, dispatches } }));
          } else if (method === "fs.list") {
            ws.send(JSON.stringify({ jsonrpc: "2.0", id, result: listDir(String(params.path || ""), Boolean(params.showHidden)) }));
          } else if (method === "fs.read") {
            ws.send(JSON.stringify({ jsonrpc: "2.0", id, result: readFile(String(params.path || "")) }));
          } else if (method === "fs.write") {
            const result = writeFile(String(params.path || ""), String(params.content ?? ""), Boolean(params.createParents));
            this.broadcast({ type: "fs.changed", path: result.path, kind: "write" });
            ws.send(JSON.stringify({ jsonrpc: "2.0", id, result }));
          } else if (method === "fs.create") {
            const kind = params.kind === "dir" ? "dir" : "file";
            const entry = createEntry(String(params.path || ""), kind);
            this.broadcast({ type: "fs.changed", path: entry.path, kind: "create" });
            ws.send(JSON.stringify({ jsonrpc: "2.0", id, result: entry }));
          } else if (method === "fs.rename") {
            const result = renameEntry(String(params.path || ""), String(params.newPath || ""));
            this.broadcast({ type: "fs.changed", path: result.path, kind: "rename" });
            ws.send(JSON.stringify({ jsonrpc: "2.0", id, result }));
          } else if (method === "fs.delete") {
            const result = deleteEntry(String(params.path || ""), Boolean(params.recursive));
            this.broadcast({ type: "fs.changed", path: result.path, kind: "delete" });
            ws.send(JSON.stringify({ jsonrpc: "2.0", id, result }));
          } else if (method === "account.overview") {
            ws.send(JSON.stringify({ jsonrpc: "2.0", id, result: buildAccountOverview() }));
          } else if (method === "cloud.status") {
            ws.send(JSON.stringify({ jsonrpc: "2.0", id, result: cloudSession.status() }));
          } else if (method === "cloud.session") {
            // 桌面端登录云账号后把会话交给本机引擎：云网关官方模型随之可用（无需设备接入凭证）
            const status = cloudSession.set(String(params.cloudUrl ?? ""), params.session ?? null);
            await modelPool.syncCloudModels();
            this.broadcast({ type: "models.updated" });
            ws.send(JSON.stringify({ jsonrpc: "2.0", id, result: status }));
          } else if (method === "approval.resolve") {
            const ok = this.resolveApproval(
              String(params.approvalId),
              Boolean(params.approved),
              "client",
              typeof params.content === "string" ? params.content : undefined,
              typeof params.feedback === "string" ? params.feedback : undefined
            );
            ws.send(JSON.stringify({ jsonrpc: "2.0", id, result: { resolved: ok } }));
          } else if (method === "approval.list") {
            // 重连补拉：当前仍在等待人工决策的审批（含其他客户端触发的）
            ws.send(JSON.stringify({ jsonrpc: "2.0", id, result: daemonDb.listPendingApprovals() }));
          } else if (method === "task.list") {
            const limit = Number(params.limit || 50);
            const rows = daemonDb.listTasks(limit) as (TaskRow & { attachmentIdsJson?: string | null })[];
            const tasks = rows.map((r) => {
              const execution = daemonDb.getTaskRound(r.id, r.round);
              return {
                ...r,
                attachmentIds: r.attachmentIdsJson ? (JSON.parse(r.attachmentIdsJson) as string[]) : [],
                modelChoice: execution?.modelChoice,
                modelName: execution?.modelSelection?.displayName,
                modelSource: execution?.modelSelection?.source
              };
            });
            ws.send(JSON.stringify({ jsonrpc: "2.0", id, result: tasks }));
          } else if (method === "job.list") {
            const jobs = daemonDb.listJobs(params.taskId ? String(params.taskId) : undefined, Number(params.limit || 50));
            ws.send(JSON.stringify({ jsonrpc: "2.0", id, result: jobs }));
          } else if (method === "job.output") {
            const res = this.jobManager.output(String(params.jobId || ""), Number(params.offset || 0), Math.min(Number(params.maxBytes || 16000), 64000));
            ws.send(JSON.stringify({ jsonrpc: "2.0", id, result: res }));
          } else if (method === "job.kill") {
            const res = this.jobManager.kill(String(params.jobId || ""));
            ws.send(JSON.stringify({ jsonrpc: "2.0", id, result: res }));
          } else if (method === "task.events") {
            // 断线续传：按全局 seq 补拉错过的事件；taskId 可选（不传则拉全部任务）
            const events = daemonDb.getTaskEvents({
              taskId: params.taskId ? String(params.taskId) : undefined,
              sinceSeq: Number(params.sinceSeq || 0),
              limit: Number(params.limit || 500)
            });
            ws.send(JSON.stringify({ jsonrpc: "2.0", id, result: { events } }));
          } else if (method === "task.start") {
            const taskId = `task_${randomUUID().slice(0, 8)}`;
            const prompt = String(params.prompt || "");
            const workspace = String(params.workspace || process.cwd());
            const expertId = params.expertId ? String(params.expertId) : undefined;
            const isolation = params.isolation === "worktree" ? "worktree" : "local";
            const attachmentIds = Array.isArray(params.attachmentIds) ? params.attachmentIds.map(String) : [];
            if (attachmentIds.length > 0) requireAttachments(attachmentIds);
            const modelChoice = params.modelChoice === undefined ? undefined : TaskModelChoiceSchema.parse(params.modelChoice);
            const modelSelection: TaskModelSelection | undefined = modelChoice
              ? await modelPool.selectTaskModel(modelChoice, attachmentIds.length > 0)
              : params.preferredModelId
                ? { preferredModelId: String(params.preferredModelId), strict: Boolean(params.strict) }
                : undefined;

            // 派发即注册项目：侧栏多项目列表与任务分组共用同一事实来源
            const projectPath = path.resolve(workspace);
            const memory = buildMemoryContext(projectPath);
            const effectivePrompt = memory ? `${memory}\n\n【任务指令】${prompt}` : prompt;
            if (!daemonDb.listProjects().some((p) => p.path === projectPath)) {
              const name = path.basename(projectPath);
              daemonDb.addProject(projectPath, name);
              this.broadcast({ type: "project.added", path: projectPath, name });
            }

            // worktree 隔离：先建工作树再落任务记录，失败则整个请求报错（不产生脏任务）
            let worktree: WorktreeInfo | null = null;
            if (isolation === "worktree") {
              worktree = createWorktree(workspace, taskId);
            }
            daemonDb.createTask({
              id: taskId,
              prompt,
              status: "queued",
              workspacePath: workspace,
              isolation,
              worktreePath: worktree?.worktreePath,
              branchName: worktree?.branch,
              baseRef: worktree?.baseRef,
              worktreeState: worktree ? "active" : undefined,
              attachmentIds,
              expertId,
              execution: { prompt: effectivePrompt, expertId, attachmentIds, modelChoice, modelSelection }
            });
            if (worktree) {
              this.broadcast({
                type: "worktree.created",
                taskId,
                worktreePath: worktree.worktreePath,
                branch: worktree.branch,
                baseRef: worktree.baseRef
              });
            }
            const status = this.launchTask(taskId, effectivePrompt, worktree?.worktreePath ?? workspace, expertId, modelSelection, 1, attachmentIds);
            ws.send(JSON.stringify({ jsonrpc: "2.0", id, result: {
              taskId, status, isolation, branch: worktree?.branch, modelChoice,
              modelName: modelSelection?.displayName, modelSource: modelSelection?.source
            } }));
          } else if (method === "task.followUp") {
            const taskId = String(params.taskId || "");
            const prompt = String(params.prompt || "").trim();
            if (!prompt) throw new Error("追加内容不能为空");
            const task = daemonDb.getTask(taskId);
            if (!task) throw new Error(`任务不存在: ${taskId}`);
            if (this.activeTasks.has(taskId) || task.status === "running" || task.status === "queued") {
              throw new Error("任务正在执行中，请等待本轮完成后再追加上下文");
            }
            if (task.isolation === "worktree" && task.worktreeState === "discarded") {
              throw new Error("该任务的隔离工作树已丢弃，无法续跑，请新建任务");
            }
            const executionRoot = task.worktreePath ?? task.workspacePath;
            if (task.isolation === "worktree" && (!task.worktreePath || !fs.existsSync(task.worktreePath))) {
              throw new Error("隔离工作树目录已不存在（可能被手动清理），请新建任务");
            }
            const expertId = params.expertId ? String(params.expertId) : undefined;
            const attachmentIds = Array.isArray(params.attachmentIds) ? params.attachmentIds.map(String) : [];
            if (attachmentIds.length > 0) requireAttachments(attachmentIds);
            const modelChoice = params.modelChoice !== undefined
              ? TaskModelChoiceSchema.parse(params.modelChoice)
              : params.preferredModelId ? undefined : daemonDb.getTaskRound(taskId, task.round)?.modelChoice;
            const modelSelection: TaskModelSelection | undefined = modelChoice
              ? await modelPool.selectTaskModel(modelChoice, attachmentIds.length > 0)
              : params.preferredModelId
                ? { preferredModelId: String(params.preferredModelId), strict: Boolean(params.strict) }
                : undefined;
            const memory = buildMemoryContext(path.resolve(task.workspacePath));
            const enrichedPrompt = this.buildFollowUpContext(task, prompt, task.round + 1);
            const effectivePrompt = memory ? `${memory}\n\n${enrichedPrompt}` : enrichedPrompt;
            const round = daemonDb.queueTaskFollowUp(taskId, task.round, {
              prompt: effectivePrompt, expertId, attachmentIds, modelChoice, modelSelection
            });
            this.broadcast({ type: "task.follow_up", taskId, prompt, round });
            const status = this.launchTask(taskId, effectivePrompt, executionRoot, expertId, modelSelection, round, attachmentIds);
            ws.send(JSON.stringify({ jsonrpc: "2.0", id, result: {
              taskId, round, status, modelChoice, modelName: modelSelection?.displayName, modelSource: modelSelection?.source
            } }));
          } else if (method === "worktree.diff") {
            const task = this.requireWorktreeTask(String(params.taskId || ""));
            const info = this.worktreeInfoOf(task);
            const res = worktreeDiff(info);
            ws.send(
              JSON.stringify({
                jsonrpc: "2.0",
                id,
                result: {
                  taskId: task.id,
                  branch: task.branchName,
                  baseRef: task.baseRef,
                  worktreePath: task.worktreePath,
                  state: task.worktreeState ?? "active",
                  changedFiles: res.changedFiles,
                  diffStat: res.diffStat,
                  diff: res.diff
                }
              })
            );
          } else if (method === "worktree.apply") {
            const task = this.requireWorktreeTask(String(params.taskId || ""));
            if (task.status === "running" || task.status === "queued" || this.activeTasks.has(task.id)) {
              throw new Error("任务仍在执行中，请等待完成后再应用变更");
            }
            if (task.worktreeState !== "active") {
              throw new Error(task.worktreeState === "applied" ? "变更已应用过，请勿重复操作" : "工作树已丢弃，无可应用变更");
            }
            const info = this.worktreeInfoOf(task);
            const res = applyWorktreeToWorkspace(info, `myagent(${task.id}): ${task.prompt.slice(0, 60)}`);
            if (res.applied) {
              daemonDb.setTaskWorktreeState(task.id, "applied");
              this.broadcast({ type: "worktree.applied", taskId: task.id, branch: task.branchName, changedFiles: res.changedFiles });
            }
            ws.send(JSON.stringify({ jsonrpc: "2.0", id, result: res }));
          } else if (method === "worktree.discard") {
            const task = this.requireWorktreeTask(String(params.taskId || ""));
            if (task.status === "running" || task.status === "queued" || this.activeTasks.has(task.id)) {
              throw new Error("任务仍在执行中，请等待完成或取消后再丢弃工作树");
            }
            if (task.worktreeState === "discarded") {
              ws.send(JSON.stringify({ jsonrpc: "2.0", id, result: { discarded: true, message: "工作树已丢弃" } }));
            } else {
              discardWorktree(this.worktreeInfoOf(task));
              daemonDb.setTaskWorktreeState(task.id, "discarded");
              this.broadcast({ type: "worktree.discarded", taskId: task.id, branch: task.branchName });
              ws.send(JSON.stringify({ jsonrpc: "2.0", id, result: { discarded: true } }));
            }
          } else if (method === "task.cancel") {
            const taskId = String(params.taskId || "");
            const entry = this.activeTasks.get(taskId);
            if (!entry) {
              // 共享队列中尚未派发的积压任务也可以直接取消
              const task = daemonDb.getTask(taskId);
              if (task && task.status === "queued") {
                daemonDb.updateTaskStatus(taskId, "cancelled");
                this.broadcast({ type: "task.finished", taskId, status: "cancelled" });
                ws.send(JSON.stringify({ jsonrpc: "2.0", id, result: { cancelled: true, taskId } }));
              } else {
                ws.send(JSON.stringify({ jsonrpc: "2.0", id, result: { cancelled: false, message: "任务不在运行或排队中（可能已结束）" } }));
              }
            } else {
              entry.controller.abort();
              // 该任务名下仍在挂起的审批全部自动拒绝，避免僵尸审批
              for (const [approvalId, pending] of this.pendingApprovals) {
                if (pending.taskId === taskId) this.resolveApproval(approvalId, false, "task-cancelled");
              }
              if (!entry.started) {
                // 排队中：立即终结，不占用执行槽位
                this.activeTasks.delete(taskId);
                this.finishTask(taskId, "cancelled");
              }
              ws.send(JSON.stringify({ jsonrpc: "2.0", id, result: { cancelled: true, taskId } }));
            }
          } else if (method === "task.enqueue") {
            // 入队不立即执行：auto 模式由派发泵在空闲槽位自动认领；manual 模式仅等 worker 显式认领
            const taskId = `task_${randomUUID().slice(0, 8)}`;
            const prompt = String(params.prompt || "").trim();
            if (!prompt) throw new Error("任务指令不能为空");
            const workspace = String(params.workspace || process.cwd());
            const priority = Math.max(0, Math.min(10, Number(params.priority ?? 0) || 0));
            const claimMode = params.claimMode === "manual" ? "manual" : "auto";
            const expertId = params.expertId ? String(params.expertId) : undefined;
            daemonDb.createTask({ id: taskId, prompt, workspacePath: workspace, status: "queued", priority, claimMode, expertId });
            this.broadcast({ type: "task.enqueued", taskId, prompt, priority, claimMode });
            this.pumpQueue();
            ws.send(JSON.stringify({ jsonrpc: "2.0", id, result: { taskId, status: "queued", priority, claimMode } }));
          } else if (method === "task.claim") {
            // 认领即获得任务所有权；槽位满时先排队等待（task.queued），断线/释放则归还队列
            const workerId = String(params.workerId || "client");
            const targetId = params.taskId ? String(params.taskId) : undefined;
            let claimed: TaskRow | undefined;
            if (targetId) {
              if (this.activeTasks.has(targetId)) {
                ws.send(JSON.stringify({ jsonrpc: "2.0", id, result: { claimed: false, message: "任务已在调度中" } }));
                return;
              }
              claimed = daemonDb.claimTaskById(targetId, workerId) ? daemonDb.getTask(targetId) : undefined;
            } else {
              claimed = daemonDb.claimNextTask(workerId, [...this.activeTasks.keys()], false);
            }
            if (!claimed) {
              ws.send(JSON.stringify({ jsonrpc: "2.0", id, result: { claimed: false, message: "队列中没有可认领的任务" } }));
            } else {
              let set = this.queueClaims.get(ws);
              if (!set) this.queueClaims.set(ws, (set = new Set()));
              set.add(claimed.id);
              this.broadcast({ type: "task.claimed", taskId: claimed.id, workerId });
              const status = this.launchQueuedTask(claimed);
              ws.send(JSON.stringify({ jsonrpc: "2.0", id, result: { claimed: true, taskId: claimed.id, status, prompt: claimed.prompt } }));
            }
          } else if (method === "task.release") {
            const taskId = String(params.taskId || "");
            const released = this.releaseUnstartedClaim(taskId, "worker 主动释放");
            if (released) {
              for (const set of this.queueClaims.values()) set.delete(taskId);
              this.pumpQueue();
              ws.send(JSON.stringify({ jsonrpc: "2.0", id, result: { released: true, taskId } }));
            } else {
              const task = daemonDb.getTask(taskId);
              const message = !task
                ? "任务不存在"
                : task.status !== "queued"
                  ? "任务已开跑或已结束，无法释放回队列（运行中请用 task.cancel）"
                  : "任务未被认领，无需释放";
              ws.send(JSON.stringify({ jsonrpc: "2.0", id, result: { released: false, message } }));
            }
          }
        } catch (err) {
          // 鉴权业务错误 / 参数校验错误映射为明确的 JSON-RPC 错误码，便于客户端精准提示
          if (err instanceof AuthRpcError) {
            ws.send(JSON.stringify({ jsonrpc: "2.0", id: requestId ?? null, error: { code: err.code, message: err.message } }));
          } else if (err instanceof Error && err.name === "ZodError") {
            ws.send(JSON.stringify({ jsonrpc: "2.0", id: requestId ?? null, error: { code: -32602, message: `参数不合法: ${err.message}` } }));
          } else {
            ws.send(JSON.stringify({ jsonrpc: "2.0", id: requestId ?? null, error: { code: -32603, message: String(err) } }));
          }
        }
      });
    });

    void this.ready.then((ok) => {
      if (ok) {
        const listenDesc = this.transport === "stdio" ? "stdio（桌面端托管，零端口）" : `ws://${daemonConfig.host}:${daemonConfig.port}`;
        console.log(`🚀 [Agent Daemon] 启动成功 | 模式: ${daemonConfig.mode} | 沙箱: ${daemonConfig.sandboxMode} | 传输: ${listenDesc}`);
        // 启动稍后恢复消化持久化积压队列（等 index.ts 的重启清理先完成）
        setTimeout(() => void modelPool.syncOfficialModels().then(() => this.pumpQueue()), 500);
      }
    });
  }

  /**
   * 共享队列派发泵：只要有空闲执行槽位，就按优先级原子认领 auto 模式积压任务并启动。
   * 触发点：入队 / 任务终态释放槽位 / 认领释放 / daemon 启动恢复。
   */
  private pumpQueue() {
    if (!daemonConfig.queueAutoDispatch) return;
    while (this.taskSemaphore.available > 0) {
      const claimed = daemonDb.claimNextTask("auto", [...this.activeTasks.keys()], true);
      if (!claimed) break;
      this.broadcast({ type: "task.claimed", taskId: claimed.id, workerId: "auto" });
      this.launchQueuedTask(claimed);
    }
  }

  private launchQueuedTask(task: TaskRow) {
    const execution = daemonDb.getTaskRound(task.id, task.round);
    return this.launchTask(
      task.id, execution?.prompt ?? task.prompt, task.worktreePath ?? task.workspacePath,
      execution ? execution.expertId : task.expertId ?? undefined, execution?.modelSelection, task.round,
      execution?.attachmentIds ?? (task.attachmentIdsJson ? JSON.parse(task.attachmentIdsJson) as string[] : [])
    );
  }

  /**
   * 释放尚未开跑的认领回共享队列（worker 主动释放 / 认领客户端断线）。
   * 已开跑的任务由 daemon 持有执行权，返回 false。
   */
  private releaseUnstartedClaim(taskId: string, reason: string): boolean {
    const entry = this.activeTasks.get(taskId);
    if (entry?.started) return false;
    if (!daemonDb.releaseClaim(taskId)) return false;
    if (entry) {
      // 移出内存调度：等待中的 semaphore.acquire 触发时发现 entry 缺失会归还槽位。
      // 该路径不经过 finishTask，需在此归还防休眠引用
      this.activeTasks.delete(taskId);
      this.keepAwake.release();
    }
    this.broadcast({ type: "task.released", taskId, reason });
    return true;
  }

  /** 专家节点派生子任务：入共享队列，优先级默认父任务 +1（子任务先于普通积压获得槽位） */
  private spawnSubTask(params: { parentTaskId: string; workspaceRoot: string; prompt: string; expertId?: string; priority?: number }) {
    const childId = `task_${randomUUID().slice(0, 8)}`;
    const parent = daemonDb.getTask(params.parentTaskId);
    const execution = parent ? daemonDb.getTaskRound(parent.id, parent.round) : undefined;
    const priority = Math.max(0, Math.min(10, params.priority ?? Math.min(10, (parent?.priority ?? 0) + 1)));
    daemonDb.createTask({
      id: childId,
      prompt: params.prompt,
      workspacePath: params.workspaceRoot,
      status: "queued",
      priority,
      parentTaskId: params.parentTaskId,
      claimMode: "auto",
      expertId: params.expertId,
      execution: execution?.modelChoice ? {
        prompt: params.prompt, expertId: params.expertId, attachmentIds: [],
        modelChoice: execution.modelChoice, modelSelection: execution.modelSelection
      } : undefined
    });
    this.broadcast({ type: "task.enqueued", taskId: childId, prompt: params.prompt, priority, claimMode: "auto", parentTaskId: params.parentTaskId });
    this.pumpQueue();
    return { taskId: childId, status: "queued", priority };
  }

  /** task.query：查指定任务的状态与节点产出节选；缺省列出当前任务派生的子任务 */
  private queryTaskStatus(currentTaskId: string, targetTaskId?: string): Record<string, unknown> {
    if (!targetTaskId) {
      const children = daemonDb.listChildTasks(currentTaskId).map((t) => ({
        taskId: t.id,
        status: t.status,
        priority: t.priority,
        expertId: t.expertId,
        prompt: t.prompt.slice(0, 100)
      }));
      return { children, hint: children.length === 0 ? "当前任务没有派生过子任务" : "用 taskId 参数查询具体任务的产出" };
    }
    const task = daemonDb.getTask(targetTaskId);
    if (!task) return { error: `任务不存在: ${targetTaskId}` };
    // 已完成节点的产出节选（每节点末 600 字符，总量 4000 封顶）
    const rows = daemonDb.getTaskEvents({ taskId: targetTaskId, limit: 2000 });
    const outputs = new Map<string, { title: string; text: string }>();
    for (const row of rows) {
      const e = row.event;
      if (e.type !== "dag.node_update" || e.status !== "completed") continue;
      const nodeId = String(e.nodeId ?? "");
      const prev = outputs.get(nodeId) ?? { title: String(e.title ?? nodeId), text: "" };
      prev.text += typeof e.outputChunk === "string" ? e.outputChunk : "";
      outputs.set(nodeId, prev);
    }
    const nodeOutputs = [...outputs.values()]
      .map((o) => `- ${o.title}: ${o.text.slice(-600)}`)
      .join("\n")
      .slice(-4000);
    return {
      taskId: task.id,
      status: task.status,
      priority: task.priority,
      claimedBy: task.claimedBy,
      parentTaskId: task.parentTaskId,
      round: task.round,
      nodeOutputs: nodeOutputs || "(暂无已完成节点产出)"
    };
  }

  /**
   * 统一的任务启动通道（首轮 task.start 与续跑 task.followUp 共用）：
   * 并发槽位排队 + 取消控制器 + 防休眠 + 与 WS 连接脱钩的后台执行。
   */
  private launchTask(
    taskId: string,
    prompt: string,
    executionRoot: string,
    expertId?: string,
    modelSelection?: TaskModelSelection,
    round = 1,
    attachmentIds: string[] = []
  ): "queued" | "accepted" {
    const controller = new AbortController();
    this.activeTasks.set(taskId, { controller, started: false });
    const willQueue = this.taskSemaphore.available === 0;
    daemonDb.updateTaskStatus(taskId, willQueue ? "queued" : "running");
    if (willQueue) {
      this.broadcast({ type: "task.queued", taskId, position: this.taskSemaphore.queueLength + 1 });
    }

    // 排队/运行期间都防止系统空闲休眠；finishTask 统一释放
    this.keepAwake.acquire();
    // 任务执行与 WS 连接完全脱钩：客户端断开不影响 DAG 推进
    void this.taskSemaphore.acquire().then(async () => {
      const entry = this.activeTasks.get(taskId);
      if (!entry) {
        // 排队期间已被取消/释放并移出任务表：归还槽位并继续派发积压
        this.taskSemaphore.release();
        this.pumpQueue();
        return;
      }
      entry.started = true;
      daemonDb.updateTaskStatus(taskId, "running");
      this.broadcast({ type: "task.started", taskId });

      // 图片附件：先经视觉模型分析，把结构化描述并入主控上下文后再编排。
      // 分析步骤与编排同处一条 Promise 链，失败也走统一的 catch/finally（终态 + 释放槽位）
      const run = async () => {
        if (modelSelection?.source === "official") await modelPool.syncOfficialModels();
        if (modelSelection?.displayName) {
          this.broadcast({
            type: "task.model_selected", taskId, round,
            modelName: modelSelection.displayName, modelSource: modelSelection.source,
            modelId: modelSelection.actualModelName
          });
        }
        let finalPrompt = prompt;
        if (attachmentIds.length > 0) {
          const rows = requireAttachments(attachmentIds);
          const summary = await analyzeImages(rows, prompt, controller.signal, modelSelection);
          finalPrompt = `【附件图片分析（视觉模型产出，共 ${rows.length} 张）】\n${summary}\n\n${prompt}`;
          this.broadcast({ type: "task.vision_analyzed", taskId, summary: summary.slice(0, 2000), attachmentIds });
        }
        return this.orchestrator.executeTask(taskId, finalPrompt, executionRoot, expertId, modelSelection, controller.signal, round);
      };

      return run()
        .then(() => this.finishTask(taskId, controller.signal.aborted ? "cancelled" : "completed"))
        .catch((err) => {
          if (controller.signal.aborted) {
            this.finishTask(taskId, "cancelled");
          } else {
            console.error(`[Daemon] 任务 ${taskId} 异常: ${String(err)}`);
            this.finishTask(taskId, "failed");
          }
        })
        .finally(() => {
          this.activeTasks.delete(taskId);
          this.taskSemaphore.release();
          // 槽位空出后立即尝试派发共享队列中的积压任务
          this.pumpQueue();
        });
    });
    return willQueue ? "queued" : "accepted";
  }

  private botView(row: BotRow): BotInfo {
    return {
      id: row.id,
      name: row.name,
      avatar: row.avatar,
      expertId: row.expert_id,
      persona: row.persona,
      preferredModelId: row.preferred_model_id,
      createdAt: row.created_at,
      updatedAt: row.updated_at
    };
  }

  private groupView(row: GroupRow): GroupInfo {
    return {
      id: row.id,
      name: row.name,
      projectPath: row.project_path,
      isolation: row.isolation,
      memberIds: daemonDb.listGroupMembers(row.id),
      createdAt: row.created_at,
      updatedAt: row.updated_at
    };
  }

  /** 群聊上下文：最近的用户/机器人发言节选，让每个 Bot 接力时知道群里已讨论到什么 */
  private buildGroupContext(groupId: string): string {
    const rows = daemonDb.getGroupMessages(groupId, 60).filter((m) => m.kind === "text");
    const recent = rows.slice(-12);
    if (recent.length === 0) return "";
    const names = new Map(daemonDb.listBots().map((b) => [b.id, b.name]));
    const lines = recent.map((m) => `- ${m.sender === "user" ? "用户" : names.get(m.botId ?? "") ?? "系统"}: ${m.content.slice(0, 200)}`);
    const text = `【群聊上下文（最近发言）】\n${lines.join("\n")}\n\n`;
    return text.length > 2500 ? `${text.slice(0, 2500)}\n…(群上下文已截断)\n\n` : text;
  }

  /** 续跑上下文：聚合历史轮次的需求、追加指令与各节点产出节选，拼入新一轮主控提示词 */
  private buildFollowUpContext(task: TaskRow, newPrompt: string, round: number): string {
    const rows = daemonDb.getTaskEvents({ taskId: task.id, limit: 2000 });
    const nodes = new Map<string, { title: string; status: string; output: string }>();
    const followUps: string[] = [];
    let goal = "";
    for (const row of rows) {
      const e = row.event;
      if (e.type === "dag.plan_created") {
        goal = String((e.plan as { goalSummary?: string })?.goalSummary ?? goal);
      } else if (e.type === "dag.node_update") {
        const nodeId = String(e.nodeId ?? "");
        if (/planner|summary|orchestrator/.test(nodeId)) continue;
        const prev = nodes.get(nodeId) ?? { title: nodeId, status: "pending", output: "" };
        nodes.set(nodeId, {
          title: typeof e.title === "string" && e.title ? e.title : prev.title,
          status: String(e.status ?? prev.status),
          output: prev.output + (typeof e.outputChunk === "string" ? e.outputChunk : "")
        });
      } else if (e.type === "task.follow_up") {
        followUps.push(String(e.prompt ?? ""));
      }
    }
    // 本轮 follow_up 事件已先落库，去掉最后一条（即本轮指令自身）
    followUps.pop();
    const steps = [...nodes.values()]
      .filter((n) => n.output.trim())
      .map((n) => `- [${n.status}] ${n.title}: ${n.output.slice(-800)}`)
      .join("\n")
      .slice(-6000);

    return [
      `【初始需求】${task.prompt}`,
      followUps.length > 0 ? `【历史追加指令】\n${followUps.map((p, i) => `${i + 1}. ${p}`).join("\n")}` : "",
      goal ? `【上一轮拆解摘要】${goal}` : "",
      steps ? `【已执行步骤与产出（节选）】\n${steps}` : "",
      `【本轮新指令（第 ${round} 轮续跑）】${newPrompt}`,
      "请在已有工作成果的基础上继续完成本轮新指令，不要重复已完成的步骤；工作目录中已包含此前轮次的全部代码变更。"
    ]
      .filter(Boolean)
      .join("\n\n");
  }

  private requireWorktreeTask(taskId: string): TaskRow {
    const task = daemonDb.getTask(taskId);
    if (!task) throw new Error(`任务不存在: ${taskId}`);
    if (task.isolation !== "worktree" || !task.worktreePath || !task.branchName || !task.baseRef) {
      throw new Error("该任务未使用工作树隔离");
    }
    return task;
  }

  private worktreeInfoOf(task: TaskRow): WorktreeInfo {
    return {
      worktreePath: task.worktreePath!,
      branch: task.branchName!,
      baseRef: task.baseRef!,
      repoRoot: repoRootOf(task.workspacePath)
    };
  }

  private finishTask(taskId: string, status: "completed" | "failed" | "cancelled") {
    // worktree 隔离任务：终态时把工作树变更自动提交到任务分支，供变更面板审查与应用
    try {
      const task = daemonDb.getTask(taskId);
      if (task?.isolation === "worktree" && task.worktreeState === "active" && task.worktreePath && fs.existsSync(task.worktreePath)) {
        const info = this.worktreeInfoOf(task);
        const res = commitWorktreeChanges(info, `myagent(${taskId}): ${task.prompt.slice(0, 60)}`);
        this.broadcast({
          type: "worktree.committed",
          taskId,
          branch: task.branchName,
          changedFiles: res.changedFiles,
          diffStat: res.diffStat,
          hasChanges: res.hasChanges
        });
      }
    } catch (err) {
      console.error(`[Daemon] 任务 ${taskId} 工作树自动提交失败（不影响任务终态）: ${String(err)}`);
    }
    daemonDb.updateTaskStatus(taskId, status);
    this.keepAwake.release();
    this.broadcast({ type: "task.finished", taskId, status });
    if (!this.hasOnlineClients()) {
      const label = status === "completed" ? "已完成" : status === "cancelled" ? "已取消" : "执行失败";
      notifyDesktop("MyAgent 任务结束", `任务 ${taskId} ${label}，打开面板查看详情`);
    }
  }

  /** 是否有已鉴权的在线客户端（决定是否需要发系统通知兜底提醒） */
  private hasOnlineClients(): boolean {
    for (const client of this.clients) {
      if (client.readyState === WebSocket.OPEN && this.isAuthed(client)) return true;
    }
    return false;
  }
}
