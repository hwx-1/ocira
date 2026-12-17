#!/usr/bin/env node
/**
 * remote-e2ee-loopback.mjs — 远控协议 v2 端到端回环联调。
 *
 * 自起隔离的 cloud-relay + agent-daemon（+ mock 上游），用 Web 端同款 noble/WebCrypto 客户端实现跑通：
 * 固定向量 → v2 握手 → 密文鉴权 → 业务 RPC → 快照/行增量 → 事件流 ack → v1 回落 → latch → 各类拒绝路径。
 *
 * 运行：在仓库根目录构建协议 SDK 后执行 node scripts/remote-e2ee-loopback.mjs
 */
import { spawn } from "node:child_process";
import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const requireDaemon = createRequire(path.join(ROOT, "packages/agent-daemon/package.json"));
const { WebSocket } = requireDaemon("ws");

const loader = pathToFileURL(requireDaemon.resolve("tsx")).href;
await import(loader);
const { windowsTestHome } = await import("../packages/agent-daemon/src/testing/windows-environment.ts");
const sdk = await import("../packages/protocol-sdk/dist/index.js");
const hostE2ee = await import(pathToFileURL(path.join(ROOT, "packages/agent-daemon/src/system/remote-e2ee.ts")).href);
const webE2ee = createRequire(import.meta.url)("../apps/web/src/lib/remote-e2ee.ts");

const RELAY_PORT = Number(process.env.LOOPBACK_RELAY_PORT ?? 9620);
const DAEMON_PORT = Number(process.env.LOOPBACK_DAEMON_PORT ?? 9530);
const MOCK_PORT = 9700;
const RELAY = `http://127.0.0.1:${RELAY_PORT}`;
const DAEMON_WS = `ws://127.0.0.1:${DAEMON_PORT}`;
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "myagent-loopback-"));
const RELAY_LOG = path.join(TMP, "relay.log");
const DAEMON_LOG = path.join(TMP, "daemon.log");

const results = [];
function check(name, ok, detail) {
  results.push({ name, ok, detail });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? ` — ${detail}` : ""}`);
}
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// ---------------------------------------------------------------- 固定向量（三端一致性）

const vectors = JSON.parse(fs.readFileSync(path.join(ROOT, "scripts/remote-e2ee-vectors.json"), "utf8"));
{
  const b64 = (value) => Uint8Array.from(Buffer.from(value, "base64"));
  const hostKeys = hostE2ee.deriveSessionKeys({
    sharedSecret: b64(vectors.expected.sharedSecretB64),
    transcript: b64(vectors.expected.transcriptB64),
    clientNonce: b64(vectors.inputs.clientNonceB64),
    desktopNonce: b64(vectors.inputs.desktopNonceB64)
  });
  check(
    "宿主密钥调度与向量一致",
    Buffer.from(hostKeys.mobileToDesktopKey).toString("base64") === vectors.expected.mobileToDesktopKeyB64 &&
      Buffer.from(hostKeys.sessionId).toString("base64") === vectors.expected.sessionIdB64,
    `sessionId=${Buffer.from(hostKeys.sessionId).toString("base64").slice(0, 12)}…`
  );

  const hostFrame = hostE2ee.sealFrame({
    key: hostKeys.mobileToDesktopKey,
    sessionId: hostKeys.sessionId,
    direction: "mobile-to-desktop",
    payloadKind: "text",
    counter: 0n,
    payload: b64(vectors.inputs.payloadB64)
  });
  check("宿主帧封装与向量一致", Buffer.from(hostFrame).toString("base64") === vectors.expected.frameB64);

  const session = webE2ee.ClientSession.create({
    pinnedHostPublicKeyB64: vectors.expected.hostPublicKeyB64,
    transport: "relay",
    relayHostId: "host-vector",
    clientSecretKey: b64(vectors.inputs.clientSecretKeyB64),
    clientNonce: b64(vectors.inputs.clientNonceB64)
  });
  const accepted = session.acceptReady(vectors.inputs.ready);
  check(
    "Web 客户端握手与向量一致",
    accepted.ok && session.transcriptHash === vectors.expected.transcriptHashB64,
    JSON.stringify(accepted)
  );
}

// ---------------------------------------------------------------- 起服务

const children = [];
// 直接持有实际服务进程，避免 Windows 的 pnpm.cmd 和 watch 包装层遗留子进程。
// 限定测试环境，避免继承开发机的数据库、邮箱、模型或 Webhook 凭据。
function startProcess(args, env, logFile, cwd = ROOT) {
  const child = spawn(process.execPath, args, {
    cwd, windowsHide: true, stdio: ["ignore", "pipe", "pipe"],
    env: {
      PATH: process.env.PATH, HOME: TMP, TMPDIR: TMP, ...windowsTestHome(TMP),
      LANG: process.env.LANG, NODE_ENV: "test", ...env
    }
  });
  const stream = fs.createWriteStream(logFile, { flags: "a" });
  child.stdout.pipe(stream, { end: false });
  child.stderr.pipe(stream, { end: false });
  const closed = new Promise(resolve => child.once("close", () => stream.end(resolve)));
  children.push({ child, closed });
  return child;
}

async function stopAll() {
  await Promise.all(children.map(async ({ child, closed }) => {
    if (child.exitCode !== null || child.signalCode) return closed;
    child.kill("SIGTERM");
    const timer = setTimeout(() => child.kill("SIGKILL"), 3000);
    try {
      await closed;
    } finally {
      clearTimeout(timer);
    }
  }));
}

const officialModels = path.join(TMP, "official-models.json");
fs.writeFileSync(
  officialModels,
  JSON.stringify({
    models: [
      {
        id: "mock-coder",
        displayName: "Mock Coder",
        protocol: "chat-completions",
        capabilities: ["coding", "tool_use"],
        inputPer1k: 0,
        outputPer1k: 0,
        channels: [{ id: "mock-1", baseUrl: `http://127.0.0.1:${MOCK_PORT}/v1`, upstreamModel: "mock-coder", apiKey: "mock-key" }]
      }
    ]
  })
);
fs.mkdirSync(path.join(TMP, "daemon-home/experts"), { recursive: true });
fs.mkdirSync(path.join(TMP, "workspace"), { recursive: true });

