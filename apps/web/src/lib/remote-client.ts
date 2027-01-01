import { commandParams, remoteRequestTimeout, RpcError } from "@myagent/protocol-sdk";
/**
 * 远控客户端（手机 / 另一台电脑）：经云中继与桌面宿主端到端加密通信。
 *
 * - v1：配对链接 #k= 里的静态对称密钥，逐帧 AES-256-GCM（兼容旧配对）；
 * - v2：配对只 pin 宿主长期公钥（#pk=），每次连接做 e2ee_hello/ready 握手 + 密文鉴权，
 *   会话密钥由转录绑定的 HKDF 派生，帧头带严格递增 counter（无重放 / 无乱序）；
 * - 中继只转发密文，拿不到明文密钥。
 */

const STORE_KEY = "myagent.remote.pairings";

export interface RemotePairing {
  pairingId: string;
  /** 宿主在中继上的 id（握手上下文绑定用） */
  hostId?: string;
  clientToken: string;
  /** v1：端到端对称密钥（base64url），只存本机浏览器 */
  key?: string;
  /** v2：配对时 pin 的宿主长期公钥（标准 base64） */
  hostPublicKeyB64?: string;
  /** 配对协议版本：1 = 静态密钥；2 = 握手式端到端加密 */
  v?: 1 | 2;
  hostName: string;
  platform: string;
  relay: string;
  pairedAt: number;
}

export interface PendingApproval {
  approvalId: string;
  taskId: string;
  actionType: string;
  summary: string;
  payload: {
    command?: string;
    filePath?: string;
    unifiedDiff?: string;
    plan?: { goalSummary?: string; nodes?: Array<{ id: string; title?: string; expertId?: string }> };
    round?: number;
    planId?: string;
    planFingerprint?: string;
    action?: "commit" | "merge" | "push" | "discard" | "integrate";
    repoId?: string;
    repoName?: string;
    repoPath?: string;
    botName?: string;
    message?: string;
    effects?: import("@myagent/protocol-sdk").GitOperationPlan["effects"];
    excludes?: import("@myagent/protocol-sdk").GitPlanExclusion[];
    details?: import("@myagent/protocol-sdk").GitOperationTargetPlan[];
    targets?: Array<{
      targetKey?: string;
      paths?: string[];
      worktreePath?: string;
      branch?: string;
      sourceBranch?: string;
      targetBranch?: string;
      remote?: string;
      remoteBranch?: string;
      targetProtected?: boolean;
      requiresSecondConfirm?: boolean;
    }>;
    excludesSummary?: string;
    expiresAt?: number;
    stale?: boolean;
  };
  createdAt: number;
}

