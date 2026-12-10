/**
 * 桌面端与本机引擎的 JSON-RPC 2.0 客户端。
 *
 * 两种传输：
 * - Tauri 壳内：走 `invoke("daemon_rpc")` + `listen("daemon.event")`，引擎由 Tauri 以 stdio 子进程托管，
 *   不监听任何端口（不再有 ws://127.0.0.1:9527、端口冲突与孤儿进程问题）；
 * - 浏览器（mock.html UI 预览）：保留 WebSocket 实现，连接 mock 引擎。
 *
 * 对外 API 与传输无关：start / getState / onState / onEvent / request / retryNow。
 */

import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";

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

/** 浏览器预览时可用 ?daemon=ws://host:port 指向别的引擎实例（默认本机 9527） */
const DAEMON_URL =
  (typeof window !== "undefined" && new URLSearchParams(window.location.search).get("daemon")) ||
  "ws://127.0.0.1:9527";
const RECONNECT_INTERVAL_MS = 2000;
/** 引擎长时间不在线时指数退避，避免每 2 秒空打一次连接请求 */
const MAX_RECONNECT_INTERVAL_MS = 15_000;
const REQUEST_TIMEOUT_MS = 60_000;

/** Tauri 壳内（真机）还是浏览器预览 */
const isTauri = typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;

class DaemonRpcClient {
  private ws: WebSocket | null = null;
  private nextId = 1;
  private pending = new Map<number, PendingRequest>();
  private state: ConnectionState = "closed";
  private stateListeners = new Set<(state: ConnectionState) => void>();
  private eventListeners = new Set<(event: Record<string, unknown>) => void>();
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private reconnectDelay = RECONNECT_INTERVAL_MS;
  private unlisteners: UnlistenFn[] = [];
  private started = false;

  public start() {
    if (this.started) return;
    this.started = true;
    if (isTauri) {
      void this.startNative();
      return;
    }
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
    if (isTauri) {
      this.setState("connecting");
      void invoke("daemon_restart")
        .then(() => invoke<string>("daemon_state"))
        .then(
          (state) => this.setState(state === "open" ? "open" : "closed"),
          () => this.setState("closed")
        );
      return;
    }
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.connect();
  }

  public request<T>(method: string, params?: Record<string, unknown>): Promise<T> {
    if (isTauri) {
      return invoke<unknown>("daemon_rpc", { method, params: params ?? {} }).then(
        (result) => result as T,
        (err) => {
          throw new RpcError(-32000, typeof err === "string" ? err : String(err));
        }
      );
    }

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

      this.pending.set(id, {
        resolve: (value) => {
          clearTimeout(timer);
          resolve(value as T);
        },
        reject: (err) => {
          clearTimeout(timer);
          reject(err);
        },
        timer
      });

      try {
        this.ws!.send(payload);
      } catch (err) {
        this.pending.delete(id);
        clearTimeout(timer);
        reject(new RpcError(-32000, `请求发送失败: ${String(err)}`));
      }
    });
  }

  /** Tauri 壳内：同步初始连接态，并订阅引擎事件 */
  private async startNative() {
    this.setState("connecting");
    const state = await invoke<string>("daemon_state").catch(() => "closed");
    this.setState(state === "open" ? "open" : "closed");

    // 事件订阅失败不应让连接态卡在 connecting：记录原因后继续，后续可按需重试
    try {
      const offEvent = await listen<Record<string, unknown>>("daemon-event", (ev) => {
        for (const listener of this.eventListeners) listener(ev.payload);
      });
      const offState = await listen<{ state?: string }>("daemon-state", (ev) => {
        if (ev.payload?.state === "closed") this.setState("closed");
      });
      this.unlisteners.push(offEvent, offState);
    } catch (err) {
      void invoke("daemon_log", { message: `引擎事件订阅失败: ${String(err)}` }).catch(() => undefined);
    }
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

    ws.onopen = () => {
      this.reconnectDelay = RECONNECT_INTERVAL_MS;
      this.setState("open");
    };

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
    const delay = this.reconnectDelay;
    this.reconnectDelay = Math.min(Math.round(delay * 1.6), MAX_RECONNECT_INTERVAL_MS);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connect();
    }, delay);
  }
}

export const daemonRpc = new DaemonRpcClient();
