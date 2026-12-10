import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { WebSocket } from "ws";
import type { RemotePairResult, RemotePairing, RemotePairingView, RemoteStatus } from "@myagent/protocol-sdk";
import { daemonConfig } from "../config.js";
import { cloudSession } from "./cloud-session.js";
import { engineSettings } from "./settings.js";

/**
 * 远程操作（设置页「连接 → 远程操作」）：让手机 / 另一台电脑经云中继操作本机引擎。
 *
 * - 宿主向中继注册（hostToken 落 ~/.myagent/remote.json，0600），生成一次性限时配对码；
 * - 端到端密钥由本机生成，只出现在配对链接的 # 片段里，中继拿不到；两端帧全部 AES-256-GCM 加密；
 * - 远端帧解密后喂进与本地客户端完全相同的 RPC 分发（DaemonControlHub.attachClient），
 *   事件与审批原样加密回推；
 * - 远端能做什么由设置页「同步范围」决定：白名单方法 + 是否允许下发任务 / 处理审批 / 限定工作区。
 */

const STORE_FILE = path.join(daemonConfig.homeDir, "remote.json");

/** 远端可读的方法（只读，不改变本机状态） */
const READ_ONLY_METHODS = new Set([
  "system.ping",
  "system.diagnostics",
  "task.list",
  "task.events",
  "approval.list",
  "job.list",
  "job.output",
  "project.list",
  "experts.list",
  "models.snapshot",
  "chat.sessions",
  "chat.history",
  "usage.stats",
  "account.overview",
  "worktree.diff",
  "worktree.list",
  "git.status",
  "git.diff",
  "remote.status"
]);

/** 需要「允许下发任务」开关放行的方法 */
const DISPATCH_METHODS = new Set(["task.start", "task.followUp", "task.enqueue", "chat.send"]);

/** 需要「允许处理审批」开关放行的方法 */
const APPROVAL_METHODS = new Set(["approval.resolve"]);

/** 停止类操作始终放行（让远端能把跑偏的任务停下来） */
const ALWAYS_ALLOWED_METHODS = new Set(["task.cancel", "chat.cancel"]);

interface StoredPairing {
  /** 端到端密钥（base64url），只存本机 */
  key: string;
  createdAt: number;
  expiresAt: number;
  clientName: string;
  pairedAt: number | null;
  revoked: boolean;
}

interface RemoteStore {
  hostId: string | null;
  hostToken: string | null;
  deviceName: string;
  /** 注册宿主时的云账号（邮箱）；换号后旧注册与配对全部作废 */
  account: string | null;
  pairings: Record<string, StoredPairing>;
}

/** 中继帧：sys = 中继自己的控制帧；其余为端到端密文 */
interface RelayFrame {
  sys?: string;
  online?: boolean;
  message?: string;
  v?: number;
  iv?: string;
  ct?: string;
}

function seal(key: Buffer, plaintext: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const body = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  // 密文与 auth tag 拼在一起：与浏览器 WebCrypto AES-GCM 的输出布局一致
  const ct = Buffer.concat([body, cipher.getAuthTag()]);
  return JSON.stringify({ v: 1, iv: iv.toString("base64url"), ct: ct.toString("base64url") });
}

function open(key: Buffer, frame: RelayFrame): string {
  if (!frame.iv || !frame.ct) throw new Error("密文帧缺少 iv / ct");
  const iv = Buffer.from(frame.iv, "base64url");
  const raw = Buffer.from(frame.ct, "base64url");
  if (raw.length < 16) throw new Error("密文帧长度非法");
  const body = raw.subarray(0, raw.length - 16);
  const tag = raw.subarray(raw.length - 16);
  const decipher = createDecipheriv("aes-256-gcm", key, iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(body), decipher.final()]).toString("utf8");
}

/** 与 stdio 虚拟客户端同形：只实现 hub 用到的那部分 WebSocket 成员 */
class RemoteVirtualClient {
  public readyState: number = WebSocket.OPEN;
  private messageHandlers: ((raw: unknown) => void)[] = [];
  private closeHandlers: (() => void)[] = [];

