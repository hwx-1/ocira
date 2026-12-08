import {
  AUTH_RPC_ERRORS,
  type AuthSession,
  type AuthStatusResult,
  type AuthVerifyResult
} from "@myagent/protocol-sdk";
import type {
  BackgroundJobInfo,
  ChatMessage,
  CreateEndpointInput,
  CreateLogicalModelInput,
  DaemonEvent,
  EndpointExtraConfig,
  ExpertConfig,
  ImportLocalAgentInput,
  JobOutputResult,
  LocalScanResult,
  ModelPoolSnapshot,
  ProviderType,
  TaskSummary
} from "@myagent/protocol-sdk";
import { clearWebSession, loadWebSession, saveWebSession, WEB_DEVICE_NAME } from "./auth-storage";

type EventListener = (event: DaemonEvent | { type: "approval.resolved"; approvalId: string; approved: boolean }) => void;
type ConnectionListener = (connected: boolean) => void;
type ClientEvent = Parameters<EventListener>[0];

/**
 * 工作台统一客户端接口：本地直连（DaemonRpcClient）与云端中继（CloudRelayClient）
 * 都满足此公开面，page 按连接模式实例化，业务组件无感知。
 */
export type AgentRpcClient = { [K in keyof DaemonRpcClient]: DaemonRpcClient[K] };

/** 连接级鉴权状态：required = 需要登录；initialized = Daemon 已设置访问密码 */
export interface DaemonAuthState {
  required: boolean;
  initialized: boolean;
}
type AuthListener = (state: DaemonAuthState) => void;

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

export class DaemonRpcClient {
  private ws: WebSocket | null = null;
  private url: string;
  private reqId = 1;
  private pending = new Map<number, { resolve: (val: unknown) => void; reject: (err: unknown) => void }>();
  private eventListeners = new Set<EventListener>();
  private connListeners = new Set<ConnectionListener>();
  private authListeners = new Set<AuthListener>();
  private authState: DaemonAuthState = { required: false, initialized: false };
  private authenticating = false;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private disposed = false;
  private reconnectDelay = 3000;
  /** 已消费的最大事件序号：断线重连后据此向 daemon 补拉错过的事件 */
  private lastSeq = 0;
  private resyncing = false;

  constructor(url: string) {
    this.url = url;
  }

  public connect(newUrl?: string) {
    if (newUrl) this.url = newUrl;
    this.disposed = false;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.closeSocket();

    try {
      this.ws = new WebSocket(this.url);

      this.ws.onopen = () => {
        this.reconnectDelay = 3000;
        this.notifyConn(true);
        void this.authenticate();
      };

      this.ws.onclose = () => {
        this.notifyConn(false);
        this.rejectAllPending(new Error("与桌面端 Daemon 的连接已断开"));
        this.scheduleReconnect();
      };

      this.ws.onerror = () => {
        this.notifyConn(false);
      };

      this.ws.onmessage = (msg) => {
        try {
          const data = JSON.parse(String(msg.data));
          if (data.id && this.pending.has(data.id)) {
            const { resolve, reject } = this.pending.get(data.id)!;
            this.pending.delete(data.id);
            if (data.error) {
              // 会话过期 / 被撤销：任意业务调用返回未鉴权时，立即切回登录态
              if (data.error.code === AUTH_RPC_ERRORS.UNAUTHORIZED) {
                this.setAuthState({ required: true, initialized: true });
              }
              reject(data.error);
            } else resolve(data.result);
          } else if (data.method === "daemon.event" && data.params) {
            this.consumeEvent(data.params as ClientEvent);
          }
        } catch (e) {
          console.error("[DaemonClient] 解析消息失败:", e);
        }
      };
    } catch {
      this.scheduleReconnect();
    }
  }

  /** 按 seq 去重后分发事件（回放与实时广播可能重叠） */
  private consumeEvent(ev: ClientEvent) {
    const seq = (ev as { seq?: number }).seq;
    if (typeof seq === "number") {
      if (seq <= this.lastSeq) return;
      this.lastSeq = seq;
    }
    this.eventListeners.forEach((fn) => fn(ev));
  }