export interface RemoteTask {
  id: string;
  title?: string | null;
  prompt: string;
  workspacePath: string;
  status: string;
  round?: number;
  isolation?: "local" | "worktree";
  branchName?: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface RemoteProject {
  path: string;
  name: string;
}

export interface TaskListSyncResult {
  snapshotId: string;
  unchanged?: true;
  rows?: RemoteTask[];
  rowHashes?: string[];
  delta?: { upserts: RemoteTask[]; removes: string[] };
  order?: string[];
  serverTime: number;
}

export interface RemoteSubscribeResult {
  streamToken: string;
  epoch: number;
  resumedFromSeq: number;
  headSeq: number;
  capabilities: string[];
}

export type RemoteConnectionState = "idle" | "connecting" | "handshaking" | "connected" | "failed";

export function loadPairings(): RemotePairing[] {
  try {
    const raw = localStorage.getItem(STORE_KEY);
    const list = raw ? (JSON.parse(raw) as RemotePairing[]) : [];
    return Array.isArray(list) ? list : [];
  } catch {
    return [];
  }
}

export function savePairing(pairing: RemotePairing) {
  const rest = loadPairings().filter((p) => p.pairingId !== pairing.pairingId);
  try {
    localStorage.setItem(STORE_KEY, JSON.stringify([pairing, ...rest]));
  } catch {
    /* 隐私模式写入失败：本次会话内仍可使用 */
  }
}

export function removePairing(pairingId: string) {
  try {
    localStorage.setItem(STORE_KEY, JSON.stringify(loadPairings().filter((p) => p.pairingId !== pairingId)));
  } catch {
    /* noop */
  }
}

/** 解析配对链接（或直接粘贴的链接文本）：v1 读 #k=，v2 读 #pk= */
export function parsePairingLink(input: string): { code: string; key?: string; hostPublicKeyB64?: string; relay: string } | null {
  const text = input.trim();
  if (!text) return null;
  try {
    const url = new URL(text);
    const code = url.searchParams.get("code") ?? "";
    const relay = url.searchParams.get("relay") ?? "";
    if (!code) return null;
    const pinned = /pk=([A-Za-z0-9_-]+)/.exec(url.hash)?.[1];
    if (pinned) {
      const raw = base64UrlToBytes(pinned);
      if (!raw || raw.length !== 32) return null;
      return { code, hostPublicKeyB64: bytesToBase64(raw), relay };
    }
    const key = /k=([A-Za-z0-9_-]+)/.exec(url.hash)?.[1] ?? "";
    if (!key) return null;
    return { code, key, relay };
  } catch {
    return null;
  }
}

function base64UrlToBytes(value: string): Uint8Array | null {
  try {
    const padded = value.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((value.length + 3) % 4);
    const binary = atob(padded);
    return Uint8Array.from(binary, (character) => character.charCodeAt(0));
  } catch {
    return null;
  }
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

/** 用同一云账号兑换配对码，拿到 clientToken；v2 还要核对中继回传的宿主公钥与链接 pin 的一致 */
export async function claimPairing(
  relay: string,
  accessToken: string,
  code: string,
  material: { key?: string; hostPublicKeyB64?: string },
  clientName: string
): Promise<RemotePairing> {
  const res = await fetch(`${relay.replace(/\/+$/, "")}/v1/remote/pairings/claim`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${accessToken}` },
    body: JSON.stringify({ code, clientName })
  });
  const json = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok) {
    const message = (json.error as { message?: string } | undefined)?.message;
    throw new Error(message ?? `配对失败（HTTP ${res.status}）`);
  }
  const data = json as {
    pairingId: string;
    hostId: string;
    hostName: string;
    platform: string;
    clientToken: string;
    hostPublicKeyB64?: string;
  };

  if (material.hostPublicKeyB64) {
    if (data.hostPublicKeyB64 !== material.hostPublicKeyB64) {
      throw new Error("中继回传的宿主公钥与配对链接不一致，已拒绝配对");
    }
    return {
      pairingId: data.pairingId,
      hostId: data.hostId,
      clientToken: data.clientToken,
      hostPublicKeyB64: material.hostPublicKeyB64,
      v: 2,
      hostName: data.hostName,
      platform: data.platform,
      relay,
      pairedAt: Date.now()
    };
  }
  if (!material.key) throw new Error("配对链接缺少端到端密钥材料");
  return {
    pairingId: data.pairingId,
    hostId: data.hostId,
    clientToken: data.clientToken,
    key: material.key,
    v: 1,
    hostName: data.hostName,
    platform: data.platform,
    relay,
    pairedAt: Date.now()
  };
}

// ---------- 端到端加解密 ----------

function toBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function fromBase64Url(value: string): Uint8Array<ArrayBuffer> {
  const padded = value.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((value.length + 3) % 4);
  const binary = atob(padded);
  const bytes = new Uint8Array(new ArrayBuffer(binary.length));
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

async function importKey(raw: string): Promise<CryptoKey> {
  return crypto.subtle.importKey("raw", fromBase64Url(raw), { name: "AES-GCM" }, false, ["encrypt", "decrypt"]);
}

interface CipherFrame {
  v?: number;
  iv?: string;
  ct?: string;
  f?: string;
  sys?: string;
  online?: boolean;
  message?: string;
  type?: string;
  reason?: string;
  code?: number;
}

const HANDSHAKE_TIMEOUT_MS = 10_000;

export class RemoteEngineClient {
  private ws: WebSocket | null = null;
  private key: CryptoKey | null = null;
  private session: import("./remote-e2ee").ClientSession | null = null;
  private pairing: RemotePairing | null = null;
  private authenticated = false;
  private peerOnline = false;
  private manualClose = false;
  private reconnectAttempts = 0;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private hostCapabilities: string[] = [];
  private handshakeTimer: ReturnType<typeof setTimeout> | null = null;
  private pending = new Map<string, { resolve: (v: unknown) => void; reject: (e: Error) => void; timer: ReturnType<typeof setTimeout> }>();
  private eventListeners = new Set<(event: Record<string, unknown>) => void>();
  private peerListeners = new Set<(online: boolean) => void>();
  private stateListeners = new Set<(state: RemoteConnectionState, message?: string) => void>();

  public onEvent(listener: (event: Record<string, unknown>) => void): () => void {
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
    if (this.ws?.readyState !== WebSocket.OPEN) return false;
    return this.protocol === 2 ? this.authenticated : true;
  }

  public get protocol(): 1 | 2 {
    return this.pairing?.v === 2 && this.pairing.hostPublicKeyB64 ? 2 : 1;
  }

  public get capabilities(): string[] {
    return this.hostCapabilities;
  }

  public async connect(pairing: RemotePairing): Promise<void> {
    this.disconnect();
    this.manualClose = false;
    this.reconnectAttempts = 0;
    this.pairing = pairing;
    if (this.protocol === 2) {
      this.key = null;
    } else {
      if (!pairing.key) throw new Error("旧版配对缺少端到端密钥，请重新配对");
      this.key = await importKey(pairing.key);
    }
    await this.openSocket(pairing);
  }

  private async openSocket(pairing: RemotePairing): Promise<void> {
    this.emitState("connecting");

    const url = `${pairing.relay.replace(/^http/, "ws").replace(/\/+$/, "")}/v1/remote/ws?role=client&token=${encodeURIComponent(pairing.clientToken)}&protocol=${this.protocol}`;
    const ws = new WebSocket(url);
    this.ws = ws;
    await new Promise<void>((resolve, reject) => {
      const onOpen = () => {
        ws.removeEventListener("error", onError);
        resolve();
      };
      const onError = () => {
        ws.removeEventListener("open", onOpen);
        reject(new Error("连接中继失败"));
      };
      ws.addEventListener("open", onOpen);
      ws.addEventListener("error", onError);
    });

    if (this.ws !== ws) return; // 已被 disconnect 取代
    this.reconnectAttempts = 0;

    ws.addEventListener("message", (ev) => void this.onFrame(String(ev.data)));
    ws.addEventListener("close", (ev) => {
      if (this.ws !== ws) return;
      this.clearHandshakeTimer();
      this.peerOnline = false;
      for (const listener of this.peerListeners) listener(false);
      for (const [, entry] of this.pending) {
        clearTimeout(entry.timer);
        entry.reject(new Error("连接已断开"));
      }
      this.pending.clear();
      this.session = null;
      this.authenticated = false;
      this.hostCapabilities = [];
      // 4001/4401/4402 表示配对被撤销或凭证/版本非法，不自动重连；其余网络抖动按指数退避重连
      if (!this.manualClose && ev.code !== 4001 && ev.code !== 4401 && ev.code !== 4402) {
        this.scheduleReconnect();
      }
    });

    // v2 协议等待中继下发 {"sys":"peer","online":true} 后再发起 e2ee_hello，
    // 避免桌面宿主离线时在 10s 后误判握手超时并断开监听。
    if (this.protocol === 1) {
      this.emitState("connected");
    }
  }

  private scheduleReconnect() {
    if (this.manualClose || this.reconnectTimer || !this.pairing) return;
    const delay = Math.min(1000 * 2 ** this.reconnectAttempts, 30_000);
    this.reconnectAttempts += 1;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (this.manualClose || !this.pairing) return;
      void this.openSocket(this.pairing).catch(() => {
        this.scheduleReconnect();
      });
    }, delay);
  }

  private async startV2Handshake(): Promise<void> {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN || !this.pairing?.hostPublicKeyB64) return;
    this.clearHandshakeTimer();
    const { ClientSession } = await import("./remote-e2ee");
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN || !this.peerOnline) return;
    this.session = ClientSession.create({
      pinnedHostPublicKeyB64: this.pairing.hostPublicKeyB64,
      transport: "relay",
      relayHostId: this.pairing.hostId
    });
    this.authenticated = false;
    this.emitState("handshaking");
    this.handshakeTimer = setTimeout(() => {
      this.handshakeTimer = null;
      this.fail("端到端握手超时");
    }, HANDSHAKE_TIMEOUT_MS);
    this.ws.send(JSON.stringify(this.session.hello));
  }

  public disconnect() {
    this.manualClose = true;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.clearHandshakeTimer();
    if (this.ws) {
      this.ws.close();
      this.ws = null;
    }
    this.key = null;
    this.session = null;
    this.authenticated = false;
    this.peerOnline = false;
    this.hostCapabilities = [];
    for (const [, entry] of this.pending) {
      clearTimeout(entry.timer);
      entry.reject(new Error("连接已断开"));
    }
    this.pending.clear();
  }

  private clearHandshakeTimer() {
    if (this.handshakeTimer) {
      clearTimeout(this.handshakeTimer);
      this.handshakeTimer = null;
    }
  }

  private fail(message: string) {
    this.clearHandshakeTimer();
    this.emitState("failed", message);
    try {
      this.ws?.close();
    } catch {
      /* 忽略 */
    }
  }

  private emitState(state: RemoteConnectionState, message?: string) {
    for (const listener of this.stateListeners) listener(state, message);
  }

  private async onFrame(raw: string) {
    let frame: CipherFrame;
    try {
      frame = JSON.parse(raw) as CipherFrame;
    } catch {
      return;
    }
    if (frame.sys) {
      if (frame.sys === "peer") {
        const online = Boolean(frame.online);
        this.peerOnline = online;
        if (this.protocol === 2) {
          if (online) {
            void this.startV2Handshake();
          } else {
            this.clearHandshakeTimer();
            this.session = null;
            this.authenticated = false;
            this.hostCapabilities = [];
            for (const [, entry] of this.pending) {
              clearTimeout(entry.timer);
              entry.reject(new Error("桌面端已离线，指令可转入云端离线队列"));
            }
            this.pending.clear();
          }
        }
        for (const listener of this.peerListeners) listener(online);
      } else if (frame.sys === "offline_command_updated") {
        for (const listener of this.eventListeners) listener(frame as unknown as Record<string, unknown>);
      } else if (frame.sys === "error") {
        this.fail(frame.message ?? "远程操作凭证无效或配对已撤销");
      }
      return;
    }
    if (frame.type === "e2ee_reject") {
      const code = typeof frame.code === "number" ? `，错误码 ${frame.code}` : "";
      this.fail(`宿主拒绝握手（${frame.reason ?? "unknown"}${code}）`);
      return;
    }

    if (this.protocol === 2) {
      await this.onV2Frame(frame);
      return;
    }

    if (!this.key || !frame.iv || !frame.ct) return;
    let plaintext: string;
    try {
      const plain = await crypto.subtle.decrypt(
        { name: "AES-GCM", iv: fromBase64Url(frame.iv) },
        this.key,
        fromBase64Url(frame.ct)
      );
      plaintext = new TextDecoder().decode(plain);
    } catch {
      return;
    }
    this.handlePlaintext(plaintext);
  }

  private async onV2Frame(frame: CipherFrame) {
    const session = this.session;
    if (!session) return;
    const e2ee = await import("./remote-e2ee");

    if (frame.type === "e2ee_ready") {
      const result = session.acceptReady(frame);
      if (!result.ok) {
        this.fail(`握手校验失败（${result.reason}）`);
        return;
      }
      this.hostCapabilities = result.capabilities;
      const auth = await session.sealAuth(this.pairing?.pairingId ?? "");
      if (!auth) {
        this.fail("握手状态异常");
        return;
      }
      this.ws?.send(e2ee.frameEnvelope(auth));
      return;
    }

    const bytes = e2ee.parseFrameEnvelope(frame);
    if (!bytes) return;
    const plaintext = await session.open(bytes, "text");
    if (!plaintext) {
      this.fail("帧校验失败（重放或会话错位）");
      return;
    }
    if (!this.authenticated) {
      if (!session.acceptAuthenticated(plaintext)) {
        this.fail("宿主鉴权回包与本会话不匹配");
        return;
      }
      this.authenticated = true;
      this.clearHandshakeTimer();
      this.emitState("connected");
      return;
    }
    this.handlePlaintext(new TextDecoder().decode(plaintext));
  }

  private handlePlaintext(plaintext: string) {
    let msg: { id?: string | number; method?: string; params?: Record<string, unknown>; result?: unknown; error?: { message?: string } };
    try {
      msg = JSON.parse(plaintext);
    } catch {
      return;
    }
    if (msg.id !== undefined && this.pending.has(String(msg.id))) {
      const entry = this.pending.get(String(msg.id))!;
      this.pending.delete(String(msg.id));
      clearTimeout(entry.timer);
      if (msg.error) entry.reject(RpcError.from(msg.error));
      else entry.resolve(msg.result);
      return;
    }
    if (msg.method === "daemon.event" && msg.params) {
      for (const listener of this.eventListeners) listener(msg.params);
    }
  }

  public async request<T>(method: string, params: Record<string, unknown> = {}): Promise<T> {
    params = commandParams(method, params, () => crypto.randomUUID());
    const requestId = typeof params.requestId === "string" ? params.requestId : undefined;
    const ws = this.ws;
    if (!ws || ws.readyState !== WebSocket.OPEN || !this.connected) {
      return Promise.reject(RpcError.transport("尚未连接到桌面端", requestId, false));
    }
    const id = crypto.randomUUID();
    const plaintext = JSON.stringify({ jsonrpc: "2.0", id, method, params });
    let payload: string;
    try {
      if (this.protocol === 2) {
        const session = this.session;
        const frame = session ? await session.seal(new TextEncoder().encode(plaintext), "text") : null;
        if (!frame) return Promise.reject(RpcError.transport("握手尚未完成", requestId, false));
        const { frameEnvelope } = await import("./remote-e2ee");
        payload = frameEnvelope(frame);
      } else {
        const key = this.key;
        if (!key) return Promise.reject(RpcError.transport("配对密钥缺失", requestId, false));
        const iv = crypto.getRandomValues(new Uint8Array(12));
        const ct = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, new TextEncoder().encode(plaintext));
        payload = JSON.stringify({ v: 1, iv: toBase64Url(iv), ct: toBase64Url(new Uint8Array(ct)) });
      }
    } catch (error) {
      throw RpcError.transport(String(error), requestId, false);
    }
    if (ws !== this.ws || !this.connected) throw RpcError.transport("连接已切换", requestId, false);
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(RpcError.transport(`${method} 超时`, requestId));
      }, remoteRequestTimeout(method, 60_000));
      this.pending.set(id, { resolve: resolve as (v: unknown) => void, reject, timer });
      try { ws.send(payload); } catch (error) {
        this.pending.delete(id);
        clearTimeout(timer);
        reject(RpcError.transport(String(error), requestId, false));
      }
    });
  }
}