  constructor(private emit: (data: string) => void) {}

  public send(data: string) {
    this.emit(data);
  }

  public on(event: "message" | "close", handler: (arg?: unknown) => void) {
    if (event === "message") this.messageHandlers.push(handler as (raw: unknown) => void);
    else this.closeHandlers.push(handler as () => void);
  }

  public deliver(line: string) {
    for (const handler of this.messageHandlers) handler(line);
  }

  public disconnect() {
    if (this.readyState === WebSocket.CLOSED) return;
    this.readyState = WebSocket.CLOSED;
    for (const handler of this.closeHandlers) handler();
    this.closeHandlers = [];
  }
}

interface PairingLink {
  ws: WebSocket | null;
  key: Buffer;
  client: RemoteVirtualClient | null;
  peerOnline: boolean;
  retryTimer: NodeJS.Timeout | null;
  retries: number;
}

export interface RemoteHubLike {
  attachClient(client: WebSocket, opts?: { trusted?: boolean; remoteAddress?: string }): void;
}

class RemoteManager {
  private store: RemoteStore;
  private links = new Map<string, PairingLink>();
  private hub: RemoteHubLike | null = null;
  private connected = false;
  private lastError: string | null = null;
  private starting = false;

  constructor() {
    this.store = this.readStore();
    engineSettings.onChange((settings) => {
      if (settings.remote.enabled) void this.start();
      else this.stop();
    });
  }

  /** 由 index.ts 在创建 hub 后注入；注入后才允许连中继（远端帧需要 hub 承接） */
  public attachHub(hub: RemoteHubLike) {
    this.hub = hub;
    if (engineSettings.get().remote.enabled) void this.start();
  }

  // ---------- 落盘状态 ----------

  private readStore(): RemoteStore {
    const fallback: RemoteStore = { hostId: null, hostToken: null, deviceName: os.hostname(), account: null, pairings: {} };
    try {
      const parsed = JSON.parse(fs.readFileSync(STORE_FILE, "utf8")) as Partial<RemoteStore>;
      return {
        hostId: typeof parsed.hostId === "string" ? parsed.hostId : null,
        hostToken: typeof parsed.hostToken === "string" ? parsed.hostToken : null,
        deviceName: typeof parsed.deviceName === "string" && parsed.deviceName ? parsed.deviceName : os.hostname(),
        account: typeof parsed.account === "string" ? parsed.account : null,
        pairings: parsed.pairings && typeof parsed.pairings === "object" ? parsed.pairings : {}
      };
    } catch {
      return fallback;
    }
  }

  private writeStore() {
    try {
      fs.mkdirSync(path.dirname(STORE_FILE), { recursive: true });
      fs.writeFileSync(STORE_FILE, JSON.stringify(this.store, null, 2), { encoding: "utf8", mode: 0o600 });
    } catch (err) {
      this.lastError = `远程操作状态落盘失败: ${String(err)}`;
    }
  }

  // ---------- 中继 REST ----------

  private async relayFetch<T>(path: string, init: { method?: string; body?: unknown } = {}): Promise<T> {
    const token = await cloudSession.getAccessToken();
    const base = cloudSession.getCloudUrl();
    if (!token || !base) throw new Error("尚未登录云账号，远程操作需要云中继鉴权");
    const res = await fetch(`${base}${path}`, {
      method: init.method ?? "GET",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
      body: init.body === undefined ? undefined : JSON.stringify(init.body),
      signal: AbortSignal.timeout(15_000)
    });
    const json = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    if (!res.ok) {
      const message = (json.error as { message?: string } | undefined)?.message;
      throw new Error(message ?? `中继请求失败（HTTP ${res.status}）`);
    }
    return json as T;
  }

  private async ensureHostRegistered(): Promise<void> {
    if (this.store.hostId && this.store.hostToken) return;
    const result = await this.relayFetch<{ hostId: string; hostToken: string }>("/v1/remote/hosts", {
      method: "POST",
      body: { deviceName: this.store.deviceName, platform: `${os.platform()} ${os.arch()}` }
    });
    this.store.hostId = result.hostId;
    this.store.hostToken = result.hostToken;
    this.writeStore();
  }