  /** 连接/重连后补拉：错过的事件按序回放 + 仍在挂起的审批重新弹出 */
  private async resync() {
    if (this.resyncing) return;
    this.resyncing = true;
    try {
      if (this.lastSeq > 0) {
        const { events } = await this.call<{ events: PersistedTaskEvent[] }>("task.events", {
          sinceSeq: this.lastSeq,
          limit: 2000
        });
        for (const row of events) {
          this.consumeEvent({ ...row.event, seq: row.seq } as ClientEvent);
        }
      }
      const pending = await this.call<PendingApprovalRow[]>("approval.list");
      for (const row of pending) {
        this.eventListeners.forEach((fn) =>
          fn({
            type: "approval.required",
            approvalId: row.approvalId,
            taskId: row.taskId,
            riskLevel: row.actionType === "pty.execCommand" ? "high" : "medium",
            actionType: row.actionType as "pty.execCommand" | "fs.writeFile",
            summary: row.summary,
            payload: row.payload
          })
        );
      }
    } catch {
      // daemon 尚未就绪或旧版本不支持回放接口：静默降级为纯实时模式
    } finally {
      this.resyncing = false;
    }
  }

  // ---------- 连接级鉴权（auth.* 契约见 protocol-sdk/auth.ts） ----------

  public getAuthState(): DaemonAuthState {
    return this.authState;
  }

  public onAuthChange(fn: AuthListener) {
    this.authListeners.add(fn);
    return () => this.authListeners.delete(fn);
  }

  private setAuthState(state: DaemonAuthState) {
    this.authState = state;
    this.authListeners.forEach((fn) => fn(state));
  }

  /** 连接建立后引导鉴权：开放接入直接放行；已设密码则先用本地 Token 续验，失败进入登录态 */
  private async authenticate() {
    if (this.authenticating) return;
    this.authenticating = true;
    try {
      const status = await this.call<AuthStatusResult>("auth.status");
      if (!status.initialized || status.authenticated) {
        this.setAuthState({ required: false, initialized: status.initialized });
        void this.resync();
        return;
      }
      const saved = loadWebSession();
      if (saved) {
        const verified = await this.call<AuthVerifyResult>("auth.verify", { token: saved.token });
        if (verified.valid) {
          this.setAuthState({ required: false, initialized: true });
          void this.resync();
          return;
        }
        clearWebSession();
      }
      this.setAuthState({ required: true, initialized: true });
    } catch {
      // daemon 尚未就绪或瞬时断连：保持现状，重连后会重新引导
    } finally {
      this.authenticating = false;
    }
  }

  /** 密码登录：成功后持久化 Token 并补拉错过的任务事件与挂起审批 */
  public async login(password: string): Promise<void> {
    const session = await this.call<AuthSession>("auth.login", { password, deviceName: WEB_DEVICE_NAME });
    saveWebSession(session);
    this.setAuthState({ required: false, initialized: true });
    void this.resync();
  }

  /** 退出登录：撤销服务端会话并清除本地 Token */
  public async logout(): Promise<void> {
    const saved = loadWebSession();
    if (saved) {
      await this.call("auth.logout", { token: saved.token }).catch(() => undefined);
    }
    clearWebSession();
    this.setAuthState({ required: true, initialized: true });
  }

  private closeSocket() {
    if (this.ws) {
      // 摘除回调，避免旧 socket 的 close 事件触发重复重连
      this.ws.onopen = null;
      this.ws.onclose = null;
      this.ws.onerror = null;
      this.ws.onmessage = null;
      try {
        this.ws.close();
      } catch {
        /* 忽略未建立连接时的 close 异常 */
      }
      this.ws = null;
    }
  }

  private rejectAllPending(err: Error) {
    this.pending.forEach(({ reject }) => reject(err));
    this.pending.clear();
  }

  /** 组件卸载时调用：停止重连、断开连接并释放所有监听器 */
  public dispose() {
    this.disposed = true;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.closeSocket();
    this.rejectAllPending(new Error("客户端已销毁"));
    this.eventListeners.clear();
    this.connListeners.clear();
    this.authListeners.clear();
  }

  private scheduleReconnect() {
    if (this.disposed) return;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = setTimeout(() => this.connect(), this.reconnectDelay);
    // 指数退避，最长 15s，连接成功后重置
    this.reconnectDelay = Math.min(this.reconnectDelay * 2, 15000);
  }

  private notifyConn(status: boolean) {
    this.connListeners.forEach((fn) => fn(status));
  }

  public onConnectionChange(fn: ConnectionListener) {
    this.connListeners.add(fn);
    return () => this.connListeners.delete(fn);
  }

  public onEvent(fn: EventListener) {
    this.eventListeners.add(fn);
    return () => this.eventListeners.delete(fn);
  }

