import { commandParams, remoteRequestTimeout, RpcError } from "../../../protocol-sdk/src/rpc-client";
import { fromBase64Url } from "../lib/bytes";
import { getRandomBytes } from "expo-crypto";
import { importPairingKey, newRequestId, openFrame, sealFrame, type RelayFrame } from "../lib/crypto";
import { ClientSession, encodeBase64, frameEnvelope, parseFrameEnvelope, setRemoteRandomSource } from "./e2ee";
import { utf8Decode, utf8Encode } from "../lib/bytes";
import type { DaemonEvent, RemoteClaimResult, RemotePairingRecord } from "../lib/types";

// RN 没有 WebCrypto：把 expo-crypto 的安全随机源注入给握手模块
setRemoteRandomSource((length) => getRandomBytes(length));

/**
 * 远控客户端：经云中继与桌面宿主端到端加密通信。
 * - v1：配对链接 #k= 里的静态对称密钥，逐帧 AES-256-GCM（兼容旧配对）；
 * - v2：配对只 pin 宿主长期公钥（#pk=），每次连接做 e2ee_hello/ready 握手 + 密文鉴权，
 *   会话密钥由转录绑定的 HKDF 派生，帧头带严格递增 counter（无重放 / 无乱序）；
 * - 断线按指数退避重连，v2 每次重连都重新握手并重置 counter；中继或宿主明确拒绝时不再重连。
 */

export type RemoteConnectionState = "idle" | "connecting" | "handshaking" | "connected" | "reconnecting" | "failed";

export interface ParsedPairingLink {
  code: string;
  /** v1 静态对称密钥（base64url） */
  key?: string;
  /** v2 宿主长期公钥（标准 base64） */
  hostPublicKeyB64?: string;
  relay: string;
}

const HANDSHAKE_TIMEOUT_MS = 10_000;