  /**
   * 云账号变了（换号 / 退出后重新登录）：旧账号下的宿主注册与配对在中继侧已无意义，
   * 继续用只会收到「凭证无效」，因此整体作废并按新账号重新注册。
   */
  private syncAccount(): boolean {
    const cloud = cloudSession.status();
    if (!cloud.linked) return false;
    const email = cloud.email ?? "";
    if (!email) return false;
    if (this.store.account && this.store.account !== email) {
      this.stop();
      this.store = { ...this.store, hostId: null, hostToken: null, account: email, pairings: {} };
      this.writeStore();
      console.log(`[Remote] 云账号已切换为 ${email}，旧配对已作废`);
    } else if (!this.store.account) {
      this.store.account = email;
      this.writeStore();
    }
    return true;
  }

  // ---------- 生命周期 ----------

  public async start(): Promise<void> {
    if (this.starting) return;
    if (!this.hub) return;
    this.starting = true;
    try {
      this.lastError = null;
      if (!this.syncAccount()) {
        this.lastError = "尚未登录云账号：远程操作需要云中继做账号鉴权与密文转发";
        return;
      }
      await this.ensureHostRegistered();
      for (const [pairingId, pairing] of Object.entries(this.store.pairings)) {
        if (!pairing.revoked) this.connectPairing(pairingId, pairing);
      }
    } catch (err) {
      this.lastError = err instanceof Error ? err.message : String(err);
      console.error(`[Remote] 启动失败: ${this.lastError}`);
    } finally {
      this.starting = false;
    }
  }

  /** 云会话变化（登录 / 换号 / 退出）：按当前开关重连，账号变了会作废旧配对 */
  public async handleCloudSessionChanged(): Promise<void> {
    if (!engineSettings.get().remote.enabled) return;
    this.stop();
    await this.start();
  }

  public stop(): void {
    for (const link of this.links.values()) this.closeLink(link);
    this.links.clear();
    this.connected = false;
  }

  private closeLink(link: PairingLink) {
    if (link.retryTimer) clearTimeout(link.retryTimer);
    link.retryTimer = null;
    link.client?.disconnect();
    link.client = null;
    link.peerOnline = false;
    if (link.ws) {
      try {
        link.ws.removeAllListeners();
        link.ws.close();
      } catch {
        /* 关闭失败不影响本地状态 */
      }
      link.ws = null;
    }
  }

  // ---------- WebSocket 链路 ----------

  private connectPairing(pairingId: string, pairing: StoredPairing) {
    const existing = this.links.get(pairingId);
    if (existing?.ws && existing.ws.readyState === WebSocket.OPEN) return;
    const hostToken = this.store.hostToken;
    const base = cloudSession.getCloudUrl();
    if (!hostToken || !base) return;

    const key = Buffer.from(pairing.key, "base64url");
    const link: PairingLink = existing ?? { ws: null, key, client: null, peerOnline: false, retryTimer: null, retries: 0 };
    link.key = key;
    this.links.set(pairingId, link);

    const url = `${base.replace(/^http/, "ws")}/v1/remote/ws?role=host&pairingId=${encodeURIComponent(pairingId)}&token=${encodeURIComponent(hostToken)}`;
    let ws: WebSocket;
    try {
      ws = new WebSocket(url);
    } catch (err) {
      this.lastError = `连接中继失败: ${String(err)}`;
      this.scheduleReconnect(pairingId, link);
      return;
    }
    link.ws = ws;

    ws.on("open", () => {
      link.retries = 0;
      this.connected = true;
      this.lastError = null;
    });

    ws.on("message", (raw) => {
      let frame: RelayFrame;
      try {
        frame = JSON.parse(raw.toString()) as RelayFrame;
      } catch {
        return;
      }
      if (frame.sys) {
        this.handleControlFrame(pairingId, link, frame);
        return;
      }
      this.handleClientFrame(pairingId, link, frame);
    });

    ws.on("close", () => {
      if (link.ws !== ws) return;
      link.ws = null;
      link.client?.disconnect();
      link.client = null;
      link.peerOnline = false;
      this.connected = [...this.links.values()].some((l) => l.ws?.readyState === WebSocket.OPEN);
      if (engineSettings.get().remote.enabled) this.scheduleReconnect(pairingId, link);
    });

    ws.on("error", (err) => {
      this.lastError = `中继连接异常: ${err.message}`;
    });
  }