function startServices() {
  startProcess(["scripts/mock-model-server.mjs"], {}, path.join(TMP, "mock.log"));
  const relay = startProcess(["--import", loader, "src/index.ts"], {
    CLOUD_RELAY_HOME: path.join(TMP, "relay-home"),
    CLOUD_RELAY_HOST: "127.0.0.1",
    CLOUD_RELAY_PORT: String(RELAY_PORT),
    CLOUD_RELAY_PUBLIC_URL: RELAY,
    WEB_APP_URL: RELAY,
    OFFICIAL_MODELS_CONFIG: officialModels
  }, RELAY_LOG, path.join(ROOT, "apps/cloud-relay"));
  const daemon = startProcess(["--import", loader, "src/index.ts"], {
    MYAGENT_HOME: path.join(TMP, "daemon-home"),
    DAEMON_DB_PATH: path.join(TMP, "daemon-home/agent-daemon.db"),
    EXPERTS_DIR: path.join(TMP, "daemon-home/experts"),
    DAEMON_HOST: "127.0.0.1",
    DAEMON_PORT: String(DAEMON_PORT),
    BOT_WEBHOOK_ENABLED: "0"
  }, DAEMON_LOG, path.join(ROOT, "packages/agent-daemon"));
  return { relay, daemon };
}

async function waitForServices({ relay, daemon }) {
  for (let i = 0; i < 120; i++) {
    if (children.some(({ child }) => child.exitCode !== null || child.signalCode)) return false;
    try {
      const res = await fetch(`${RELAY}/healthz`);
      await res.body?.cancel();
      const health = await fetch(`http://127.0.0.1:${DAEMON_PORT}/health`);
      if (res.ok && relay.exitCode === null && health.ok && (await health.json()).pid === daemon.pid) return true;
    } catch {
      /* 还没起来 */
    }
    await sleep(500);
  }
  return false;
}

