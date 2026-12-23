import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { WebSocket } from "ws";
import {
  REMOTE_ERRORS,
  REMOTE_MIN_CLIENT_PROTOCOL_VERSION,
  REMOTE_PROTOCOL_VERSION,
  remoteE2eeRejectCode,
  type OfflineCommandView,
  type RemoteCreatePairingResult,
  type RemotePairing,
  type RemotePairingView,
  type RemotePairResult,
  type RemoteStatus,
  type RemoteE2eeRejectReason
} from "@myagent/protocol-sdk";
import { hostCapabilities } from "./remote-capabilities.js";
import { daemonConfig } from "../config.js";
import { daemonDb, type TaskRow } from "../db/sqlite.js";
import { cloudSession } from "./cloud-session.js";
import { engineSettings } from "./settings.js";
import {
  HostSession,
  frameEnvelope,
  loadOrCreateHostKey,
  openOfflineCommand,
  parseFrameEnvelope,
  readHostKeyFingerprint
} from "./remote-e2ee.js";
import { pushManager } from "./push.js";

/**
 * 远程操作（设置页「连接 → 远程操作」）：让手机 / 另一台电脑经云中继操作本机引擎。
 *
 * - 宿主向中继注册（hostToken 落 ~/.myagent/remote.json，0600），生成一次性限时配对码；
 * - 端到端密钥材料只出现在配对链接的 # 片段里，中继拿不到：
 *   v1 = 静态对称密钥（#k=，旧客户端）；v2 = 宿主长期 X25519 公钥（#pk=），每次连接再做握手派生会话密钥；
 * - 远端帧解密后喂进与本地客户端完全相同的 RPC 分发（DaemonControlHub.attachClient），
 *   事件与审批原样加密回推；
 * - 远端能做什么由设置页「同步范围」决定：白名单方法 + 是否允许下发任务 / 处理审批 / 限定工作区。
 */

const STORE_FILE = path.join(daemonConfig.homeDir, "remote.json");
const HANDSHAKE_TIMEOUT_MS = 10_000;

/** 远端可读的方法（只读，不改变本机状态） */
const READ_ONLY_METHODS = new Set([
  "system.ping",
  "system.diagnostics",
  "task.list",
  "task.events",
  "task.followUp.list",
  "approval.list",
  "job.list",
  "job.output",
  "project.list",
  "experts.list",
  "models.snapshot",
  "chat.sessions",
  "chat.history",
  "history.syncStatus",
  "usage.stats",
  "account.overview",
  "worktree.diff",
  "worktree.fileDiff",
  "worktree.list",
  "git.status",
  "git.changes",
  "git.fileDiff",
  "git.diff",
  "remote.status",
  "remote.subscribe",
  "remote.ack",
  "remote.unsubscribe",
  "computer.sessionStatus"
]);

/** 需要「允许下发任务」开关放行的方法（会改变任务、工作树或上传附件） */
const DISPATCH_METHODS = new Set([
  "task.start",
  "task.followUp",
  "task.enqueue",
  "chat.send",
  "attachment.upload",
  "task.rename",
  "task.setPlanApproval",
  "task.archive",
  "task.unarchive",
  "task.followUp.update",
  "task.followUp.delete",
  "task.followUp.prioritize",
  "worktree.apply",
  "worktree.discard",
  "voice.transcribe"
]);

/** 需要「允许处理审批」开关放行的方法（电脑动作本身还会逐次强制人工确认） */
const APPROVAL_METHODS = new Set([
  "approval.resolve",
  "computer.remoteScreenshot",
  "computer.remoteClick",
  "computer.remoteType",
  "computer.remoteKeys",
  "computer.remoteScroll",
  "computer.sessionStart",
  "computer.streamStart",
  "computer.streamStop"
]);

/** 停止类操作始终放行（让远端能把跑偏的任务或实时桌面会话立刻停下来） */
const ALWAYS_ALLOWED_METHODS = new Set(["task.cancel", "chat.cancel", "computer.sessionStop"]);

/** 终端镜像：受「允许远程终端」开关约束（输入还需持有租约） */
const TERMINAL_METHODS = new Set([
  "terminal.list",
  "terminal.attach",
  "terminal.detach",
  "terminal.claimInput",
  "terminal.releaseInput",
  "terminal.input"
]);

/** 只影响该配对自身状态的方法（推送凭证注册），不涉及本机业务数据 */
const CLIENT_STATE_METHODS = new Set(["notifications.registerPush", "notifications.unregisterPush"]);

/** 插件安装/授权/信任/重启只允许本机或已验证桌面连接；远端仅可读取脱敏状态。 */
const PLUGIN_READ_METHODS = new Set(["pluginV2.list", "pluginV2.get", "pluginV2.diagnostics"]);

interface StoredPairing {
  /** 1 = 静态对称密钥（#k=）；2 = 握手式端到端加密（#pk= 宿主长期公钥）。缺省按 1 处理 */
  v?: 1 | 2;
  /** v1：端到端对称密钥（base64url 32 字节），只存本机 */
  key?: string;
  /** v2：配对时使用的宿主长期公钥（标准 base64），仅用于展示与核对 */
  hostPublicKeyB64?: string;
  createdAt: number;
  expiresAt: number;
  clientName: string;
  pairedAt: number | null;
  revoked: boolean;
}

