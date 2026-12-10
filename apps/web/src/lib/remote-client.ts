/**
 * 远控客户端（手机 / 另一台电脑）：经云中继与桌面宿主端到端加密通信。
 *
 * - 配对链接里的 # 片段是端到端密钥，浏览器不会把它发给中继；
 * - 每一帧都是 AES-256-GCM 密文（WebCrypto），中继只做转发；
 * - 解密后的内容就是桌面端本机引擎的 JSON-RPC：请求 / 响应 / daemon.event。
 */

const STORE_KEY = "myagent.remote.pairings";

export interface RemotePairing {
  pairingId: string;
  clientToken: string;
  /** 端到端密钥（base64url），只存本机浏览器 */
  key: string;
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
  payload: { command?: string; filePath?: string };
  createdAt: number;
}

export interface RemoteTask {
  id: string;
  prompt: string;
  workspacePath: string;
  status: string;
  createdAt: number;
  updatedAt: number;
}

export interface RemoteProject {
  path: string;
  name: string;
}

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

/** 解析配对链接（或直接粘贴的链接文本）：返回配对码 + 密钥 + 中继地址 */
export function parsePairingLink(input: string): { code: string; key: string; relay: string } | null {
  const text = input.trim();
  if (!text) return null;
  try {
    const url = new URL(text);
    const code = url.searchParams.get("code") ?? "";
    const key = /k=([A-Za-z0-9_-]+)/.exec(url.hash)?.[1] ?? "";
    const relay = url.searchParams.get("relay") ?? "";
    if (!code || !key) return null;
    return { code, key, relay };
  } catch {
    return null;
  }
}

/** 用同一云账号兑换配对码，拿到 clientToken */
export async function claimPairing(
  relay: string,
  accessToken: string,
  code: string,
  key: string,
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
  const data = json as { pairingId: string; hostName: string; platform: string; clientToken: string };
  return {
    pairingId: data.pairingId,
    clientToken: data.clientToken,
    key,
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
  sys?: string;
  online?: boolean;
  message?: string;
}

export class RemoteEngineClient {
  private ws: WebSocket | null = null;
  private key: CryptoKey | null = null;
  private pending = new Map<string, { resolve: (v: unknown) => void; reject: (e: Error) => void; timer: ReturnType<typeof setTimeout> }>();
  private eventListeners = new Set<(event: Record<string, unknown>) => void>();
  private peerListeners = new Set<(online: boolean) => void>();

  public onEvent(listener: (event: Record<string, unknown>) => void): () => void {
    this.eventListeners.add(listener);
    return () => this.eventListeners.delete(listener);
  }

  /** 桌面宿主上下线（中继控制帧） */
  public onPeer(listener: (online: boolean) => void): () => void {
    this.peerListeners.add(listener);
    return () => this.peerListeners.delete(listener);
  }

  public get connected(): boolean {
    return this.ws?.readyState === WebSocket.OPEN;
  }

  public async connect(pairing: RemotePairing): Promise<void> {
    this.disconnect();
    this.key = await importKey(pairing.key);
    const url = `${pairing.relay.replace(/^http/, "ws").replace(/\/+$/, "")}/v1/remote/ws?role=client&token=${encodeURIComponent(pairing.clientToken)}`;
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

    ws.addEventListener("message", (ev) => void this.onFrame(String(ev.data)));
    ws.addEventListener("close", () => {
      for (const listener of this.peerListeners) listener(false);
      for (const [, entry] of this.pending) {
        clearTimeout(entry.timer);
        entry.reject(new Error("连接已断开"));
      }
      this.pending.clear();
    });
  }

  public disconnect() {
    if (this.ws) {
      this.ws.close();
      this.ws = null;
    }
    this.key = null;
  }

  private async onFrame(raw: string) {
    let frame: CipherFrame;
    try {
      frame = JSON.parse(raw) as CipherFrame;
    } catch {
      return;
    }
    if (frame.sys) {
      if (frame.sys === "peer") for (const listener of this.peerListeners) listener(Boolean(frame.online));
      else if (frame.sys === "error") for (const listener of this.peerListeners) listener(false);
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
      if (msg.error) entry.reject(new Error(msg.error.message ?? "引擎调用失败"));
      else entry.resolve(msg.result);
      return;
    }
    if (msg.method === "daemon.event" && msg.params) {
      for (const listener of this.eventListeners) listener(msg.params);
    }
  }

  public request<T>(method: string, params: Record<string, unknown> = {}): Promise<T> {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN || !this.key) {
      return Promise.reject(new Error("尚未连接到桌面端"));
    }
    const id = crypto.randomUUID();
    const key = this.key;
    const ws = this.ws;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`${method} 超时`));
      }, 60_000);
      this.pending.set(id, { resolve: resolve as (v: unknown) => void, reject, timer });
      const iv = crypto.getRandomValues(new Uint8Array(12));
      void crypto.subtle
        .encrypt({ name: "AES-GCM", iv }, key, new TextEncoder().encode(JSON.stringify({ jsonrpc: "2.0", id, method, params })))
        .then((ct) => {
          ws.send(JSON.stringify({ v: 1, iv: toBase64Url(iv), ct: toBase64Url(new Uint8Array(ct)) }));
        })
        .catch((err) => {
          this.pending.delete(id);
          clearTimeout(timer);
          reject(err instanceof Error ? err : new Error(String(err)));
        });
    });
  }
}
