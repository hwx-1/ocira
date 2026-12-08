/**
 * 桌面端与云端引擎的 JSON-RPC 客户端（经 cloud-relay 中继）。
 * 单例长连接 + 自动重连 + 请求/响应 Promise 化 + 事件分发。
 * 传输层：WSS 连云中继 /v1/relay/client（云账户 accessToken 鉴权，临期自动续期），
 * 业务 RPC 包中继信封 { kind:"rpc", deviceId, request }，事件从 { kind:"event" } 解包。
 * 仅做传输，不含业务逻辑（核壳分离基线）。
 */
import { CLOUD_ERRORS, type CloudDevice } from "@myagent/protocol-sdk";
import { clearCloudSession, ensureCloudAccessToken, loadCloudSession, notifyCloudChanged } from "./cloud-client";
import { loadPrefs } from "./prefs";

export type ConnectionState = "connecting" | "open" | "closed";

export class RpcError extends Error {
  constructor(public code: number, message: string) {
    super(message);
    this.name = "RpcError";
  }
}

interface PendingRequest {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

const RECONNECT_INTERVAL_MS = 2000;
const REQUEST_TIMEOUT_MS = 60_000;

class CloudEngineRpcClient {
  private ws: WebSocket | null = null;
  private nextId = 1;
  private pending = new Map<string, PendingRequest>();
  private state: ConnectionState = "closed";
  private stateListeners = new Set<(state: ConnectionState) => void>();
  private eventListeners = new Set<(event: Record<string, unknown>) => void>();
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private reconnectDelay = RECONNECT_INTERVAL_MS;
  private started = false;
  private connecting = false;
  private devices: CloudDevice[] = [];
  private deviceId: string | null = null;
  /** 已消费的最大事件序号：回放与实时广播可能重叠，按 seq 去重 */
  private lastSeq = 0;

  public start() {
    if (this.started) return;
    this.started = true;
    this.connect();
  }

  public getState(): ConnectionState {
    return this.state;
  }

  public getDevices(): CloudDevice[] {
    return this.devices;
  }

  public onState(listener: (state: ConnectionState) => void): () => void {
    this.stateListeners.add(listener);
    return () => this.stateListeners.delete(listener);
  }

  public onEvent(listener: (event: Record<string, unknown>) => void): () => void {
    this.eventListeners.add(listener);
    return () => this.eventListeners.delete(listener);
  }

  /** 断开后立即重试（跳过重连等待），供「重试连接」与登录成功后使用 */
  public retryNow() {
    if (this.state === "open") return;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.reconnectDelay = RECONNECT_INTERVAL_MS;
    this.connect();
  }