  private scheduleReconnect(pairingId: string, link: PairingLink) {
    if (link.retryTimer) return;
    const delay = Math.min(2000 * 2 ** link.retries, 30_000);
    link.retries += 1;
    link.retryTimer = setTimeout(() => {
      link.retryTimer = null;
      const pairing = this.store.pairings[pairingId];
      if (!pairing || pairing.revoked || !engineSettings.get().remote.enabled) return;
      this.connectPairing(pairingId, pairing);
    }, delay);
  }

  private handleControlFrame(pairingId: string, link: PairingLink, frame: RelayFrame) {
    if (frame.sys === "error") {
      this.lastError = frame.message ?? "中继拒绝了本次连接";
      return;
    }
    if (frame.sys !== "peer") return;
    if (frame.online) {
      if (link.client) return;
      const client = new RemoteVirtualClient((data) => {
        if (link.ws?.readyState === WebSocket.OPEN) link.ws.send(seal(link.key, data));
      });
      link.client = client;
      link.peerOnline = true;
      console.log(`[Remote] 远端已接入（配对 ${pairingId}）`);
      this.hub?.attachClient(client as unknown as WebSocket, { trusted: true, remoteAddress: "remote" });
    } else {
      link.client?.disconnect();
      link.client = null;
      link.peerOnline = false;
      console.log(`[Remote] 远端已断开（配对 ${pairingId}）`);
    }
  }

  private handleClientFrame(pairingId: string, link: PairingLink, frame: RelayFrame) {
    if (!link.client) return;
    let plaintext: string;
    try {
      plaintext = open(link.key, frame);
    } catch (err) {
      console.error(`[Remote] 配对 ${pairingId} 的帧解密失败（密钥不匹配或被篡改）: ${String(err)}`);
      return;
    }
    let request: { id?: string | number; method?: string; params?: Record<string, unknown> };
    try {
      request = JSON.parse(plaintext) as typeof request;
    } catch {
      return;
    }
    const denial = this.checkScope(request.method ?? "", request.params ?? {});
    if (denial) {
      link.client.send(
        JSON.stringify({ jsonrpc: "2.0", id: request.id ?? null, error: { code: -32001, message: denial } })
      );
      return;
    }
    link.client.deliver(plaintext);
  }

  /** 同步范围校验：返回拒绝原因，放行则返回 null */
  private checkScope(method: string, params: Record<string, unknown>): string | null {
    const scope = engineSettings.get().remote;
    if (ALWAYS_ALLOWED_METHODS.has(method) || READ_ONLY_METHODS.has(method)) return null;
    if (APPROVAL_METHODS.has(method)) {
      return scope.allowApprovals ? null : "桌面端未开放远程审批：审批只能在桌面端处理";
    }
    if (DISPATCH_METHODS.has(method)) {
      if (!scope.allowDispatch) return "桌面端未开放远程下发任务";
      if (scope.allowedProjects.length > 0 && method === "task.start") {
        const workspace = path.resolve(String(params.workspace ?? "").trim() || os.homedir());
        const allowed = scope.allowedProjects.some((p) => {
          const root = path.resolve(p);
          return workspace === root || workspace.startsWith(root + path.sep);
        });
        if (!allowed) return `工作区不在远程开放范围内: ${workspace}`;
      }
      return null;
    }
    return `远程操作未开放该能力: ${method}`;
  }

  // ---------- 对外 RPC ----------

