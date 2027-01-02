import WebSocket from "ws";
import {
  AUTH_RPC_ERRORS, commandParams, RpcError,
  drainTaskEvents,
  type AuthSession,
  type AuthStatusResult,
  type AuthVerifyResult
} from "@myagent/protocol-sdk";
import type { DaemonEvent, ExpertConfig, ModelPoolSnapshot } from "@myagent/protocol-sdk";
import { clearCliSession, CLI_DEVICE_NAME, loadCliSession, saveCliSession } from "./auth-storage.js";

export type CliDaemonEvent =
  | DaemonEvent
  | { type: "approval.resolved"; approvalId: string; approved: boolean };

interface PersistedTaskEvent {
  seq: number;
  taskId: string;
  event: Record<string, unknown>;
}

interface PendingApprovalRow {
  approvalId: string;
  taskId: string;
  actionType: string;
  summary: string;
  payload: { command?: string; filePath?: string; unifiedDiff?: string };
  createdAt: number;
}

export class CliRpcClient {
  private ws: WebSocket | null = null;
  private reqId = 1;
  private pending = new Map<number, { resolve: (val: unknown) => void; reject: (err: unknown) => void }>();
  private eventHandlers = new Set<(ev: CliDaemonEvent) => void>();
  private connHandlers = new Set<(connected: boolean) => void>();
  private authHandlers = new Set<(authRequired: boolean) => void>();
  private authRequired = false;
  private authenticating = false;
  private reconnectTimer: NodeJS.Timeout | null = null;
  /** 已消费的最大事件序号：断线重连后据此向 daemon 补拉错过的事件 */
  private lastSeq = 0;
  private replayBuffer?: CliDaemonEvent[];
  private resyncing = false;

  constructor(private url: string) {}