interface RemoteStore {
  schemaVersion?: number;
  hostId: string | null;
  hostToken: string | null;
  deviceName: string;
  /** 注册宿主时的云账号（邮箱）；换号后旧注册与配对全部作废 */
  account: string | null;
  /** 是否已锁定 v2（锁定后拒绝 v1 帧） */
  latchV2?: boolean;
  pairings: Record<string, StoredPairing>;
}

/** 中继帧：sys = 中继自己的控制帧；type = v2 明文握手帧；其余为端到端密文 */
interface RelayFrame {
  sys?: string;
  online?: boolean;
  message?: string;
  type?: string;
  v?: number;
  iv?: string;
  ct?: string;
  f?: string;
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
    else this.closeHandlers.push(handler as (() => void));
  }

  public deliver(line: string) {
    for (const handler of this.messageHandlers) handler(line);
  }

  public disconnect() {
    if (this.readyState === WebSocket.CLOSED) return;
    this.readyState = WebSocket.CLOSED;
    for (const handler of this.closeHandlers) handler();
  }
}

interface PairingLink {
  ws: WebSocket | null;
  /** v1 静态对称密钥 */
  key: Buffer | null;
  /** v2 会话（握手通过后才有） */
  session: HostSession | null;
  protocol: 1 | 2;
  client: RemoteVirtualClient | null;
  /** 是否已挂进 RPC 分发（v2 需握手 + 鉴权通过后才挂） */
  attached: boolean;
  handshakeTimer: NodeJS.Timeout | null;
  peerOnline: boolean;
  retryTimer: NodeJS.Timeout | null;
  retries: number;
}

export interface RemoteHubLike {
  attachClient(
    client: WebSocket,
    opts?: { trusted?: boolean; remoteAddress?: string; pairingId?: string }
  ): void;
}