  public async pair(): Promise<RemotePairResult> {
    if (!engineSettings.get().remote.enabled) throw new Error("请先打开远程操作开关");
    if (!this.syncAccount()) throw new Error("尚未登录云账号：远程操作需要云中继做账号鉴权与密文转发");
    await this.ensureHostRegistered();
    const created = await this.relayFetch<{ pairingId: string; code: string; expiresAt: number }>("/v1/remote/pairings", {
      method: "POST",
      body: { hostToken: this.store.hostToken }
    });
    const key = randomBytes(32).toString("base64url");
    const pairing: StoredPairing = {
      key,
      createdAt: Date.now(),
      expiresAt: created.expiresAt,
      clientName: "",
      pairedAt: null,
      revoked: false
    };
    this.store.pairings[created.pairingId] = pairing;
    this.writeStore();
    this.connectPairing(created.pairingId, pairing);
    // 端到端密钥放在 # 片段：浏览器不会把它发给中继
    const url = `${cloudSession.getCloudUrl()}/v1/remote/pair?code=${encodeURIComponent(created.code)}#k=${key}`;
    return { pairingId: created.pairingId, code: created.code, expiresAt: created.expiresAt, url };
  }

  public async revoke(pairingId: string): Promise<{ revoked: boolean }> {
    const local = this.store.pairings[pairingId];
    const link = this.links.get(pairingId);
    if (link) {
      this.closeLink(link);
      this.links.delete(pairingId);
    }
    if (local) {
      delete this.store.pairings[pairingId];
      this.writeStore();
    }
    try {
      return await this.relayFetch<{ revoked: boolean }>(`/v1/remote/pairings/${encodeURIComponent(pairingId)}`, {
        method: "DELETE"
      });
    } catch (err) {
      // 中继侧撤销失败不影响本机：本地密钥已删，链路已断
      console.error(`[Remote] 中继侧撤销配对失败: ${String(err)}`);
      return { revoked: Boolean(local) };
    }
  }

  public async status(): Promise<RemoteStatus> {
    const cloud = cloudSession.status();

    // 中继侧元数据（客户端名称 / 是否已兑换 / 是否被撤销）按需刷新
    if (cloud.linked && this.store.hostToken) {
      try {
        const remote = await this.relayFetch<{ pairings: RemotePairing[] }>("/v1/remote/pairings");
        const byId = new Map(remote.pairings.map((p) => [p.id, p]));
        let dirty = false;
        for (const [id, stored] of Object.entries(this.store.pairings)) {
          const meta = byId.get(id);
          if (meta?.revoked) {
            delete this.store.pairings[id];
            const link = this.links.get(id);
            if (link) {
              this.closeLink(link);
              this.links.delete(id);
            }
            dirty = true;
            continue;
          }
          if (!meta) continue;
          const clientName = meta.clientName || stored.clientName;
          if (stored.clientName !== clientName || stored.pairedAt !== meta.pairedAt) {
            stored.clientName = clientName;
            stored.pairedAt = meta.pairedAt;
            dirty = true;
          }
        }
        if (dirty) this.writeStore();
      } catch (err) {
        // 状态刷新失败不阻断设置页：本地链路信息仍然有效
        this.lastError = err instanceof Error ? err.message : String(err);
      }
    }

    const pairings: RemotePairingView[] = Object.entries(this.store.pairings).map(([id, pairing]) => ({
      id,
      clientName: pairing.clientName,
      createdAt: pairing.createdAt,
      pairedAt: pairing.pairedAt,
      expiresAt: pairing.expiresAt,
      revoked: pairing.revoked,
      online: Boolean(this.links.get(id)?.peerOnline)
    }));

    return {
      enabled: engineSettings.get().remote.enabled,
      cloudLinked: cloud.linked,
      cloudUrl: cloud.cloudUrl,
      hostId: this.store.hostId,
      deviceName: this.store.deviceName,
      connected: this.connected,
      lastError: this.lastError,
      pairings
    };
  }
}

export const remoteManager = new RemoteManager();
