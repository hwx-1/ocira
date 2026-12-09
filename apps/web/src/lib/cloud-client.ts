import { CLOUD_ERRORS, type CloudDevice, type DaemonEvent } from "@myagent/protocol-sdk";
import type {
  BackgroundJobInfo,
  ChatMessage,
  CreateEndpointInput,
  CreateLogicalModelInput,
  EndpointExtraConfig,
  ExpertConfig,
  ImportLocalAgentInput,
  JobOutputResult,
  LocalScanResult,
  ModelPoolSnapshot,
  ProviderType,
  TaskSummary
} from "@myagent/protocol-sdk";
import { webConfig } from "./app-config";
import { cloudApi, ensureAccessToken } from "./cloud-api";
import { clearCloudSession, loadCloudSession, notifyCloudSessionChanged } from "./cloud-session";

type ClientEvent = DaemonEvent | { type: "approval.resolved"; approvalId: string; taskId?: string; approved: boolean };
type EventListener = (event: ClientEvent) => void;
type ConnectionListener = (connected: boolean) => void;
type DevicesListener = (devices: CloudDevice[]) => void;

/** 单次 RPC 超时：响应丢失时及时失败，避免调用方永久挂起 */
const REQUEST_TIMEOUT_MS = 60_000;

/** 连接级鉴权状态：required = 尚未登录云端账号 */
export interface DaemonAuthState {
  required: boolean;
  initialized: boolean;
}
type AuthListener = (state: DaemonAuthState) => void;

/** 工作台统一客户端接口：业务组件只依赖此公开面 */
export type AgentRpcClient = { [K in keyof CloudRelayClient]: CloudRelayClient[K] };

/**
 * 云端中继客户端（唯一传输通道，引擎已全面上云）：
 * - 鉴权用云端账号 accessToken（短期 JWT，自动静默续期）；
 * - 业务 RPC 包上中继信封 { kind:"rpc", deviceId, request }，由 RelayHub 按 userId 路由；
 * - 事件从 { kind:"event", deviceId, event } 信封解包，seq 去重 / 断线补拉。
 */
export class CloudRelayClient {
  private ws: WebSocket | null = null;
  private reqId = 1;
  private pending = new Map<
    string,
    { resolve: (val: unknown) => void; reject: (err: unknown) => void; timer: ReturnType<typeof setTimeout> }
  >();
  private eventListeners = new Set<EventListener>();
  private connListeners = new Set<ConnectionListener>();
  private authListeners = new Set<AuthListener>();
  private devicesListeners = new Set<DevicesListener>();
  private authState: DaemonAuthState = { required: true, initialized: true };
  private devices: CloudDevice[] = [];
  private deviceId: string | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private disposed = false;
  private reconnectDelay = 3000;
  private connecting = false;
  private lastSeq = 0;
  private resyncing = false;
  /** welcome/devices 已到达：首次置位业务可用（重连后重新等待） */
  private announced = false;

  public connect() {
    void this.openSocket();
  }

  private wsBase(): string {
    return webConfig.cloudApiUrl.replace(/^http/, "ws");
  }

  private async openSocket() {
    if (this.disposed || this.connecting) return;
    this.connecting = true;
    this.closeSocket();
    try {
      if (!loadCloudSession()) {
        this.setAuthState({ required: true, initialized: true });
        this.notifyConn(false);
        return;
      }
      const token = await ensureAccessToken();
      if (this.disposed) return;
      this.ws = new WebSocket(`${this.wsBase()}/v1/relay/client?token=${encodeURIComponent(token)}`);

      this.ws.onopen = () => {
        this.reconnectDelay = 3000;
        // 业务可用性等 welcome/devices 到达并选定设备后再置位，保证首次快照拉取时 deviceId 已就绪
      };

      this.ws.onclose = (ev) => {
        this.announced = false;
        this.notifyConn(false);
        this.rejectAllPending(new Error("与云端中继的连接已断开"));
        if (ev.code === 4401) {
          // accessToken 失效：尝试静默续期后重连；refresh 也失效则回到登录态
          void this.recoverSession();
        } else {
          this.scheduleReconnect();
        }
      };

      this.ws.onerror = () => this.notifyConn(false);

      this.ws.onmessage = (msg) => {
        try {
          this.handleMessage(JSON.parse(String(msg.data)));
        } catch (e) {
          console.error("[CloudClient] 解析消息失败:", e);
        }
      };
    } catch {
      this.setAuthState({ required: true, initialized: true });
      notifyCloudSessionChanged();
    } finally {
      this.connecting = false;
    }
  }

  private async recoverSession() {
    try {
      await ensureAccessToken();
      this.scheduleReconnect();
    } catch {
      clearCloudSession();
      this.setAuthState({ required: true, initialized: true });
      notifyCloudSessionChanged();
    }
  }