/** 解析配对链接（或粘贴的链接文本）：v1 读 #k=，v2 读 #pk= */
export function parsePairingLink(input: string): ParsedPairingLink | null {
  const text = input.trim();
  if (!text) return null;
  const code = /[?&]code=([^&#\s]+)/.exec(text)?.[1] ?? "";
  const relay = /[?&]relay=([^&#\s]+)/.exec(text)?.[1] ?? "";
  if (!code) return null;

  const pinned = /#[^]*?\bpk=([A-Za-z0-9_-]+)/.exec(text)?.[1];
  if (pinned) {
    const raw = fromBase64Url(pinned);
    if (raw.length !== 32) return null;
    return { code: decodeURIComponent(code).trim().toUpperCase(), hostPublicKeyB64: encodeBase64(raw), relay: relay ? decodeURIComponent(relay).replace(/\/+$/, "") : "" };
  }

  const key = /#[^]*?\bk=([A-Za-z0-9_-]+)/.exec(text)?.[1] ?? "";
  if (!key) return null;
  return { code: decodeURIComponent(code).trim().toUpperCase(), key, relay: relay ? decodeURIComponent(relay).replace(/\/+$/, "") : "" };
}

/** 用同一云账号兑换配对码，拿到 clientToken；v2 还要核对中继回传的宿主公钥与链接 pin 的一致 */
export async function claimPairing(params: {
  relay: string;
  accessToken: string;
  code: string;
  key?: string;
  hostPublicKeyB64?: string;
  clientName: string;
}): Promise<RemotePairingRecord> {
  const base = params.relay.replace(/\/+$/, "");
  const response = await fetch(`${base}/v1/remote/pairings/claim`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${params.accessToken}` },
    body: JSON.stringify({ code: params.code, clientName: params.clientName })
  });
  const text = await response.text();
  let json: Record<string, unknown> = {};
  try {
    json = text ? (JSON.parse(text) as Record<string, unknown>) : {};
  } catch {
    json = {};
  }
  if (!response.ok) {
    const message = (json.error as { message?: string } | undefined)?.message;
    throw new Error(message ?? `配对失败（HTTP ${response.status}）`);
  }
  const data = json as unknown as RemoteClaimResult;

  // v2：链接里 pin 的公钥必须与中继回传的一致（防中继替换公钥）
  if (params.hostPublicKeyB64) {
    if (data.hostPublicKeyB64 !== params.hostPublicKeyB64) {
      throw new Error("中继回传的宿主公钥与配对链接不一致，已拒绝配对");
    }
    return {
      pairingId: data.pairingId,
      hostId: data.hostId,
      clientToken: data.clientToken,
      hostPublicKeyB64: params.hostPublicKeyB64,
      v: 2,
      hostName: data.hostName,
      platform: data.platform,
      relay: base,
      pairedAt: Date.now()
    };
  }

  if (!params.key) throw new Error("配对链接缺少端到端密钥材料");
  return {
    pairingId: data.pairingId,
    hostId: data.hostId,
    clientToken: data.clientToken,
    key: params.key,
    v: 1,
    hostName: data.hostName,
    platform: data.platform,
    relay: base,
    pairedAt: Date.now()
  };
}

interface PendingRequest {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout> | null;
}

const REQUEST_TIMEOUT_MS = 120_000;
const RECONNECT_BASE_MS = 1_000;
const RECONNECT_MAX_MS = 30_000;

export class RemoteEngineClient {
  private ws: WebSocket | null = null;
  /** v1 静态密钥 */
  private key: Uint8Array | null = null;
  /** v2 会话（每次连接重新握手） */
  private session: ClientSession | null = null;
  private pairing: RemotePairingRecord | null = null;
  private authenticated = false;
  private hostCapabilities: string[] = [];
  private readonly pending = new Map<string, PendingRequest>();
  private readonly eventListeners = new Set<(event: DaemonEvent) => void>();
  private readonly peerListeners = new Set<(online: boolean) => void>();
  private readonly stateListeners = new Set<(state: RemoteConnectionState, message?: string) => void>();
  private retries = 0;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private handshakeTimer: ReturnType<typeof setTimeout> | null = null;
  private disposed = true;
  private hostOnline = false;
  private relayPeerOnline = false;
  private clientAppVersion: string | undefined;

  public setClientAppVersion(version: string | undefined): void {
    this.clientAppVersion = version;
  }

  public onEvent(listener: (event: DaemonEvent) => void): () => void {
    this.eventListeners.add(listener);
    return () => this.eventListeners.delete(listener);
  }

  /** 桌面宿主上下线（中继控制帧） */
  public onPeer(listener: (online: boolean) => void): () => void {
    this.peerListeners.add(listener);
    return () => this.peerListeners.delete(listener);
  }

  public onState(listener: (state: RemoteConnectionState, message?: string) => void): () => void {
    this.stateListeners.add(listener);
    return () => this.stateListeners.delete(listener);
  }

  public get connected(): boolean {
    if (this.ws?.readyState !== 1 || !this.hostOnline) return false;
    return this.protocol === 2 ? this.authenticated : true;
  }

  public get peerOnline(): boolean {
    return this.hostOnline;
  }

  /** 本次连接使用的协议版本（1 = 静态密钥，2 = 握手式端到端加密） */
  public get protocol(): 1 | 2 {
    return this.pairing?.v === 2 && this.pairing.hostPublicKeyB64 ? 2 : 1;
  }

  /** 宿主在握手里声明的能力位（v1 恒为空） */
  public get activePairingId(): string | undefined {
    return this.pairing?.pairingId;
  }

  public get capabilities(): string[] {
    return this.hostCapabilities;
  }

  public async connect(pairing: RemotePairingRecord): Promise<void> {
    this.disconnect();
    this.disposed = false;
    this.pairing = pairing;
    if (this.protocol === 2) {
      this.key = null;
    } else {
      if (!pairing.key) throw new Error("旧版配对缺少端到端密钥，请重新配对");
      this.key = importPairingKey(pairing.key);
    }
    await this.open();
  }

  public disconnect(): void {
    this.disposed = true;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.clearHandshakeTimer();
    this.retries = 0;
    this.relayPeerOnline = false;
    this.setHostOnline(false);
    const ws = this.ws;
    this.ws = null;
    this.key = null;
    this.session = null;
    this.authenticated = false;
    this.hostCapabilities = [];
    if (ws) {
      try {
        ws.close();
      } catch {
        // 已关闭时忽略
      }
    }
    this.rejectPending("连接已断开");
  }

  public request<T>(method: string, params: Record<string, unknown> = {}): Promise<T> {
    params = commandParams(method, params, newRequestId);
    const requestId = typeof params.requestId === "string" ? params.requestId : undefined;
    const ws = this.ws;
    if (!ws || ws.readyState !== 1 || !this.connected) {
      return Promise.reject(RpcError.transport("尚未连接到桌面端", requestId, false));
    }
    const id = newRequestId();
    const plaintext = JSON.stringify({ jsonrpc: "2.0", id, method, params });
    return new Promise<T>((resolve, reject) => {
      // 人工审批可能需要用户看屏幕、切到桌面确认；电脑动作与计划审批不套用普通 RPC 超时。
      const timeout =
        method.startsWith("computer.remote") || method === "computer.sessionStart" || method === "approval.resolve"
          ? 0
          : remoteRequestTimeout(method, REQUEST_TIMEOUT_MS);
      const timer = timeout > 0 ? setTimeout(() => {
        this.pending.delete(id);
        reject(RpcError.transport(`${method} 超时`, requestId));
      }, timeout) : null;
      this.pending.set(id, { resolve: resolve as (value: unknown) => void, reject: err => reject(RpcError.from(err, requestId)), timer });
      try {
        this.sendPlaintext(plaintext);
      } catch (err) {
        this.pending.delete(id);
        clearTimeout(timer);
        reject(RpcError.transport(err instanceof Error ? err.message : String(err), requestId, false));
      }
    });
  }

  private sendPlaintext(plaintext: string): void {
    const ws = this.ws;
    if (!ws || ws.readyState !== 1) throw new Error("连接已断开");
    if (this.protocol === 2) {
      const frame = this.session?.seal(utf8Encode(plaintext), "text");
      if (!frame) throw new Error("握手尚未完成");
      ws.send(frameEnvelope(frame));
      return;
    }
    if (!this.key) throw new Error("配对密钥缺失");
    ws.send(JSON.stringify(sealFrame(this.key, plaintext)));
  }

  private async open(): Promise<void> {
    const pairing = this.pairing;
    if (!pairing) return;
    this.emitState(this.retries > 0 ? "reconnecting" : "connecting");
    this.authenticated = false;
    this.hostCapabilities = [];

    const protocol = this.protocol;
    const url = `${pairing.relay.replace(/^http/, "ws").replace(/\/+$/, "")}/v1/remote/ws?role=client&token=${encodeURIComponent(pairing.clientToken)}&protocol=${protocol}`;
    let ws: WebSocket;
    try {
      ws = new WebSocket(url);
    } catch {
      this.scheduleReconnect();
      return;
    }
    this.ws = ws;

    await new Promise<void>((resolve) => {
      // Register all listeners synchronously: a peer announcement or rejection
      // can already be queued by the relay when the socket opens.
      ws.addEventListener("open", () => {
        if (this.ws !== ws || this.disposed) return;
        resolve();
      });
      ws.addEventListener("message", (event: { data?: unknown }) => {
        if (this.ws === ws && !this.disposed) this.handleFrame(String(event.data ?? ""));
      });
      ws.addEventListener("close", (event: { code?: number }) => {
        if (this.ws === ws && (event.code === 4001 || event.code === 4401 || event.code === 4402)) {
          this.fail("远程操作凭证无效、配对已撤销或协议不受支持");
        }
        this.handleClose(ws);
        resolve();
      });
      ws.addEventListener("error", () => {
        this.handleClose(ws);
        resolve();
      });
    });
  }

  private resetPeerSession(): void {
    this.clearHandshakeTimer();
    this.session = null;
    this.authenticated = false;
    this.hostCapabilities = [];
    this.setHostOnline(false);
    this.rejectPending("桌面端连接已中断");
  }

  private handlePeer(online: boolean): void {
    const ws = this.ws;
    if (!ws || ws.readyState !== 1) return;
    const wasOnline = this.relayPeerOnline;
    this.relayPeerOnline = online;
    if (!online) {
      this.resetPeerSession();
      this.emitState("reconnecting");
      return;
    }

    if (this.protocol === 1) {
      this.retries = 0;
      this.setHostOnline(true);
      this.emitState("connected");
      return;
    }

    // A repeated positive announcement can mean the relay replaced the host
    // socket without an intervening offline message. Replace our socket too
    // so in-flight frames from the old host cannot enter the new handshake.
    if (wasOnline && this.session) {
      this.handleClose(ws);
      return;
    }
    this.resetPeerSession();
    const pairing = this.pairing;
    if (!pairing?.hostPublicKeyB64) {
      this.fail("配对缺少宿主公钥，请重新配对");
      return;
    }
    try {
      const session = ClientSession.create({
        pinnedHostPublicKeyB64: pairing.hostPublicKeyB64,
        transport: "relay",
        relayHostId: pairing.hostId,
        clientAppVersion: this.clientAppVersion
      });
      this.session = session;
      this.emitState("handshaking");
      this.handshakeTimer = setTimeout(() => {
        if (this.ws === ws && this.session === session) this.handleClose(ws);
      }, HANDSHAKE_TIMEOUT_MS);
      ws.send(JSON.stringify(session.hello));
    } catch {
      this.fail("无法启动端到端握手，请检查配对配置");
    }
  }

  private clearHandshakeTimer(): void {
    if (this.handshakeTimer) {
      clearTimeout(this.handshakeTimer);
      this.handshakeTimer = null;
    }
  }

  private handleClose(ws: WebSocket): void {
    if (this.ws !== ws) return;
    this.ws = null;
    this.relayPeerOnline = false;
    this.resetPeerSession();
    try { ws.close(); } catch { /* 已关闭 */ }
    if (this.disposed) return;
    this.emitState("reconnecting");
    this.scheduleReconnect();
  }

  private scheduleReconnect(): void {
    if (this.reconnectTimer || this.disposed) return;
    const delay = Math.min(RECONNECT_BASE_MS * 2 ** this.retries, RECONNECT_MAX_MS);
    this.retries += 1;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (this.disposed) return;
      void this.open().catch(() => this.scheduleReconnect());
    }, delay);
  }

  /** 握手 / 帧校验失败：断开并停止重连（需要用户重新配对或宿主升级） */
  private fail(message: string): void {
    this.disposed = true;
    const ws = this.ws;
    if (ws) this.handleClose(ws);
    this.emitState("failed", message);
  }

  private handleFrame(raw: string): void {
    let frame: RelayFrame & { type?: string; f?: string; reason?: string; code?: number };
    try {
      frame = JSON.parse(raw) as typeof frame;
    } catch {
      return;
    }
    if (frame.sys) {
      if (frame.sys === "peer") {
        if (typeof frame.online === "boolean") this.handlePeer(frame.online);
      } else if (frame.sys === "error") {
        // 中继明确拒绝：凭证失效或配对已撤销，重连无意义
        this.fail(frame.message ?? "远程操作凭证无效或配对已撤销");
      }
      return;
    }
    if (frame.type === "e2ee_reject" && this.protocol === 2 && this.session) {
      const code = typeof frame.code === "number" ? `，错误码 ${frame.code}` : "";
      this.fail(`宿主拒绝握手（${frame.reason ?? "unknown"}${code}）`);
      return;
    }

    if (this.protocol === 2) {
      this.handleV2Frame(frame);
      return;
    }

    // v1：静态密钥逐帧解密
    if (!this.key || !frame.iv || !frame.ct) return;
    let plaintext: string;
    try {
      plaintext = openFrame(this.key, frame);
    } catch {
      return; // 密钥不匹配或帧被篡改：直接丢弃
    }
    this.handlePlaintext(plaintext);
  }

  private handleV2Frame(frame: RelayFrame & { type?: string; f?: string }): void {
    const session = this.session;
    if (!session) return;

    if (frame.type === "e2ee_ready") {
      const result = session.acceptReady(frame);
      if (!result.ok) {
        this.fail(`握手校验失败（${result.reason}）`);
        return;
      }
      this.hostCapabilities = result.capabilities;
      const auth = session.sealAuth(this.pairing?.pairingId ?? "");
      if (!auth) {
        this.fail("握手状态异常");
        return;
      }
      try { this.ws?.send(frameEnvelope(auth)); }
      catch { if (this.ws) this.handleClose(this.ws); }
      return;
    }

    const bytes = parseFrameEnvelope(frame);
    if (!bytes) return;
    const plaintext = session.open(bytes, "text");
    if (!plaintext) {
      // counter 不匹配 / 认证失败 / 会话错位：断开并要求重新握手
      this.fail("帧校验失败（重放或会话错位）");
      return;
    }
    if (!this.authenticated) {
      if (!session.acceptAuthenticated(plaintext)) {
        this.fail("宿主鉴权回包与本会话不匹配");
        return;
      }
      this.authenticated = true;
      this.retries = 0;
      this.clearHandshakeTimer();
      this.setHostOnline(true);
      this.emitState("connected");
      return;
    }
    this.handlePlaintext(utf8Decode(plaintext));
  }

  private handlePlaintext(plaintext: string): void {
    let message: {
      id?: string | number;
      method?: string;
      params?: Record<string, unknown>;
      result?: unknown;
      error?: { message?: string };
    };
    try {
      message = JSON.parse(plaintext);
    } catch {
      return;
    }
    if (message.id !== undefined && this.pending.has(String(message.id))) {
      const entry = this.pending.get(String(message.id))!;
      this.pending.delete(String(message.id));
      clearTimeout(entry.timer);
      if (message.error) entry.reject(RpcError.from(message.error));
      else entry.resolve(message.result);
      return;
    }
    if (message.method === "daemon.event" && message.params) {
      const event = message.params as DaemonEvent;
      for (const listener of this.eventListeners) listener(event);
    }
  }

  private rejectPending(reason: string): void {
    for (const [, entry] of this.pending) {
      clearTimeout(entry.timer);
      entry.reject(new Error(reason));
    }
    this.pending.clear();
  }

  private setHostOnline(online: boolean): void {
    if (this.hostOnline === online) return;
    this.hostOnline = online;
    for (const listener of this.peerListeners) listener(online);
  }

  private emitState(state: RemoteConnectionState, message?: string): void {
    for (const listener of this.stateListeners) listener(state, message);
  }
}
