import { commandParams, RpcError } from "@myagent/protocol-sdk";
import { normalizeEngineDiagnostic, type EngineDiagnostic } from "./engine-diagnostic";
import { recordEngineTiming, replyTimings } from "./reply-timing";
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

export type ConnectionState = "connecting" | "restarting" | "open" | "failed" | "closed";

export interface ConnectionDetail {
  state: ConnectionState;
  attempt?: number;
  maxAttempts?: number;
  reason?: string | null;
  diagnostic?: EngineDiagnostic;
  exitCode?: number;
  memoryMigration?: boolean;
  workspaceRecovery?: boolean;
}

function normalizeNativeState(raw?: string): ConnectionState {
  switch (raw) {
    case "open":
      return "open";
    case "restarting":
      return "restarting";
    case "failed":
      return "failed";
    case "closed":
      return "closed";
    default:
      return "connecting";
  }
}

export function nativeConnectionDetail(status: {
  state?: string; alive?: boolean; attempt?: number; maxAttempts?: number; reason?: string | null;
  diagnostic?: unknown; code?: unknown; memoryMigration?: unknown; workspaceRecovery?: unknown;
}): ConnectionDetail {
  const state = status.alive === true ? "open" : normalizeNativeState(status.state);
  const starting = status.alive !== true && (status.state === "starting" || status.state === "restarting");
  return {
    state,
    ...(starting && status.memoryMigration === true && { memoryMigration: true }),
    ...(starting && status.workspaceRecovery === true && { workspaceRecovery: true }),
    attempt: status.attempt, maxAttempts: status.maxAttempts, reason: status.reason ?? null,
    diagnostic: normalizeEngineDiagnostic(status.diagnostic),
    exitCode: typeof status.code === "number" && Number.isSafeInteger(status.code) ? status.code : undefined
  };
}

export { RpcError };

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
  private detail: ConnectionDetail = { state: "closed" };
  private stateListeners = new Set<(state: ConnectionState) => void>();
  private detailListeners = new Set<(detail: ConnectionDetail) => void>();
  private eventListeners = new Set<(event: Record<string, unknown>) => void>();
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private reconnectDelay = RECONNECT_INTERVAL_MS;
  private unlisteners: UnlistenFn[] = [];
  private started = false;
  private retryGeneration = 0;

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

  public getDetail(): ConnectionDetail {
    return this.detail;
  }

  public onState(listener: (state: ConnectionState) => void): () => void {
    this.stateListeners.add(listener);
    return () => this.stateListeners.delete(listener);
  }

  public onDetail(listener: (detail: ConnectionDetail) => void): () => void {
    this.detailListeners.add(listener);
    return () => this.detailListeners.delete(listener);
  }

  public async getLogs(): Promise<string[]> {
    if (!isTauri) return [];
    try {
      return await invoke<string[]>("daemon_logs");
    } catch {
      return [];
    }
  }

  public onEvent(listener: (event: Record<string, unknown>) => void): () => void {
    this.eventListeners.add(listener);
    return () => this.eventListeners.delete(listener);
  }

  /** 断开后立即重试（跳过重连等待），供「重试连接」按钮使用 */
  public retryNow() {
    if (this.state === "open") return;
    if (isTauri) {
      if (this.state === "connecting") return;
      const generation = ++this.retryGeneration;
      this.setDetail({ state: "connecting", reason: null });
      void invoke("daemon_restart").catch(() => {
        if (generation === this.retryGeneration && this.getState() === "connecting") {
          this.setDetail({ state: "failed", reason: "本机引擎重启失败，请重试。" });
        }
      });
      return;
    }
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.connect();
  }

  public request<T>(method: string, input?: object): Promise<T> {
    const params = commandParams(method, input, () => crypto.randomUUID());
    const requestId = typeof params.requestId === "string" ? params.requestId : undefined;
    if (isTauri) {
      return invoke<unknown>("daemon_rpc", { method, params: params ?? {} }).then(
        (result) => result as T,
        (err) => {
          throw RpcError.from(err, requestId);
        }
      );
    }

    if (this.state !== "open" || !this.ws) {
      return Promise.reject(RpcError.transport("本机 Agent 引擎未连接", requestId, false));
    }
    const id = this.nextId++;
    const payload = JSON.stringify({ jsonrpc: "2.0", id, method, params: params ?? {} });

    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(RpcError.transport(`请求 ${method} 超时`, requestId));
      }, method === "mcp.auth.deviceStart" || method === "mcp.auth.autoDetect" ? 305_000 : method === "bot.mcp.inspect" || method === "user.mcp.inspect" || method === "user.mcp.connect" ? 245_000 : method === "pluginV2.install" ? 210_000 : REQUEST_TIMEOUT_MS);

      this.pending.set(id, {
        resolve: (value) => {
          clearTimeout(timer);
          resolve(value as T);
        },
        reject: (err) => {
          clearTimeout(timer);
          reject(RpcError.from(err, requestId));
        },
        timer
      });

      try {
        this.ws!.send(payload);
      } catch (err) {
        this.pending.delete(id);
        clearTimeout(timer);
        reject(RpcError.transport(`请求发送失败: ${String(err)}`, requestId, false));
      }
    });
  }

  /** Tauri 壳内：先订阅引擎状态事件，再同步初始状态（避免错过首帧 open / failed） */
  private async startNative() {
    this.setDetail({ state: "connecting" });
    let liveStatusReceived = false;

    try {
      const offEvent = await listen<Record<string, unknown>>("daemon-event", (ev) => {
        for (const listener of this.eventListeners) listener(ev.payload);
      });
      const offState = await listen<Parameters<typeof nativeConnectionDetail>[0]>("daemon-state", (ev) => {
        const p = ev.payload;
        if (!p?.state || p.state === "timeout") return;
        liveStatusReceived = true;
        this.retryGeneration++;
        this.setDetail(nativeConnectionDetail(p));
      });
      this.unlisteners.push(offEvent, offState);
    } catch (err) {
      void invoke("daemon_log", { message: `引擎事件订阅失败: ${String(err)}` }).catch(() => undefined);
    }

    try {
      const status = await invoke<Parameters<typeof nativeConnectionDetail>[0]>("daemon_status");
      // A delayed initial snapshot must not overwrite a newer subscribed event.
      if (!liveStatusReceived) this.setDetail(nativeConnectionDetail(status));
    } catch {
      const state = await invoke<string>("daemon_state").catch(() => "failed");
      if (!liveStatusReceived) this.setDetail({ state: normalizeNativeState(state) });
    }
  }

  private setDetail(detail: ConnectionDetail) {
    this.detail = detail;
    this.state = detail.state;
    for (const listener of this.stateListeners) listener(detail.state);
    for (const listener of this.detailListeners) listener(detail);
  }

  private setState(state: ConnectionState) {
    this.setDetail({ ...this.detail, state });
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
          pending.reject(RpcError.from(msg.error));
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
      pending.reject(RpcError.transport("连接已断开"));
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
daemonRpc.onEvent(recordEngineTiming);
daemonRpc.onState((state) => { if (state === "closed") replyTimings.clear(); });