async function relayJson(method, urlPath, body, bearer) {
  const res = await fetch(`${RELAY}${urlPath}`, {
    method,
    headers: { "Content-Type": "application/json", ...(bearer ? { Authorization: `Bearer ${bearer}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body)
  });
  const text = await res.text();
  const json = text ? JSON.parse(text) : {};
  if (!res.ok) throw new Error(`${method} ${urlPath} → HTTP ${res.status} ${text}`);
  return json;
}

function daemonClient() {
  const ws = new WebSocket(DAEMON_WS);
  const pending = new Map();
  let seq = 0;
  ws.on("message", (raw) => {
    const message = JSON.parse(String(raw));
    if (message.id === undefined || !pending.has(String(message.id))) return;
    const entry = pending.get(String(message.id));
    pending.delete(String(message.id));
    clearTimeout(entry.timer);
    if (message.error) entry.reject(new Error(`${message.error.code} ${message.error.message}`));
    else entry.resolve(message.result);
  });
  const ready = new Promise((resolve, reject) => {
    ws.on("open", () => resolve());
    ws.on("error", () => reject(new Error("连接本机引擎失败")));
  });
  return {
    async send(method, params = {}) {
      await ready;
      const id = `d-${++seq}`;
      return await new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(new Error(`${method} 超时`));
        }, 60_000);
        pending.set(id, { resolve, reject, timer });
        ws.send(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
      });
    },
    close: () => ws.close()
  };
}

// ---------------------------------------------------------------- v2 客户端（Web 同款实现）

class V2Client {
  constructor(url, pinnedHostPublicKeyB64, relayHostId) {
    this.url = url;
    this.pinned = pinnedHostPublicKeyB64;
    this.relayHostId = relayHostId;
    this.pending = new Map();
    this.events = [];
    this.rejectFrames = [];
    this.seq = 0;
  }

  async connect() {
    this.ws = new WebSocket(this.url);
    await new Promise((resolve, reject) => {
      this.ws.on("open", () => resolve());
      this.ws.on("error", () => reject(new Error("连接中继失败")));
    });
    this.session = webE2ee.ClientSession.create({
      pinnedHostPublicKeyB64: this.pinned,
      transport: "relay",
      relayHostId: this.relayHostId
    });
    this.ws.on("message", (raw) => void this.onFrame(String(raw)));
    this.ws.send(JSON.stringify(this.session.hello));
    for (let i = 0; i < 80 && !this.authenticated && !this.lastReject; i++) await sleep(125);
    if (!this.authenticated) throw new Error(`握手未完成（${this.lastReject ?? "超时"}）`);
  }

  async onFrame(raw) {
    const frame = JSON.parse(raw);
    if (frame.sys || frame.type === "e2ee_reject") {
      if (frame.type === "e2ee_reject") this.lastReject = `${frame.reason}${frame.code ? `/${frame.code}` : ""}`;
      if (frame.sys === "error") this.lastReject = frame.message;
      return;
    }
    if (frame.type === "e2ee_ready") {
      const result = this.session.acceptReady(frame);
      if (!result.ok) {
        this.lastReject = `client:${result.reason}`;
        return;
      }
      this.capabilities = result.capabilities;
      const auth = this.authTamper
        ? await this.session.seal(
            Buffer.from(
              JSON.stringify({
                type: "e2ee_auth",
                v: 2,
                transcriptHashB64: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=",
                pairingId: this.pairingId ?? ""
              }),
              "utf8"
            ),
            "text"
          )
        : await this.session.sealAuth(this.pairingId ?? "");
      this.ws.send(webE2ee.frameEnvelope(auth));
      return;
    }
    const bytes = webE2ee.parseFrameEnvelope(frame);
    if (!bytes) return;
    const plaintext = await this.session.open(bytes, "text");
    if (!plaintext) {
      this.lastReject = "frame-open-failed";
      return;
    }
    const text = Buffer.from(plaintext).toString("utf8");
    if (!this.authenticated) {
      if (this.session.acceptAuthenticated(plaintext)) this.authenticated = true;
      else this.lastReject = "auth-mismatch";
      return;
    }
    const message = JSON.parse(text);
    if (message.id !== undefined && this.pending.has(String(message.id))) {
      const entry = this.pending.get(String(message.id));
      this.pending.delete(String(message.id));
      clearTimeout(entry.timer);
      if (message.error) entry.reject(new Error(`${message.error.code} ${message.error.message}`));
      else entry.resolve(message.result);
      return;
    }
    if (message.method === "daemon.event") this.events.push(message.params);
  }

  async request(method, params = {}) {
    const id = `c-${++this.seq}`;
    const frame = await this.session.seal(Buffer.from(JSON.stringify({ jsonrpc: "2.0", id, method, params }), "utf8"), "text");
    return await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`${method} 超时`));
      }, 30_000);
      this.pending.set(id, { resolve, reject, timer });
      this.ws.send(webE2ee.frameEnvelope(frame));
    });
  }

  /** 故意重放一帧旧 counter（应被宿主以 -34012 拒绝） */
  async replayFirstFrame() {
    const frame = await this.session.seal(Buffer.from(JSON.stringify({ jsonrpc: "2.0", id: "replay", method: "system.ping", params: {} }), "utf8"), "text");
    this.ws.send(webE2ee.frameEnvelope(frame));
    this.ws.send(webE2ee.frameEnvelope(frame)); // 同一 counter 发两次
  }

  close() {
    try {
      this.ws?.close();
    } catch {
      /* 忽略 */
    }
  }
}

class V1Client {
  constructor(url, keyB64Url) {
    this.url = url;
    this.key = Buffer.from(keyB64Url, "base64url");
    this.pending = new Map();
    this.seq = 0;
    this.rejects = [];
  }

  async connect() {
    this.ws = new WebSocket(this.url);
    await new Promise((resolve, reject) => {
      this.ws.on("open", () => resolve());
      this.ws.on("error", () => reject(new Error("连接中继失败")));
    });
    this.ws.on("message", (raw) => {
      const frame = JSON.parse(String(raw));
      if (frame.type === "e2ee_reject") {
        this.rejects.push(`${frame.reason}/${frame.code ?? ""}`);
        return;
      }
      if (frame.sys || !frame.iv || !frame.ct) return;
      const iv = Buffer.from(frame.iv, "base64url");
      const raw2 = Buffer.from(frame.ct, "base64url");
      const decipher = createDecipheriv("aes-256-gcm", this.key, iv);
      decipher.setAuthTag(raw2.subarray(raw2.length - 16));
      const text = Buffer.concat([decipher.update(raw2.subarray(0, raw2.length - 16)), decipher.final()]).toString("utf8");
      const message = JSON.parse(text);
      if (message.id !== undefined && this.pending.has(String(message.id))) {
        const entry = this.pending.get(String(message.id));
        this.pending.delete(String(message.id));
        clearTimeout(entry.timer);
        if (message.error) entry.reject(new Error(`${message.error.code} ${message.error.message}`));
        else entry.resolve(message.result);
      }
    });
  }

  request(method, params = {}) {
    const id = `v1-${++this.seq}`;
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", this.key, iv);
    const body = Buffer.concat([cipher.update(JSON.stringify({ jsonrpc: "2.0", id, method, params }), "utf8"), cipher.final()]);
    const ct = Buffer.concat([body, cipher.getAuthTag()]);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`${method} 超时`));
      }, 30_000);
      this.pending.set(id, { resolve, reject, timer });
      this.ws.send(JSON.stringify({ v: 1, iv: iv.toString("base64url"), ct: ct.toString("base64url") }));
    });
  }

  close() {
    try {
      this.ws?.close();
    } catch {
      /* 忽略 */
    }
  }
}

// ---------------------------------------------------------------- 主流程

let exitCode = 0;
try {
  if (!(await waitForServices(startServices()))) throw new Error(`本机测试服务未就绪，日志位于 ${TMP}`);

  const email = `loopback-${Date.now()}@myagent.dev`;
  await relayJson("POST", "/v1/auth/email-code/send", { email });
  let code = "";
  for (let i = 0; i < 60 && !code; i++) {
    const log = fs.readFileSync(RELAY_LOG, "utf8");
    code = new RegExp(`验证码 → ${email.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}: (\\d{6})`).exec(log)?.[1] ?? "";
    if (!code) await sleep(500);
  }
  if (!code) throw new Error("未在 relay 日志里找到验证码");
  const session = await relayJson("POST", "/v1/auth/email-code/login", { email, code, deviceName: "loopback" });
  check("邮箱验证码登录", Boolean(session.accessToken && session.refreshToken));

  const daemon = daemonClient();
  await daemon.send("system.ping");
  await daemon.send("cloud.session", { cloudUrl: RELAY, session });
  await daemon.send("settings.update", {
    patch: { remote: { enabled: true, allowDispatch: true, allowApprovals: true, allowedProjects: [], e2eeV2: "on" } }
  });

  const status0 = await daemon.send("remote.status");
  check(
    "status 暴露协议版本与能力位",
    status0.protocolVersion === sdk.REMOTE_PROTOCOL_VERSION &&
      status0.minClientProtocolVersion === sdk.REMOTE_MIN_CLIENT_PROTOCOL_VERSION &&
      sdk.REMOTE_CAPABILITIES.every(capability => status0.capabilities?.includes(capability)),
    JSON.stringify({ protocolVersion: status0.protocolVersion, capabilities: status0.capabilities })
  );

  // ---- v2 配对 + 握手
  const pair2 = await daemon.send("remote.pair");
  check("v2 配对链接使用 #pk= 长期公钥", pair2.offerVersion === 2 && /#pk=/.test(pair2.url) && !/#k=/.test(pair2.url));
  const pinnedFromLink = /#pk=([A-Za-z0-9_-]+)/.exec(pair2.url)?.[1] ?? "";
  const pinnedB64 = Buffer.from(pinnedFromLink, "base64url").toString("base64");
  const claim2 = await relayJson("POST", "/v1/remote/pairings/claim", { code: pair2.code, clientName: "loopback" }, session.accessToken);
  check("兑换回传的宿主公钥与链接 pin 一致", claim2.hostPublicKeyB64 === pinnedB64 && claim2.protocolVersion === 2);

  const client = new V2Client(
    `${RELAY.replace(/^http/, "ws")}/v1/remote/ws?role=client&token=${encodeURIComponent(claim2.clientToken)}&protocol=2`,
    pinnedB64,
    claim2.hostId
  );
  client.pairingId = claim2.pairingId;
  await client.connect();
  check("v2 握手 + 密文鉴权通过", client.authenticated === true, `capabilities=${(client.capabilities ?? []).join(",")}`);

  const ping = await client.request("system.ping");
  check("端到端加密 RPC（system.ping）", ping?.status === "alive", JSON.stringify(ping).slice(0, 80));

  // ---- 快照 + 行增量
  const full = await client.request("task.list", { limit: 20, acceptRowDelta: true });
  check("快照全量（无 afterSnapshotId）", Array.isArray(full.rows) && typeof full.snapshotId === "string", `snapshotId=${full.snapshotId}`);
  const unchanged = await client.request("task.list", { limit: 20, acceptRowDelta: true, afterSnapshotId: full.snapshotId });
  check("快照未变化时只回 unchanged", unchanged.unchanged === true && unchanged.rows === undefined);
  await client.request("task.start", { prompt: "回环联调任务", workspace: path.join(TMP, "workspace"), isolation: "local" });
  await sleep(600);
  const delta = await client.request("task.list", { limit: 20, acceptRowDelta: true, afterSnapshotId: full.snapshotId });
  check(
    "行增量（delta.upserts / order）",
    Boolean(delta.delta && delta.delta.upserts.length > 0 && Array.isArray(delta.order)),
    `upserts=${delta.delta?.upserts.length} order=${delta.order?.length}`
  );
  const fallback = await client.request("task.list", { limit: 20, acceptRowDelta: true, afterSnapshotId: "unknown-snapshot" });
  check("快照未命中回落全量", Array.isArray(fallback.rows) && fallback.rows.length > 0);

  // ---- 事件流订阅 + ack
  const subscribe = await client.request("remote.subscribe", { capabilities: ["remote.events.ack.v1"] });
  check("事件流订阅返回 streamToken", typeof subscribe.streamToken === "string" && subscribe.capabilities.includes("remote.events.ack.v1"));
  const ack = await client.request("remote.ack", { streamToken: subscribe.streamToken, seq: subscribe.headSeq });
  check("ack 推进游标", ack.lastAckedSeq === subscribe.headSeq);
  let capabilityDenied = "";
  try {
    await client.request("remote.subscribe", { capabilities: ["remote.tasks.snapshot.v1"] });
  } catch (err) {
    capabilityDenied = err instanceof Error ? err.message : String(err);
  }
  check("未声明 ack 能力位时订阅被拒（-34015）", capabilityDenied.includes("-34015"), capabilityDenied);

  // ---- 终端镜像 + 输入租约
  const created = await daemon.send("terminal.create", { cwd: path.join(TMP, "workspace"), cols: 80, rows: 24 });
  check("桌面端创建交互终端", Boolean(created?.terminalId), String(created?.terminalId));
  const terminalList = await client.request("terminal.list", {});
  check(
    "远控列出终端",
    Array.isArray(terminalList?.terminals) && terminalList.terminals.some((item) => item.terminalId === created.terminalId)
  );

  let deniedInput = "";
  try {
    await client.request("terminal.input", { terminalId: created.terminalId, data: "echo hi\r" });
  } catch (err) {
    deniedInput = err instanceof Error ? err.message : String(err);
  }
  check("未持租约写入被拒（-32001）", deniedInput.includes("-32001"), deniedInput);

  const attached = await client.request("terminal.attach", { terminalId: created.terminalId });
  check(
    "挂载终端并回放快照",
    attached?.terminalId === created.terminalId && typeof attached.snapshot === "string",
    `snapshot=${String(attached?.snapshot ?? "").length} 字节`
  );

  const lease = await client.request("terminal.claimInput", { terminalId: created.terminalId, clientId: "loopback" });
  check("申请输入租约成功", lease?.granted === true && lease.holder === "loopback", JSON.stringify(lease));
  const wrote = await client.request("terminal.input", { terminalId: created.terminalId, data: "echo loopback-ok\r" });
  check("持租约写入成功", wrote?.ok === true);
  await sleep(800);
  check(
    "收到已挂载终端的输出",
    client.events.some((event) => event.type === "terminal.output" && event.terminalId === created.terminalId)
  );
  const released = await client.request("terminal.releaseInput", { terminalId: created.terminalId });
  check("释放输入租约", released?.released === true);
  await client.request("terminal.detach", { terminalId: created.terminalId }).catch(() => undefined);
  await daemon.send("terminal.close", { terminalId: created.terminalId }).catch(() => undefined);

  // ---- 推送凭证注册（真正投递由宿主在手机离线时调 Expo Push Service）
  const registered = await client.request("notifications.registerPush", {
    token: "ExponentPushToken[loopback]",
    platform: "ios",
    clientName: "loopback"
  });
  check("注册推送凭证", registered?.registered === true);
  const unregistered = await client.request("notifications.unregisterPush", {});
  check("注销推送凭证", unregistered?.unregistered === true);

  // ---- 重放旧 counter（宿主会断开该配对链路并按退避重连，后续用例需等宿主回到中继）
  const replayClient = new V2Client(
    `${RELAY.replace(/^http/, "ws")}/v1/remote/ws?role=client&token=${encodeURIComponent(claim2.clientToken)}&protocol=2`,
    pinnedB64,
    claim2.hostId
  );
  replayClient.pairingId = claim2.pairingId;
  await replayClient.connect();
  await replayClient.replayFirstFrame();
  await sleep(800);
  check("重放同 counter 的帧被拒（-34012）", String(replayClient.lastReject ?? "").includes("-34012"), String(replayClient.lastReject));
  replayClient.close();

  const waitHostConnected = async () => {
    for (let i = 0; i < 60; i++) {
      const status = await daemon.send("remote.status");
      if (status.connected) return true;
      await sleep(500);
    }
    return false;
  };
  await waitHostConnected();

  // ---- hello 多一个字段被宿主拒绝
  const extraField = new WebSocket(
    `${RELAY.replace(/^http/, "ws")}/v1/remote/ws?role=client&token=${encodeURIComponent(claim2.clientToken)}&protocol=2`
  );
  await new Promise((resolve, reject) => {
    extraField.on("open", () => resolve());
    extraField.on("error", () => reject(new Error("连接失败")));
  });
  const rejectPromise = new Promise((resolve) => {
    extraField.on("message", (raw) => {
      const frame = JSON.parse(String(raw));
      if (frame.type === "e2ee_reject") resolve(`${frame.reason}/${frame.code}`);
    });
  });
  extraField.send(JSON.stringify({ ...client.session.hello, extra: 1 }));
  const extraRejected = await Promise.race([rejectPromise, sleep(5000).then(() => "timeout")]);
  check("hello 多一个字段被宿主拒绝", String(extraRejected).startsWith("malformed"), String(extraRejected));
  extraField.close();
  await waitHostConnected();

  // ---- 篡改 transcriptHash 的鉴权被拒
  const tampered = new V2Client(
    `${RELAY.replace(/^http/, "ws")}/v1/remote/ws?role=client&token=${encodeURIComponent(claim2.clientToken)}&protocol=2`,
    pinnedB64,
    claim2.hostId
  );
  tampered.pairingId = claim2.pairingId;
  tampered.authTamper = true;
  await tampered.connect().catch(() => undefined);
  check(
    "篡改 transcriptHash 的鉴权被拒（bad-transcript）",
    String(tampered.lastReject ?? "").includes("bad-transcript"),
    String(tampered.lastReject)
  );
  tampered.close();
  await waitHostConnected();

  // ---- v1 回落
  await daemon.send("settings.update", {
    patch: { remote: { enabled: true, allowDispatch: true, allowApprovals: true, allowedProjects: [], e2eeV2: "off" } }
  });
  const pair1 = await daemon.send("remote.pair");
  check("v1 配对链接仍使用 #k= 静态密钥", pair1.offerVersion === 1 && /#k=/.test(pair1.url));
  const claim1 = await relayJson("POST", "/v1/remote/pairings/claim", { code: pair1.code, clientName: "loopback-v1" }, session.accessToken);
  const v1 = new V1Client(
    `${RELAY.replace(/^http/, "ws")}/v1/remote/ws?role=client&token=${encodeURIComponent(claim1.clientToken)}`,
    /#k=([A-Za-z0-9_-]+)/.exec(pair1.url)?.[1] ?? ""
  );
  await v1.connect();
  const v1Ping = await v1.request("system.ping");
  check("v1 回落链路可用", v1Ping?.status === "alive");

  // ---- latch：锁定 v2 后拒绝 v1 帧
  await daemon.send("settings.update", {
    patch: { remote: { enabled: true, allowDispatch: true, allowApprovals: true, allowedProjects: [], e2eeV2: "only" } }
  });
  await sleep(500);
  const v1AfterLatch = new V1Client(
    `${RELAY.replace(/^http/, "ws")}/v1/remote/ws?role=client&token=${encodeURIComponent(claim1.clientToken)}`,
    /#k=([A-Za-z0-9_-]+)/.exec(pair1.url)?.[1] ?? ""
  );
  await v1AfterLatch.connect();
  let latchError = "";
  try {
    await v1AfterLatch.request("system.ping");
  } catch (err) {
    latchError = err instanceof Error ? err.message : String(err);
  }
  check("latch 后 v1 帧被拒（legacy-disabled）", v1AfterLatch.rejects.some((item) => item.startsWith("legacy-disabled")), v1AfterLatch.rejects.join(","));
  v1AfterLatch.close();
  v1.close();

  const status1 = await daemon.send("remote.status");
  check("status 显示 latchV2 与公钥指纹", status1.e2ee?.latchV2 === true && typeof status1.e2ee?.hostPublicKeyFingerprint === "string", JSON.stringify(status1.e2ee));

  // ---- 中继不落明文方法名
  const relayLog = fs.readFileSync(RELAY_LOG, "utf8");
  check("中继日志不出现业务方法名明文", !relayLog.includes("task.list") && !relayLog.includes("system.ping"));

  client.close();
  daemon.close();
} catch (err) {
  console.error("联调中断：", err);
  exitCode = 1;
} finally {
  await stopAll();
  if (!exitCode && results.every(result => result.ok)) {
    await fs.promises.rm(TMP, { recursive: true, force: true, maxRetries: 3 });
  }
}

const failed = results.filter((item) => !item.ok);
console.log(`\n共 ${results.length} 项，失败 ${failed.length} 项`);
if (failed.length > 0) {
  for (const item of failed) console.log(` - ${item.name}${item.detail ? `：${item.detail}` : ""}`);
  exitCode = 1;
}
process.exit(exitCode);