  private handleMessage(data: Record<string, unknown>) {
    const kind = data.kind;
    if (kind === "welcome" || kind === "devices") {
      this.devices = (data.devices as CloudDevice[]) ?? [];
      this.pickDevice();
      this.devicesListeners.forEach((fn) => fn(this.devices));
      if (!this.announced) {
        this.announced = true;
        this.setAuthState({ required: false, initialized: true });
        this.notifyConn(true);
        void this.resync();
      }
      return;
    }
    if (kind === "rpc.response") {
      const response = data.response as { id?: string | number; result?: unknown; error?: { code: number; message: string } };
      const key = `${data.deviceId}:${response?.id}`;
      const entry = this.pending.get(key);
      if (!entry) return;
      this.pending.delete(key);
      clearTimeout(entry.timer);
      if (response.error) entry.reject(response.error);
      else entry.resolve(response.result);
      return;
    }
    if (kind === "event") {
      this.consumeEvent(data.event as ClientEvent);
      return;
    }
    if (kind === "error") {
      const requestId = data.requestId as string | number | undefined;
      if (requestId !== undefined) {
        const key = `${data.deviceId}:${requestId}`;
        const entry = this.pending.get(key);
        if (entry) {
          this.pending.delete(key);
          clearTimeout(entry.timer);
          entry.reject({ code: data.code, message: data.message });
          return;
        }
      }
      console.warn("[CloudClient] 中继错误:", data.message);
    }
  }

  /** 设备选择：保持当前选中；否则优先在线设备 */
  private pickDevice() {
    if (this.deviceId && this.devices.some((d) => d.id === this.deviceId)) return;
    const online = this.devices.find((d) => d.online);
    this.deviceId = online?.id ?? this.devices[0]?.id ?? null;
  }

  public selectDevice(deviceId: string) {
    this.deviceId = deviceId;
    this.lastSeq = 0;
    void this.resync();
  }

  public getDevices(): CloudDevice[] {
    return this.devices;
  }

  public getDeviceId(): string | null {
    return this.deviceId;
  }

  public onDevicesChange(fn: DevicesListener) {
    this.devicesListeners.add(fn);
    return () => this.devicesListeners.delete(fn);
  }

  private consumeEvent(ev: ClientEvent) {
    const seq = (ev as { seq?: number }).seq;
    if (typeof seq === "number") {
      if (seq <= this.lastSeq) return;
      this.lastSeq = seq;
    }
    this.eventListeners.forEach((fn) => fn(ev));
  }

  /** 断线补拉：复用 Daemon 的 task.events(seq) / approval.list 持久化回放 */
  private async resync() {
    if (this.resyncing || !this.deviceId) return;
    this.resyncing = true;
    try {
      if (this.lastSeq > 0) {
        const { events } = await this.call<{ events: { seq: number; event: Record<string, unknown> }[] }>("task.events", {
          sinceSeq: this.lastSeq,
          limit: 2000
        });
        for (const row of events) this.consumeEvent({ ...row.event, seq: row.seq } as ClientEvent);
      }
      const pending = await this.call<
        { approvalId: string; taskId: string; actionType: string; summary: string; payload: Record<string, unknown> }[]
      >("approval.list");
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
      // 桌面设备离线等场景：静默降级为纯实时模式
    } finally {
      this.resyncing = false;
    }
  }

  // ---------- 连接级鉴权状态接口 ----------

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

  /** 云端登录在「账号与设备」页完成（邮箱验证码 / OAuth），此处不提供登录表单 */

  public async logout(): Promise<void> {
    const session = loadCloudSession();
    if (session) await cloudApi.logout(session.refreshToken).catch(() => undefined);
    clearCloudSession();
    this.closeSocket();
    this.setAuthState({ required: true, initialized: true });
    notifyCloudSessionChanged();
  }

  private closeSocket() {
    this.announced = false;
    if (this.ws) {
      this.ws.onopen = null;
      this.ws.onclose = null;
      this.ws.onerror = null;
      this.ws.onmessage = null;
      try {
        this.ws.close();
      } catch {
        /* noop */
      }
      this.ws = null;
    }
  }

  private rejectAllPending(err: Error) {
    this.pending.forEach(({ reject, timer }) => {
      clearTimeout(timer);
      reject(err);
    });
    this.pending.clear();
  }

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
    this.devicesListeners.clear();
  }

  private scheduleReconnect() {
    if (this.disposed) return;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = setTimeout(() => this.connect(), this.reconnectDelay);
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
        reject(new Error("云端中继未连接"));
        return;
      }
      if (!this.deviceId && method !== "relay.devices" && method !== "relay.ping") {
        reject({ code: CLOUD_ERRORS.DEVICE_OFFLINE, message: "账号名下暂无云端设备，请在「账号与设备」页确认云端引擎已接入" });
        return;
      }
      const id = this.reqId++;
      const deviceId = this.deviceId ?? "relay";
      const key = `${deviceId}:${id}`;
      const timer = setTimeout(() => {
        this.pending.delete(key);
        reject(new Error(`请求 ${method} 超时`));
      }, REQUEST_TIMEOUT_MS);
      this.pending.set(key, {
        resolve: resolve as (v: unknown) => void,
        reject,
        timer
      });
      this.ws.send(
        JSON.stringify({ kind: "rpc", deviceId, request: { jsonrpc: "2.0", id, method, params } })
      );
    });
  }

  // ---------- 业务封装（与 protocol-sdk RPC 契约同名同签名） ----------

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