class RemoteManager {
  private store: RemoteStore;
  private links = new Map<string, PairingLink>();
  private hub: RemoteHubLike | null = null;
  private connected = false;
  private lastError: string | null = null;
  private starting = false;
  private offlineDrainTimer: NodeJS.Timeout | null = null;
  private drainingOffline = false;
  private distributedWakeListeners = new Set<() => void>();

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
    const fallback: RemoteStore = {
      hostId: null,
      hostToken: null,
      deviceName: os.hostname(),
      account: null,
      latchV2: false,
      pairings: {}
    };
    try {
      const parsed = JSON.parse(fs.readFileSync(STORE_FILE, "utf8")) as Partial<RemoteStore>;
      const pairings: Record<string, StoredPairing> = {};
      for (const [id, pairing] of Object.entries(parsed.pairings ?? {})) {
        if (!pairing || typeof pairing !== "object") continue;
        const record = pairing as StoredPairing;
        pairings[id] = {
          ...record,
          // 迁移：旧记录没有 v 字段，一律按 v1 静态密钥处理
          v: record.v === 2 ? 2 : 1
        };
      }
      return {
        schemaVersion: 2,
        hostId: typeof parsed.hostId === "string" ? parsed.hostId : null,
        hostToken: typeof parsed.hostToken === "string" ? parsed.hostToken : null,
        deviceName: typeof parsed.deviceName === "string" && parsed.deviceName ? parsed.deviceName : os.hostname(),
        account: typeof parsed.account === "string" ? parsed.account : null,
        latchV2: parsed.latchV2 === true,
        pairings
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
    const account = cloud.email || cloud.phone || "";
    if (!account) return false;
    if (this.store.account && this.store.account !== account) {
      this.stop();
      for (const id of Object.keys(this.store.pairings)) pushManager.unregister(id);
      this.store = { ...this.store, hostId: null, hostToken: null, account, pairings: {} };
      this.writeStore();
      console.log(`[Remote] 云账号已切换为 ${account}，旧配对已作废`);
    } else if (!this.store.account) {
      this.store.account = account;
      this.writeStore();
    }
    return true;
  }

  /** 为分布式队列/离线邮箱提供当前宿主凭证（已登录云账号时自动注册宿主，不依赖配对码） */
  public async getHostCredentials(): Promise<{ cloudUrl: string; hostId: string; hostToken: string } | null> {
    if (!this.syncAccount()) return null;
    const cloudUrl = cloudSession.getCloudUrl();
    if (!cloudUrl) return null;
    try {
      await this.ensureHostRegistered();
      if (!this.store.hostId || !this.store.hostToken) return null;
      return { cloudUrl, hostId: this.store.hostId, hostToken: this.store.hostToken };
    } catch {
      return null;
    }
  }

  public onDistributedQueueWake(listener: () => void): () => void {
    this.distributedWakeListeners.add(listener);
    return () => {
      this.distributedWakeListeners.delete(listener);
    };
  }

  private startOfflineDrainLoop() {
    if (this.offlineDrainTimer) return;
    this.offlineDrainTimer = setInterval(() => {
      void this.drainOfflineCommands();
    }, 20_000);
    this.offlineDrainTimer.unref();
  }

  private stopOfflineDrainLoop() {
    if (this.offlineDrainTimer) {
      clearInterval(this.offlineDrainTimer);
      this.offlineDrainTimer = null;
    }
  }

  private async dispatchLocalRemoteRpc(
    method: string,
    params: Record<string, unknown>,
    pairingId?: string | null
  ): Promise<{ ok: true; result: Record<string, unknown> } | { ok: false; error: string }> {
    if (!this.hub) return { ok: false, error: "本地引擎尚未就绪" };
    return new Promise((resolve) => {
      const reqId = `off_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
      let settled = false;
      const done = (out: { ok: true; result: Record<string, unknown> } | { ok: false; error: string }) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        client.disconnect();
        resolve(out);
      };
      const client = new RemoteVirtualClient((raw) => {
        try {
          const msg = JSON.parse(raw) as { id?: string; result?: Record<string, unknown>; error?: { message?: string } };
          if (msg.id !== reqId) return;
          if (msg.error) done({ ok: false, error: msg.error.message || "远控执行失败" });
          else done({ ok: true, result: msg.result && typeof msg.result === "object" ? msg.result : { value: msg.result } });
        } catch {
          // ignore non-response event frames
        }
      });
      const timer = setTimeout(() => done({ ok: false, error: "离线指令本地派发超时" }), 20_000);
      timer.unref();
      this.hub!.attachClient(client as unknown as WebSocket, {
        trusted: true,
        remoteAddress: "remote",
        ...(pairingId ? { pairingId } : {})
      });
      client.deliver(JSON.stringify({ jsonrpc: "2.0", id: reqId, method, params }));
    });
  }

  /**
   * 拉取并消费桌面离线期间积压在云端邮箱中的远控指令（支持 E2EE 零知识密文信封与权限边界复核）。
   */
  public async drainOfflineCommands(fetchImpl: typeof fetch = fetch): Promise<{ processed: number; completed: number; rejected: number; failed: number }> {
    if (this.drainingOffline || !this.hub) return { processed: 0, completed: 0, rejected: 0, failed: 0 };
    if (!engineSettings.get().remote.enabled) return { processed: 0, completed: 0, rejected: 0, failed: 0 };
    const creds = await this.getHostCredentials();
    if (!creds) return { processed: 0, completed: 0, rejected: 0, failed: 0 };

    this.drainingOffline = true;
    const stats = { processed: 0, completed: 0, rejected: 0, failed: 0 };
    try {
      const pullRes = await fetchImpl(`${creds.cloudUrl.replace(/\/$/, "")}/v1/remote/host/offline-commands/pull`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-host-token": creds.hostToken },
        body: JSON.stringify({ limit: 20 }),
        signal: AbortSignal.timeout(12_000)
      });
      if (!pullRes.ok) return stats;
      const pulled = (await pullRes.json()) as { commands?: OfflineCommandView[] };
      const commands = pulled.commands ?? [];
      if (commands.length === 0) return stats;

      const hostKey = loadOrCreateHostKey(daemonConfig.homeDir);

      for (const cmd of commands) {
        stats.processed += 1;
        let method: string = cmd.actionType;
        let params: Record<string, unknown> = {};

        if (cmd.sealedEnvelope) {
          const decrypted = openOfflineCommand(hostKey, cmd.sealedEnvelope, cmd.pairingId ?? undefined);
          if (!decrypted) {
            stats.rejected += 1;
            await this.ackOfflineCommand(creds, cmd.id, { status: "rejected", errorMessage: "离线 E2EE 密文解密或配对绑定校验失败" }, fetchImpl);
            continue;
          }
          try {
            const parsed = JSON.parse(decrypted) as { method?: string; params?: Record<string, unknown> };
            if (typeof parsed.method === "string" && parsed.method) method = parsed.method;
            if (parsed.params && typeof parsed.params === "object" && !Array.isArray(parsed.params)) {
              params = parsed.params;
            }
          } catch {
            stats.rejected += 1;
            await this.ackOfflineCommand(creds, cmd.id, { status: "rejected", errorMessage: "离线 E2EE 解密后载荷不是合法 JSON" }, fetchImpl);
            continue;
          }
        } else if (cmd.payload && typeof cmd.payload === "object") {
          params = cmd.payload;
        }

        // 离线指令不得绕过桌面设置页的同步范围权限边界（allowDispatch / allowApprovals / allowedProjects / allowBotReview）
        const denial = this.checkScope(method, params);
        if (denial) {
          stats.rejected += 1;
          await this.ackOfflineCommand(creds, cmd.id, { status: "rejected", errorMessage: denial }, fetchImpl);
          continue;
        }

        const execRes = await this.dispatchLocalRemoteRpc(method, params, cmd.pairingId);
        if (execRes.ok) {
          stats.completed += 1;
          await this.ackOfflineCommand(creds, cmd.id, { status: "completed", result: execRes.result }, fetchImpl);
        } else {
          stats.failed += 1;
          await this.ackOfflineCommand(creds, cmd.id, { status: "failed", errorMessage: execRes.error }, fetchImpl);
        }
      }
      return stats;
    } catch (err) {
      console.error(`[Remote] 拉取离线远控指令失败: ${String(err)}`);
      return stats;
    } finally {
      this.drainingOffline = false;
    }
  }

  private async ackOfflineCommand(
    creds: { cloudUrl: string; hostToken: string },
    commandId: string,
    body: { status: "completed" | "failed" | "rejected"; result?: Record<string, unknown>; errorMessage?: string },
    fetchImpl: typeof fetch
  ): Promise<void> {
    try {
      await fetchImpl(
        `${creds.cloudUrl.replace(/\/$/, "")}/v1/remote/host/offline-commands/${encodeURIComponent(commandId)}/ack`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json", "x-host-token": creds.hostToken },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(10_000)
        }
      );
    } catch {
      // ACK 失败时中继会在超时后重投；本地操作幂等或在下次重试处理
    }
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
      this.syncLatch();
      await this.ensureHostRegistered();
      for (const [pairingId, pairing] of Object.entries(this.store.pairings)) {
        if (!pairing.revoked) this.connectPairing(pairingId, pairing);
      }
      this.startOfflineDrainLoop();
      void this.drainOfflineCommands();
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
    this.stopOfflineDrainLoop();
    for (const link of this.links.values()) this.closeLink(link);
    this.links.clear();
    this.connected = false;
  }

  /** 设置页把端到端模式切到 only 时锁定 v2（拒绝 v1 帧）；切回 on/off 时解除 */
  private syncLatch(): void {
    const mode = engineSettings.get().remote.e2eeV2;
    const latched = mode === "only";
    if (this.store.latchV2 !== latched) {
      this.store.latchV2 = latched;
      this.writeStore();
    }
  }

  private isLatched(): boolean {
    return this.store.latchV2 === true || engineSettings.get().remote.e2eeV2 === "only";
  }

  private closeLink(link: PairingLink) {
    if (link.retryTimer) clearTimeout(link.retryTimer);
    link.retryTimer = null;
    if (link.handshakeTimer) clearTimeout(link.handshakeTimer);
    link.handshakeTimer = null;
    link.client?.disconnect();
    link.client = null;
    link.attached = false;
    link.session = null;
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
    this.connected = [...this.links.values()].some((item) => item.ws?.readyState === WebSocket.OPEN);
  }

  // ---------- WebSocket 链路 ----------

  private connectPairing(pairingId: string, pairing: StoredPairing) {
    const existing = this.links.get(pairingId);
    if (existing?.ws && existing.ws.readyState === WebSocket.OPEN) return;
    const hostToken = this.store.hostToken;
    const base = cloudSession.getCloudUrl();
    if (!hostToken || !base) return;

    const protocol: 1 | 2 = pairing.v === 2 ? 2 : 1;
    const key = protocol === 1 && pairing.key ? Buffer.from(pairing.key, "base64url") : null;
    if (protocol === 1 && !key) return; // v1 配对缺密钥：只能重新配对
    const link: PairingLink = existing ?? {
      ws: null,
      key: null,
      session: null,
      protocol,
      client: null,
      attached: false,
      handshakeTimer: null,
      peerOnline: false,
      retryTimer: null,
      retries: 0
    };
    link.key = key;
    link.protocol = protocol;
    this.links.set(pairingId, link);

    const url = `${base.replace(/^http/, "ws")}/v1/remote/ws?role=host&pairingId=${encodeURIComponent(pairingId)}&token=${encodeURIComponent(hostToken)}&protocol=${protocol}`;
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

    ws.on("close", (code) => {
      if (link.ws !== ws) return;
      // 中继主动撤销配对或拒绝旧凭证时，不能当作普通离线设备继续推送。
      if (code === 4001 || code === 4401) pushManager.unregister(pairingId);
      link.ws = null;
      link.client?.disconnect();
      link.client = null;
      link.attached = false;
      link.session = null;
      if (link.handshakeTimer) clearTimeout(link.handshakeTimer);
      link.handshakeTimer = null;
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
    if (frame.sys === "offline_commands_ready") {
      void this.drainOfflineCommands();
      return;
    }
    if (frame.sys === "distributed_queue_ready") {
      for (const listener of this.distributedWakeListeners) listener();
      return;
    }
    if (frame.sys !== "peer") return;
    if (frame.online) {
      if (link.client) {
        // 远端重连：中继已把旧连接替换掉，必须销毁旧会话重新握手，否则两条连接会争抢同一 counter
        if (link.handshakeTimer) clearTimeout(link.handshakeTimer);
        link.handshakeTimer = null;
        link.client.disconnect();
        link.client = null;
        link.attached = false;
        link.session = null;
      }
      const client = new RemoteVirtualClient((data) => {
        if (link.ws?.readyState !== WebSocket.OPEN) return;
        if (link.protocol === 2) {
          // v2：握手完成前不发送任何业务帧
          const sealed = link.session?.seal(Uint8Array.from(Buffer.from(data, "utf8")), "text");
          if (!sealed) return;
          link.ws.send(frameEnvelope(sealed));
          return;
        }
        if (!link.key) return;
        link.ws.send(seal(link.key, data));
      });
      link.client = client;
      link.peerOnline = true;

      if (link.protocol === 1) {
        link.attached = true;
        console.log(`[Remote] 远端已接入（配对 ${pairingId}，v1 静态密钥）`);
        this.hub?.attachClient(client as unknown as WebSocket, { trusted: true, remoteAddress: "remote", pairingId });
        return;
      }

      // v2：等客户端先发 e2ee_hello，握手 + 密文鉴权通过后才挂进 RPC 分发
      link.attached = false;
      link.session = null;
      link.handshakeTimer = setTimeout(() => {
        link.handshakeTimer = null;
        this.failHandshake(pairingId, link, "malformed");
      }, HANDSHAKE_TIMEOUT_MS);
    } else {
      if (link.handshakeTimer) clearTimeout(link.handshakeTimer);
      link.handshakeTimer = null;
      link.client?.disconnect();
      link.client = null;
      link.attached = false;
      link.session = null;
      link.peerOnline = false;
      console.log(`[Remote] 远端已断开（配对 ${pairingId}）`);
    }
  }

  private handleClientFrame(pairingId: string, link: PairingLink, frame: RelayFrame) {
    if (!link.client) return;
    if (link.protocol === 2) {
      this.handleV2Frame(pairingId, link, frame);
      return;
    }

    // v1 链路：收到 v2 握手帧说明两端对协议版本理解不一致，直接断开让客户端重新配对
    if (typeof frame.type === "string" || frame.f !== undefined) {
      this.lastError = "远端在 v1 配对上发起了 v2 握手，请重新配对";
      this.closeLink(link);
      return;
    }
    if (this.isLatched()) {
      this.lastError = "宿主已锁定端到端加密 v2，拒绝 v1 帧";
      try {
        link.ws?.send(
          JSON.stringify({
            type: "e2ee_reject",
            v: 2,
            reason: "legacy-disabled",
            code: remoteE2eeRejectCode("legacy-disabled")
          })
        );
      } catch {
        /* 发送失败直接断开 */
      }
      this.closeLink(link);
      return;
    }

    let plaintext: string;
    try {
      plaintext = open(link.key as Buffer, frame);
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

  /** v2 链路：明文握手帧 + 密文数据帧（严格 counter，失败即断链） */
  private handleV2Frame(pairingId: string, link: PairingLink, frame: RelayFrame) {
    if (typeof frame.type === "string") {
      if (frame.type !== "e2ee_hello" || link.session) {
        this.failHandshake(pairingId, link, "malformed");
        return;
      }
      const session = new HostSession({
        hostKey: loadOrCreateHostKey(daemonConfig.homeDir),
        pairingId,
        transport: "relay",
        relayHostId: this.store.hostId ?? undefined
      });
      const result = session.handleHello(frame);
      if (result.kind === "reject") {
        this.failHandshake(pairingId, link, result.reason);
        return;
      }
      link.session = session;
      link.ws?.send(JSON.stringify(result.value));
      return;
    }

    const frameBytes = parseFrameEnvelope(frame);
    const session = link.session;
    if (!frameBytes || !session) {
      this.failHandshake(pairingId, link, "malformed");
      return;
    }
    const plaintext = session.open(frameBytes, "text");
    if (!plaintext) {
      // counter 不匹配 / 认证失败 / 会话错位：一律断链，客户端按退避重连并重新握手
      this.failHandshake(pairingId, link, "malformed", session.isReady ? REMOTE_ERRORS.E2EE_REPLAY : undefined);
      return;
    }
    const text = Buffer.from(plaintext).toString("utf8");

    if (!session.isReady) {
      let auth: unknown;
      try {
        auth = JSON.parse(text);
      } catch {
        this.failHandshake(pairingId, link, "malformed");
        return;
      }
      const result = session.handleAuth(auth);
      if (result.kind === "reject") {
        this.failHandshake(pairingId, link, result.reason);
        return;
      }
      const sealed = session.seal(Uint8Array.from(Buffer.from(JSON.stringify(result.value), "utf8")), "text");
      if (sealed) link.ws?.send(frameEnvelope(sealed));
      this.attachV2Client(pairingId, link);
      return;
    }

    let request: { id?: string | number; method?: string; params?: Record<string, unknown> };
    try {
      request = JSON.parse(text) as typeof request;
    } catch {
      return;
    }
    const denial = this.checkScope(request.method ?? "", request.params ?? {});
    if (denial) {
      link.client?.send(
        JSON.stringify({ jsonrpc: "2.0", id: request.id ?? null, error: { code: -32001, message: denial } })
      );
      return;
    }
    link.client?.deliver(text);
  }

  private attachV2Client(pairingId: string, link: PairingLink) {
    if (!link.client || link.attached) return;
    if (link.handshakeTimer) clearTimeout(link.handshakeTimer);
    link.handshakeTimer = null;
    link.attached = true;
    console.log(`[Remote] 远端已完成 v2 握手（配对 ${pairingId}）`);
    this.hub?.attachClient(link.client as unknown as WebSocket, { trusted: true, remoteAddress: "remote", pairingId });
  }

  private failHandshake(pairingId: string, link: PairingLink, reason: RemoteE2eeRejectReason, code?: number) {
    this.lastError = `远控握手失败：${reason}`;
    try {
      link.ws?.send(JSON.stringify({ type: "e2ee_reject", v: 2, reason, code: code ?? remoteE2eeRejectCode(reason) }));
    } catch {
      /* 发送失败直接断开 */
    }
    this.closeLink(link);
    // 握手失败后仍按退避重连：远端可能只是重连过快或临时状态不一致
    if (engineSettings.get().remote.enabled) this.scheduleReconnect(pairingId, link);
  }

  /** 同步范围校验：返回拒绝原因，放行则返回 null */
  private checkScope(method: string, params: Record<string, unknown>): string | null {
    const scope = engineSettings.get().remote;
    if (ALWAYS_ALLOWED_METHODS.has(method) || READ_ONLY_METHODS.has(method) || PLUGIN_READ_METHODS.has(method)) return null;
    if (method === "task.reviewBotResult") {
      if (!scope.enabled || !scope.allowBotReview) return "桌面端未开放手机验收";
      const task = typeof params.taskId === "string" && daemonDb.getTask(params.taskId);
      return task ? this.reviewScopeDenial(task, scope.allowedProjects) : "任务不存在或不在验收范围";
    }
    if (CLIENT_STATE_METHODS.has(method)) return null;
    if (method.startsWith("pluginV2.")) return "插件安装、信任、授权和运行控制仅允许在本机桌面端操作";
    if (TERMINAL_METHODS.has(method)) {
      return scope.allowTerminal ? null : "桌面端未开放远程终端镜像";
    }
    if (APPROVAL_METHODS.has(method)) {
      if (!scope.allowApprovals) return "桌面端未开放远程审批：审批只能在桌面端处理";
      if (scope.allowedProjects.length > 0 && method === "approval.resolve") {
        const approvalId = String(params.approvalId ?? "");
        const approval = approvalId ? daemonDb.getApproval(approvalId) : undefined;
        if (!approval) return "审批不存在或已失效";
        // remote_xxx 是无工作区归属的远程电脑动作；配置项目白名单后默认不开放，避免无法判定归属。
        if (approval.taskId.startsWith("remote_")) return "已配置项目范围时，远程电脑操控仅允许在本机桌面端审批";
        const denial = this.checkWorkspaceAllowed(daemonDb.getTask(approval.taskId)?.workspacePath, scope.allowedProjects);
        if (denial) return denial;
      }
      return null;
    }
    if (DISPATCH_METHODS.has(method)) {
      if (!scope.allowDispatch) return "桌面端未开放远程下发任务";
      // Remote dispatch does not imply permission to read local Skill files.
      if (Array.isArray(params.skillIds) && params.skillIds.length) return "本机 Skill 只能从桌面端显式调用";
      if (scope.allowedProjects.length > 0) {
        if (method === "task.start" || method === "task.enqueue") {
          // 项目外任务由引擎单独分配目录，不能借助 cwd 或用户主目录通过项目范围检查。
          const denial = this.checkWorkspaceAllowed(String(params.workspace ?? "").trim(), scope.allowedProjects);
          if (denial) return denial;
          const extraRoots = Array.isArray(params.extraRoots) ? params.extraRoots : [];
          for (const root of extraRoots) {
            const extraDenial = this.checkWorkspaceAllowed(String(root ?? ""), scope.allowedProjects);
            if (extraDenial) return extraDenial;
          }
          return null;
        }
        if (method === "chat.send") {
          // 开启自动保存后，远程对话可能把 AI 生成的素材写进 projectPath 对应项目的 myagent-assets/：
          // 带项目目录时必须落在开放范围内；不带目录的纯文本对话不写盘，放行。
          const chatProject = String(params.projectPath ?? "").trim();
          if (!chatProject) return null;
          return this.checkWorkspaceAllowed(chatProject, scope.allowedProjects);
        }
        if (params.taskId) {
          const task = daemonDb.getTask(String(params.taskId));
          // 任务已删除 / ID 错误时不放宽范围；具体存在性由 RPC 统一报错。
          if (!task) return "任务不存在、已失效或不在远程开放范围";
          const denial = this.checkWorkspaceAllowed(task.workspacePath, scope.allowedProjects);
          if (denial) return denial;
          const extraRoots = task.extraRootsJson ? JSON.parse(task.extraRootsJson) as string[] : [];
          for (const root of extraRoots) {
            const extraDenial = this.checkWorkspaceAllowed(root, scope.allowedProjects);
            if (extraDenial) return extraDenial;
          }
          return null;
        }
        // 附件尚未归属具体任务；其余无法确定项目的任务写方法默认拒绝。
        if (method === "attachment.upload") return null;
        return "无法确定任务所属工作区，已按远程项目范围拒绝";
      }
      return null;
    }
    return `远程操作未开放该能力: ${method}`;
  }

  private checkWorkspaceAllowed(workspace: string | undefined, allowedProjects: string[]): string | null {
    if (!workspace) return "无法确定任务所属工作区，已按远程项目范围拒绝";
    let resolved: string;
    try {
      // 必须解析真实路径：白名单目录中的 symlink 可以指向范围外，纯 path.resolve 无法识别。
      resolved = fs.realpathSync.native(path.resolve(workspace));
    } catch {
      return "工作区不存在或无法解析真实路径，已按远程项目范围拒绝";
    }
    const allowed = allowedProjects.some((project) => {
      let root: string;
      try {
        root = fs.realpathSync.native(path.resolve(project));
      } catch {
        return false;
      }
      return resolved === root || resolved.startsWith(root + path.sep);
    });
    return allowed ? null : `工作区不在远程开放范围内: ${resolved}`;
  }

  // ---------- 对外 RPC ----------

  public async pair(): Promise<RemotePairResult> {
    if (!engineSettings.get().remote.enabled) throw new Error("请先打开远程操作开关");
    if (!this.syncAccount()) throw new Error("尚未登录云账号：远程操作需要云中继做账号鉴权与密文转发");
    await this.ensureHostRegistered();

    const mode = engineSettings.get().remote.e2eeV2;
    if (mode === "off") {
      const created = await this.relayFetch<RemoteCreatePairingResult>("/v1/remote/pairings", {
        method: "POST",
        body: { hostToken: this.store.hostToken }
      });
      const key = randomBytes(32).toString("base64url");
      this.store.pairings[created.pairingId] = {
        v: 1,
        key,
        createdAt: Date.now(),
        expiresAt: created.expiresAt,
        clientName: "",
        pairedAt: null,
        revoked: false
      };
      this.writeStore();
      this.connectPairing(created.pairingId, this.store.pairings[created.pairingId]);
      // 端到端密钥放在 # 片段：浏览器不会把它发给中继
      const url = `${cloudSession.getCloudUrl()}/v1/remote/pair?code=${encodeURIComponent(created.code)}#k=${key}`;
      return { pairingId: created.pairingId, code: created.code, expiresAt: created.expiresAt, url, offerVersion: 1 };
    }

    // v2：配对只 pin 宿主长期公钥，会话密钥由每次连接的握手派生
    const hostKey = loadOrCreateHostKey(daemonConfig.homeDir);
    const hostPublicKeyB64 = Buffer.from(hostKey.publicKey).toString("base64");
    const created = await this.relayFetch<RemoteCreatePairingResult>("/v1/remote/pairings", {
      method: "POST",
      body: {
        hostToken: this.store.hostToken,
        hostPublicKeyB64,
        protocolVersion: REMOTE_PROTOCOL_VERSION,
        capabilities: hostCapabilities(),
        minClientProtocolVersion: REMOTE_MIN_CLIENT_PROTOCOL_VERSION
      }
    });
    this.store.pairings[created.pairingId] = {
      v: 2,
      hostPublicKeyB64,
      createdAt: Date.now(),
      expiresAt: created.expiresAt,
      clientName: "",
      pairedAt: null,
      revoked: false
    };
    this.writeStore();
    this.connectPairing(created.pairingId, this.store.pairings[created.pairingId]);
    // 宿主长期公钥放在 # 片段：浏览器不会把它发给中继，客户端据此 pin
    const url = `${cloudSession.getCloudUrl()}/v1/remote/pair?code=${encodeURIComponent(created.code)}#pk=${Buffer.from(hostKey.publicKey).toString("base64url")}`;
    return {
      pairingId: created.pairingId,
      code: created.code,
      expiresAt: created.expiresAt,
      url,
      offerVersion: 2,
      hostPublicKeyB64
    };
  }

  public async revoke(pairingId: string): Promise<{ revoked: boolean }> {
    const local = this.store.pairings[pairingId];
    const link = this.links.get(pairingId);
    if (link) {
      this.closeLink(link);
      this.links.delete(pairingId);
    }
    if (local) {
      pushManager.unregister(pairingId);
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

  private reviewScopeDenial(task: TaskRow, allowed: string[]) {
    if (!allowed.length) return null;
    const denial = this.checkWorkspaceAllowed(task.workspacePath, allowed);
    if (denial) return denial;
    try {
      const roots: unknown = task.extraRootsJson ? JSON.parse(task.extraRootsJson) : [];
      if (Array.isArray(roots) && roots.every(root =>
        typeof root === "string" && root.trim() && !this.checkWorkspaceAllowed(root, allowed))) return null;
    } catch { /* Invalid metadata cannot establish a project boundary. */ }
    return "附加目录不在远程开放范围";
  }

  public taskReviewAccess(pairingId: string, client: WebSocket, task: TaskRow) {
    if (!this.isCurrentClient(pairingId, client, true)) return;
    const scope = engineSettings.get().remote;
    if (this.reviewScopeDenial(task, scope.allowedProjects)) return;
    return { canReview: scope.allowBotReview === true, canFollowUp: scope.allowDispatch === true };
  }

  public canUpdatePush(pairingId: string, client: WebSocket, harmony: boolean): boolean {
    return this.isCurrentClient(pairingId, client, harmony);
  }

  /** Pairing identity comes from the live connection, never from RPC parameters. */
  private isCurrentClient(pairingId: string, client: WebSocket, requireV2: boolean): boolean {
    const pairing = this.store.pairings[pairingId];
    const link = this.links.get(pairingId);
    const cloud = cloudSession.status();
    const account = cloud.email || cloud.phone || "";
    return Boolean(engineSettings.get().remote.enabled && cloud.linked && account && account === this.store.account &&
      pairing && !pairing.revoked && link?.attached && link.peerOnline &&
      Object.is(link.client, client) &&
      (!requireV2 || (link.protocol === 2 && link.session?.isReady)));
  }

  public botEventAllowed(task: TaskRow) {
    const scope = engineSettings.get().remote;
    const cloud = cloudSession.status();
    const account = cloud.email || cloud.phone || "";
    return scope.enabled && cloud.linked && !!account && account === this.store.account &&
      !this.reviewScopeDenial(task, scope.allowedProjects);
  }

  /** Snapshot only already registered, offline destinations. Never register a
   * recipient, persist a push token in SQLite or retarget after a token/account change. */
  public botPushTargets(task: TaskRow, approval: boolean) {
    const result = new Map<string, string>();
    const scope = engineSettings.get().remote;
    if (!scope.enabled || (approval && !scope.allowApprovals)) return result;
    const cloud = cloudSession.status();
    if (!this.botEventAllowed(task)) return result;
    for (const [id, pairing] of Object.entries(this.store.pairings)) {
      if (pairing.revoked || this.links.get(id)?.peerOnline) continue;
      const registration = pushManager.registrationKey(id);
      if (registration) {
        const key = createHash("sha256").update(JSON.stringify([cloud.userId, id, pairing.createdAt, registration])).digest("hex");
        result.set("phone:" + key, id);
      }
    }
    return result;
  }

  /** 事件触发推送：只推给「已注册推送凭证且当前不在线」的配对（在线时手机自己弹本地通知） */
  public async notifyEvent(event: Record<string, unknown>): Promise<void> {
    const type = String(event.type ?? "");
    const message =
      type === "approval.required" || type === "plan.review_required"
        ? {
            title: type === "plan.review_required" ? "等待批准执行计划" : "需要审批",
            body: String(event.summary ?? (type === "plan.review_required" ? "请查看计划并决定是否执行" : "桌面端等待你的确认")),
            data: { type, taskId: String(event.taskId ?? ""), approvalId: String(event.approvalId ?? "") }
          }
        : type === "task.finished"
          ? {
              title: event.status === "waiting_input" ? "等待你的回答" : "任务已结束",
              body: event.status === "waiting_input" ? "请查看问题并回复" : `状态：${String(event.status ?? "")}`,
              data: { type, taskId: String(event.taskId ?? "") }
            }
          : null;
    if (!message) return;

    for (const [pairingId, pairing] of Object.entries(this.store.pairings)) {
      if (pairing.revoked || this.store.pairings[pairingId] !== pairing) continue;
      if (this.links.get(pairingId)?.peerOnline || !pushManager.tokenOf(pairingId)) continue;
      // 上一次异步推送期间可能已换号、关闭远控、收紧项目范围或撤销配对。
      const scope = engineSettings.get().remote;
      const cloud = cloudSession.status();
      const account = cloud.email || cloud.phone || "";
      if (!scope.enabled || !cloud.linked || !account || account !== this.store.account) return;
      if (type !== "task.finished" && !scope.allowApprovals) return;
      if (scope.allowedProjects.length) {
        try {
          const task = daemonDb.getTask(message.data.taskId);
          if (!task || this.checkWorkspaceAllowed(task.workspacePath, scope.allowedProjects)) return;
          const roots: unknown = task.extraRootsJson ? JSON.parse(task.extraRootsJson) : [];
          if (!Array.isArray(roots) || roots.some(root =>
            typeof root !== "string" || this.checkWorkspaceAllowed(root, scope.allowedProjects))) return;
        } catch {
          return;
        }
      }
      await pushManager.send(pairingId, message);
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
            pushManager.unregister(id);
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
      online: Boolean(this.links.get(id)?.peerOnline),
      protocol: pairing.v === 2 ? 2 : 1
    }));

    return {
      enabled: engineSettings.get().remote.enabled,
      cloudLinked: cloud.linked,
      cloudUrl: cloud.cloudUrl,
      hostId: this.store.hostId,
      deviceName: this.store.deviceName,
      connected: this.connected,
      lastError: this.lastError,
      pairings,
      protocolVersion: REMOTE_PROTOCOL_VERSION,
      minClientProtocolVersion: REMOTE_MIN_CLIENT_PROTOCOL_VERSION,
      capabilities: hostCapabilities(),
      e2ee: {
        hostPublicKeyFingerprint: readHostKeyFingerprint(daemonConfig.homeDir),
        latchV2: this.isLatched()
      }
    };
  }
}

export const remoteManager = new RemoteManager();