  public call<T = unknown>(method: string, params?: Record<string, unknown>): Promise<T> {
    return new Promise((resolve, reject) => {
      if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
        reject(new Error("桌面端 Agent Daemon 未连接"));
        return;
      }
      const id = this.reqId++;
      this.pending.set(id, { resolve: resolve as (v: unknown) => void, reject });
      this.ws.send(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
    });
  }

  public listExperts() {
    return this.call<ExpertConfig[]>("experts.list");
  }

  public saveExpert(expert: ExpertConfig) {
    return this.call<ExpertConfig>("experts.save", expert as unknown as Record<string, unknown>);
  }

  public getModelPoolSnapshot() {
    return this.call<ModelPoolSnapshot>("models.snapshot");
  }

  public addModelEndpoint(input: CreateEndpointInput) {
    return this.call<ModelPoolSnapshot>("models.addEndpoint", input as unknown as Record<string, unknown>);
  }

  public toggleModelEndpoint(endpointId: string, enabled: boolean) {
    return this.call<ModelPoolSnapshot>("models.toggleEndpoint", { endpointId, enabled });
  }

  public deleteModelEndpoint(endpointId: string) {
    return this.call<ModelPoolSnapshot>("models.deleteEndpoint", { endpointId });
  }

  public probeModelEndpoint(endpointId: string) {
    return this.call<{ ok: boolean; latencyMs: number; message: string }>("models.probeEndpoint", { endpointId });
  }

  public createLogicalModel(input: CreateLogicalModelInput) {
    return this.call<ModelPoolSnapshot>("models.createLogicalModel", input as unknown as Record<string, unknown>);
  }

  public deleteLogicalModel(logicalModelId: string) {
    return this.call<ModelPoolSnapshot>("models.deleteLogicalModel", { logicalModelId });
  }

  public fetchRemoteModels(input: {
    providerType: ProviderType;
    baseUrl?: string;
    apiKey?: string;
    extraConfig?: EndpointExtraConfig;
  }) {
    return this.call<{ ok: boolean; models: string[]; message: string }>(
      "models.fetchRemoteModels",
      input as unknown as Record<string, unknown>
    );
  }

  public scanLocalAgents() {
    return this.call<LocalScanResult>("local.scanAgents");
  }

  public importLocalAgent(input: ImportLocalAgentInput) {
    return this.call<ModelPoolSnapshot>("local.importAgent", input as unknown as Record<string, unknown>);
  }

  public sendChat(input: { messages: ChatMessage[]; preferredModelId?: string; strict?: boolean }) {
    return this.call<{ chatId: string; status: string }>("chat.send", input as unknown as Record<string, unknown>);
  }

  public cancelChat(chatId: string) {
    return this.call<{ cancelled: boolean }>("chat.cancel", { chatId });
  }

  public startTask(params: { prompt: string; workspace: string; expertId?: string; preferredModelId?: string; strict?: boolean }) {
    return this.call<{ taskId: string; status: string }>("task.start", params);
  }

  public cancelTask(taskId: string) {
    return this.call<{ cancelled: boolean; taskId?: string; message?: string }>("task.cancel", { taskId });
  }

  public listTasks(limit = 50) {
    return this.call<TaskSummary[]>("task.list", { limit });
  }

  public enqueueTask(params: { prompt: string; workspace: string; expertId?: string; priority?: number; claimMode?: "auto" | "manual" }) {
    return this.call<{ taskId: string; status: string; priority: number; claimMode: string }>("task.enqueue", params);
  }

  public claimTask(params: { workerId?: string; taskId?: string } = {}) {
    return this.call<{ claimed: boolean; taskId?: string; status?: string; prompt?: string; message?: string }>("task.claim", params);
  }

  public releaseTask(taskId: string) {
    return this.call<{ released: boolean; taskId?: string; message?: string }>("task.release", { taskId });
  }

  public resolveApproval(approvalId: string, approved: boolean) {
    return this.call<{ resolved: boolean }>("approval.resolve", { approvalId, approved });
  }

  public listJobs(taskId?: string) {
    return this.call<BackgroundJobInfo[]>("job.list", taskId ? { taskId } : undefined);
  }

  public jobOutput(jobId: string, offset = 0) {
    return this.call<JobOutputResult>("job.output", { jobId, offset });
  }

  public killJob(jobId: string) {
    return this.call<{ status?: string; jobId?: string; message?: string; error?: string }>("job.kill", { jobId });
  }
}
