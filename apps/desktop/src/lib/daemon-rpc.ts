/**
 * 桌面端与本机 Daemon 的 JSON-RPC 2.0 over WebSocket 客户端。
 * 单例长连接 + 自动重连 + 请求/响应 Promise 化 + daemon.event 事件分发。
 * 仅做传输，不含业务逻辑（核壳分离基线）。
 */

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

const DAEMON_URL = "ws://127.0.0.1:9527";
const RECONNECT_INTERVAL_MS = 2000;
const REQUEST_TIMEOUT_MS = 60_000;

class DaemonRpcClient {
  private ws: WebSocket | null = null;
  private nextId = 1;
  private pending = new Map<number, PendingRequest>();
  private state: ConnectionState = "closed";
  private stateListeners = new Set<(state: ConnectionState) => void>();
  private eventListeners = new Set<(event: Record<string, unknown>) => void>();
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private started = false;

  public start() {
    if (this.started) return;
    this.started = true;
    this.connect();
  }

  public getState(): ConnectionState {
    return this.state;
  }

  public onState(listener: (state: ConnectionState) => void): () => void {
    this.stateListeners.add(listener);
    return () => this.stateListeners.delete(listener);
  }

  public onEvent(listener: (event: Record<string, unknown>) => void): () => void {
    this.eventListeners.add(listener);
    return () => this.eventListeners.delete(listener);
  }

  /** 断开后立即重试（跳过重连等待），供「重试连接」按钮使用 */
  public retryNow() {
    if (this.state === "open") return;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.connect();
  }

  public request<T>(method: string, params?: Record<string, unknown>): Promise<T> {
    if (this.state !== "open" || !this.ws) {
      return Promise.reject(new RpcError(-32000, "本机 Agent 引擎未连接"));
    }
    const id = this.nextId++;
    const payload = JSON.stringify({ jsonrpc: "2.0", id, method, params: params ?? {} });

    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new RpcError(-32000, `请求 ${method} 超时`));
      }, REQUEST_TIMEOUT_MS);
      this.pending.set(id, { resolve: resolve as (v: unknown) => void, reject, timer });
      this.ws!.send(payload);
    });
  }

  private setState(state: ConnectionState) {
    this.state = state;
    for (const listener of this.stateListeners) listener(state);
  }

  private connect() {
    if (this.ws && (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING)) return;
    this.setState("connecting");

    let ws: WebSocket;
    try {
      ws = new WebSocket(DAEMON_URL);
    } catch {
      this.scheduleReconnect();
      return;
    }
    this.ws = ws;

    ws.onopen = () => this.setState("open");

    ws.onmessage = (ev) => {
      let msg: any;
      try {
        msg = JSON.parse(String(ev.data));
      } catch {
        return;
      }
      if (msg.id != null && this.pending.has(msg.id)) {
        const pending = this.pending.get(msg.id)!;
        this.pending.delete(msg.id);
        clearTimeout(pending.timer);
        if (msg.error) {
          pending.reject(new RpcError(Number(msg.error.code ?? -32603), String(msg.error.message ?? "未知错误")));
        } else {
          pending.resolve(msg.result);
        }
        return;
      }
      if (msg.method === "daemon.event" && msg.params) {
        for (const listener of this.eventListeners) listener(msg.params as Record<string, unknown>);
      }
    };

    ws.onclose = () => {
      if (this.ws !== ws) return;
      this.ws = null;
      this.failAllPending();
      this.setState("closed");
      this.scheduleReconnect();
    };
    ws.onerror = () => {
      // onclose 会紧随触发，统一在 onclose 中处理重连
      try {
        ws.close();
      } catch {
        /* noop */
      }
    };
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
    }, RECONNECT_INTERVAL_MS);
  }
}

export const daemonRpc = new DaemonRpcClient();