  public close() {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.ws) {
      this.ws.removeAllListeners();
      this.disconnect();
      try { this.ws.close(); } catch { /* ignore */ }
      this.ws = null;
    }
  }

  /** One-shot connection for non-interactive CLI subcommands (e.g. `myagent mcp ...`). */
  public connectOnce(timeoutMs = 8_000): Promise<void> {
    return new Promise((resolve, reject) => {
      if (this.ws) this.close();
      const socket = new WebSocket(this.url);
      this.ws = socket;
      let settled = false;
      const done = (err?: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (err) {
          this.close();
          reject(err);
        } else {
          resolve();
        }
      };
      const timer = setTimeout(() => done(new Error(`连接本地 Daemon 超时 (${this.url})，请先启动 Ocira 引擎`)), timeoutMs);

      socket.on("message", (raw) => {
        try {
          const data = JSON.parse(raw.toString());
          if (data.id && this.pending.has(data.id)) {
            const { resolve: res, reject: rej } = this.pending.get(data.id)!;
            this.pending.delete(data.id);
            if (data.error) rej(data.error);
            else res(data.result);
          }
        } catch {
          // ignore non-JSON frames
        }
      });

      socket.on("error", (err) => {
        done(new Error(`无法连接本地 Daemon (${this.url}): ${err.message || "连接失败"}`));
      });

      socket.on("close", () => {
        this.disconnect();
        done(new Error(`Daemon 连接已关闭 (${this.url})`));
      });

      socket.on("open", async () => {
        try {
          const status = await this.call<AuthStatusResult>("auth.status");
          if (!status.initialized || status.authenticated) {
            done();
            return;
          }
          const saved = loadCliSession();
          if (saved) {
            const verified = await this.call<AuthVerifyResult>("auth.verify", { token: saved.token });
            if (verified.valid) {
              done();
              return;
            }
            clearCliSession();
          }
          done(new Error("Daemon 已启用密码保护且本地 CLI 会话未登录，请先运行 `myagent` 登录后再执行 MCP 命令"));
        } catch (err) {
          done(err instanceof Error ? err : new Error(String(err)));
        }
      });
    });
  }

  public connect() {
    if (this.ws) {
      this.ws.removeAllListeners();
      this.disconnect();
      this.ws.close();
    }

    if (this.lastSeq > 0) this.replayBuffer = [];
    this.ws = new WebSocket(this.url);

    this.ws.on("open", () => {
      this.connHandlers.forEach((fn) => fn(true));
      void this.authenticate();
    });

    this.ws.on("close", () => {
      this.disconnect();
      this.connHandlers.forEach((fn) => fn(false));
      this.scheduleReconnect();
    });

    this.ws.on("error", () => {
      this.connHandlers.forEach((fn) => fn(false));
    });

    this.ws.on("message", (raw) => {
      try {
        const data = JSON.parse(raw.toString());
        if (data.id && this.pending.has(data.id)) {
          const { resolve, reject } = this.pending.get(data.id)!;
          this.pending.delete(data.id);
          if (data.error) {
            // 会话过期 / 被撤销：任意业务调用返回未鉴权时，立即切回登录态
            if (data.error.code === AUTH_RPC_ERRORS.UNAUTHORIZED) {
              this.setAuthRequired(true);
            }
            reject(data.error);
          } else resolve(data.result);
        } else if (data.method === "daemon.event" && data.params) {
          this.consumeEvent(data.params as CliDaemonEvent);
        }
      } catch {
        // 忽略非标准帧
      }
    });
  }

  private disconnect() {
    this.resyncing = false;
    this.replayBuffer = undefined;
    this.authenticating = false;
    for (const { reject } of this.pending.values()) reject(new Error("Daemon 连接已断开"));
    this.pending.clear();
  }

  private consumeEvent(ev: CliDaemonEvent) {
    if (this.replayBuffer) {
      this.replayBuffer.push(ev);
      return;
    }
    this.dispatchEvent(ev);
  }

  /** 回放先于实时事件，避免新的 seq 使较早的一整页被跳过。 */
  private dispatchEvent(ev: CliDaemonEvent) {
    const seq = (ev as { seq?: number }).seq;
    if (typeof seq === "number") {
      if (seq <= this.lastSeq) return;
      this.lastSeq = seq;
    }
    this.eventHandlers.forEach((fn) => fn(ev));
  }

  /** 连接/重连后补拉：错过的事件按序回放 + 仍在挂起的审批重新弹出 */
  private async resync() {
    if (this.resyncing) return;
    this.resyncing = true;
    const socket = this.ws;
    const current = () => socket === this.ws && this.resyncing;
    const buffer = this.replayBuffer ??= [];
    try {
      if (this.lastSeq > 0) {
        const cursor = await drainTaskEvents<PersistedTaskEvent>({
          after: this.lastSeq, limit: 2000, shouldContinue: current,
          fetch: (sinceSeq, limit) => this.call("task.events", { sinceSeq, limit }),
          onEvent: row => this.dispatchEvent({ ...row.event, seq: row.seq } as CliDaemonEvent)
        });
        if (!current()) return;
        this.lastSeq = cursor;
      }
      this.replayBuffer = undefined;
      for (const event of buffer) this.dispatchEvent(event);
      const pending = await this.call<PendingApprovalRow[]>("approval.list");
      if (!current()) return;
      for (const row of pending) {
        this.eventHandlers.forEach((fn) =>
          fn({
            type: "approval.required",
            approvalId: row.approvalId,
            taskId: row.taskId,
            riskLevel: ["pty.execCommand", "terminal.complete"].includes(row.actionType) ? "high" : "medium",
            actionType: row.actionType as "pty.execCommand" | "fs.writeFile" | "terminal.complete",
            summary: row.summary,
            payload: row.payload
          })
        );
      }
    } catch (error) {
      if (!current()) return;
      if (this.replayBuffer === buffer) {
        // 中途断线时保留最后一次实际消费的位置，重连后重新拉取剩余分页。
        this.replayBuffer = undefined;
        if ((error as {code?: number})?.code === -32601) {
          for (const event of buffer) this.dispatchEvent(event);
        } else {
          socket?.close();
        }
      }
    } finally {
      if (current()) this.resyncing = false;
    }
  }

  // ---------- 连接级鉴权（auth.* 契约见 protocol-sdk/auth.ts） ----------

  public getAuthRequired(): boolean {
    return this.authRequired;
  }

  public onAuthChange(fn: (authRequired: boolean) => void) {
    this.authHandlers.add(fn);
    return () => this.authHandlers.delete(fn);
  }

  private setAuthRequired(required: boolean) {
    this.authRequired = required;
    this.authHandlers.forEach((fn) => fn(required));
  }

  /** 连接建立后引导鉴权：开放接入直接放行；已设密码则先用本地 Token 续验，失败进入登录态 */
  private async authenticate() {
    if (this.authenticating) return;
    this.authenticating = true;
    try {
      const status = await this.call<AuthStatusResult>("auth.status");
      if (!status.initialized || status.authenticated) {
        this.setAuthRequired(false);
        void this.resync();
        return;
      }
      const saved = loadCliSession();
      if (saved) {
        const verified = await this.call<AuthVerifyResult>("auth.verify", { token: saved.token });
        if (verified.valid) {
          this.setAuthRequired(false);
          void this.resync();
          return;
        }
        clearCliSession();
      }
      this.setAuthRequired(true);
    } catch {
      // daemon 尚未就绪或瞬时断连：保持现状，重连后会重新引导
    } finally {
      this.authenticating = false;
    }
  }

  /** 密码登录：成功后持久化 Token（~/.myagent/cli-session.json）并补拉事件与挂起审批 */
  public async login(password: string): Promise<void> {
    const session = await this.call<AuthSession>("auth.login", { password, deviceName: CLI_DEVICE_NAME });
    saveCliSession(session);
    this.setAuthRequired(false);
    void this.resync();
  }

  private scheduleReconnect() {
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = setTimeout(() => this.connect(), 2500);
  }

  public onConnectionChange(fn: (connected: boolean) => void) {
    this.connHandlers.add(fn);
    return () => this.connHandlers.delete(fn);
  }

  public onEvent(fn: (ev: CliDaemonEvent) => void) {
    this.eventHandlers.add(fn);
    return () => this.eventHandlers.delete(fn);
  }

  public call<T = unknown>(method: string, params?: Record<string, unknown>): Promise<T> {
    const input = commandParams(method, params, () => crypto.randomUUID());
    const requestId = typeof input.requestId === "string" ? input.requestId : undefined;
    return new Promise((resolve, reject) => {
      if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
        reject(RpcError.transport("Daemon 未连接", requestId, false));
        return;
      }
      const id = this.reqId++;
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(RpcError.transport(method + " 超时", requestId));
      }, method === "bot.mcp.inspect" || method === "user.mcp.inspect" ? 245_000 : 120_000);
      this.pending.set(id, {
        resolve: value => { clearTimeout(timer); resolve(value as T); },
        reject: error => { clearTimeout(timer); reject(RpcError.from(error, requestId)); }
      });
      try {
        this.ws.send(JSON.stringify({ jsonrpc: "2.0", id, method, params: input }));
      } catch (error) {
        this.pending.delete(id);
        clearTimeout(timer);
        reject(RpcError.transport(String(error), requestId, false));
      }
    });
  }

  public listExperts() {
    return this.call<ExpertConfig[]>("experts.list");
  }

  public getModelPoolSnapshot() {
    return this.call<ModelPoolSnapshot>("models.snapshot");
  }

  public startTask(params: {
    prompt: string;
    workspace: string;
    isolation?: "local" | "worktree";
    expertId?: string;
    preferredModelId?: string;
    strict?: boolean;
  }) {
    return this.call<{ taskId: string; status: string; isolation?: "local" | "worktree"; branch?: string }>("task.start", params);
  }

  public cancelTask(taskId: string) {
    return this.call<{ cancelled: boolean; message?: string }>("task.cancel", { taskId });
  }

  public listTasks(limit = 50) {
    return this.call<
      { id: string; prompt: string; status: string; priority: number; claimedBy: string | null; claimMode: string; parentTaskId: string | null }[]
    >("task.list", { limit });
  }

  public enqueueTask(params: { prompt: string; workspace: string; isolation?: "local" | "worktree"; priority?: number; claimMode?: "auto" | "manual" }) {
    return this.call<{ taskId: string; status: string; priority: number; claimMode: string; isolation?: "local" | "worktree" }>("task.enqueue", params);
  }

  public claimTask(params: { workerId?: string; taskId?: string; leaseTtlMs?: number } = {}) {
    return this.call<{
      claimed: boolean;
      taskId?: string;
      status?: string;
      prompt?: string;
      leaseToken?: string;
      leaseEpoch?: number;
      leaseExpiresAt?: number;
      message?: string;
    }>("task.claim", params);
  }

  public renewTaskLease(params: { taskId: string; leaseToken: string; leaseTtlMs?: number }) {
    return this.call<{ renewed: boolean; leaseExpiresAt?: number; leaseEpoch?: number }>("task.renewLease", params);
  }

  public releaseTask(taskId: string) {
    return this.call<{ released: boolean; taskId?: string; message?: string }>("task.release", { taskId });
  }

  public enqueueDistributedTask(params: {
    prompt: string;
    workspaceHint?: string;
    requiredCapabilities?: string[];
    targetHostId?: string;
    priority?: number;
    claimMode?: "auto" | "manual";
    expertId?: string;
  }) {
    return this.call<{ task: Record<string, unknown>; deduplicated: boolean }>("queue.distributed.enqueue", params);
  }

  public listDistributedTasks(params: { status?: string; limit?: number } = {}) {
    return this.call<{ tasks: Array<Record<string, unknown>> }>("queue.distributed.list", params);
  }

  public cancelDistributedTask(taskId: string) {
    return this.call<{ cancelled: boolean }>("queue.distributed.cancel", { taskId });
  }

  public distributedQueueStatus() {
    return this.call<{ enabled: boolean; running: boolean; activeLeases: unknown[]; lastHeartbeatAt: number | null; lastError: string | null }>(
      "queue.distributed.status"
    );
  }

  public drainOfflineCommands() {
    return this.call<{ processed: number; completed: number; rejected: number; failed: number }>("remote.offlineQueue.drain");
  }

  public resolveApproval(approvalId: string, approved: boolean) {
    return this.call<{ resolved: boolean }>("approval.resolve", { approvalId, approved });
  }
}