  public request<T>(method: string, params?: Record<string, unknown>): Promise<T> {
    if (this.state !== "open" || !this.ws) {
      return Promise.reject(new RpcError(-32000, "云端引擎未连接"));
    }
    if (!this.deviceId) {
      return Promise.reject(
        new RpcError(CLOUD_ERRORS.DEVICE_OFFLINE, "账号名下暂无云端设备，请在「账号与设备」页确认云端引擎已接入")
      );
    }
    const id = this.nextId++;
    const deviceId = this.deviceId;
    const payload = JSON.stringify({
      kind: "rpc",
      deviceId,
      request: { jsonrpc: "2.0", id, method, params: params ?? {} }
    });

    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(`${deviceId}:${id}`);
        reject(new RpcError(-32000, `请求 ${method} 超时`));
      }, REQUEST_TIMEOUT_MS);
      this.pending.set(`${deviceId}:${id}`, { resolve: resolve as (v: unknown) => void, reject, timer });
      this.ws!.send(payload);
    });
  }

  private setState(state: ConnectionState) {
    this.state = state;
    for (const listener of this.stateListeners) listener(state);
  }

  private async connect() {
    if (this.connecting) return;
    if (this.ws && (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING)) return;
    this.connecting = true;
    this.setState("connecting");
    try {
      // 未登录云账户：不发起连接，由登录页引导；登录成功后 retryNow 触发
      if (!loadCloudSession()) {
        this.setState("closed");
        return;
      }
      const base = loadPrefs().cloudRelayUrl;
      const token = await ensureCloudAccessToken(base);
      const wsUrl = `${base.replace(/^http/, "ws").replace(/\/+$/, "")}/v1/relay/client?token=${encodeURIComponent(token)}`;

      let ws: WebSocket;
      try {
        ws = new WebSocket(wsUrl);
      } catch {
        this.setState("closed");
        this.scheduleReconnect();
        return;
      }
      this.ws = ws;

      ws.onopen = () => {
        this.reconnectDelay = RECONNECT_INTERVAL_MS;
        // welcome/devices 到达并选定设备后才置 open，保证业务快照拉取时 deviceId 已就绪
      };

      ws.onmessage = (ev) => {
        let msg: any;
        try {
          msg = JSON.parse(String(ev.data));
        } catch {
          return;
        }
        this.handleMessage(msg);
      };

      ws.onclose = (ev) => {
        if (this.ws !== ws) return;
        this.ws = null;
        this.deviceId = null;
        this.failAllPending();
        this.setState("closed");
        if (ev.code === 4401) {
          // accessToken 失效：静默续期后重连；refresh 也失效则回到登录态
          void this.recoverSession();
        } else {
          this.scheduleReconnect();
        }
      };
      ws.onerror = () => {
        // onclose 会紧随触发，统一在 onclose 中处理重连
        try {
          ws.close();
        } catch {
          /* noop */
        }
      };
    } finally {
      this.connecting = false;
    }
  }

  private async recoverSession() {
    try {
      await ensureCloudAccessToken(loadPrefs().cloudRelayUrl);
      this.scheduleReconnect();
    } catch {
      clearCloudSession();
      notifyCloudChanged();
    }
  }

  private handleMessage(data: Record<string, unknown>) {
    const kind = data.kind;
    if (kind === "welcome" || kind === "devices") {
      this.devices = (data.devices as CloudDevice[]) ?? [];
      this.pickDevice();
      if (this.state !== "open") this.setState("open");
      return;
    }
    if (kind === "rpc.response") {
      const response = data.response as { id?: string | number; result?: unknown; error?: { code: number; message: string } };
      const key = `${data.deviceId}:${response?.id}`;
      const entry = this.pending.get(key);
      if (!entry) return;
      this.pending.delete(key);
      clearTimeout(entry.timer);
      if (response.error) entry.reject(new RpcError(Number(response.error.code ?? -32603), String(response.error.message ?? "未知错误")));
      else entry.resolve(response.result);
      return;
    }
    if (kind === "event") {
      const event = data.event as Record<string, unknown>;
      const seq = event?.seq;
      if (typeof seq === "number") {
        if (seq <= this.lastSeq) return;
        this.lastSeq = seq;
      }
      for (const listener of this.eventListeners) listener(event);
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
          entry.reject(new RpcError(Number(data.code ?? -32603), String(data.message ?? "中继错误")));
          return;
        }
      }
      console.warn("[CloudEngineRpc] 中继错误:", data.message);
    }
  }

  /** 设备选择：保持当前选中；否则优先在线设备 */
  private pickDevice() {
    if (this.deviceId && this.devices.some((d) => d.id === this.deviceId)) return;
    const online = this.devices.find((d) => d.online);
    this.deviceId = online?.id ?? this.devices[0]?.id ?? null;
  }

  private failAllPending() {
    for (const [, pending] of this.pending) {
      clearTimeout(pending.timer);
      pending.reject(new RpcError(-32000, "连接已断开"));
    }
    this.pending.clear();
  }

  private scheduleReconnect() {
    if (this.reconnectTimer) return;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connect();
    }, this.reconnectDelay);
    this.reconnectDelay = Math.min(this.reconnectDelay * 2, 15_000);
  }
}

export const daemonRpc = new CloudEngineRpcClient();