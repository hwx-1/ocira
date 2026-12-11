import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { BotWebhookResult, BotWebhookStatus } from "@myagent/protocol-sdk";
import { daemonDb } from "../db/sqlite.js";
import { buildExternalEventBlock } from "./bot-store.js";
import { webhookMatches, type BotRuntime } from "./bot-runtime.js";

const MAX_BODY_BYTES = 256 * 1024;
const TIMESTAMP_WINDOW_MS = 5 * 60_000;
const RATE_WINDOW_MS = 60_000;
const RATE_MAX = 60;

export const webhookConfig = {
  enabled: process.env.BOT_WEBHOOK_ENABLED !== "0",
  host: process.env.BOT_WEBHOOK_HOST || "127.0.0.1",
  port: Number(process.env.BOT_WEBHOOK_PORT || 9537)
};

export function webhookPublicBaseUrl(): string {
  return (process.env.BOT_WEBHOOK_PUBLIC_BASE_URL || `http://127.0.0.1:${webhookConfig.port}`).replace(/\/$/, "");
}

function safeEqual(a: string, b: string): boolean {
  const ba = Buffer.from(a);
  const bb = Buffer.from(b);
  if (ba.length !== bb.length) return false;
  return timingSafeEqual(ba, bb);
}

export function verifyWebhookSignature(secret: string, timestamp: string, rawBody: string, signature: string, now = Date.now()): { ok: boolean; reason?: string } {
  const ts = Number(timestamp);
  if (!timestamp || !Number.isFinite(ts)) return { ok: false, reason: "缺少有效 X-MyAgent-Timestamp" };
  if (Math.abs(now - ts) > TIMESTAMP_WINDOW_MS) return { ok: false, reason: "时间戳超出 5 分钟窗口" };
  const provided = signature.startsWith("sha256=") ? signature.slice(7) : signature;
  if (!/^[a-f0-9]{64}$/i.test(provided)) return { ok: false, reason: "缺少有效 X-MyAgent-Signature" };
  const expected = createHmac("sha256", secret).update(`${timestamp}.${rawBody}`).digest("hex");
  return safeEqual(provided.toLowerCase(), expected) ? { ok: true } : { ok: false, reason: "签名不匹配" };
}

function eventNameOf(payload: unknown, headers: Record<string, string | string[] | undefined>): string | null {
  const headerEvent = headers["x-github-event"] || headers["x-linear-event"] || headers["x-slack-event"];
  if (typeof headerEvent === "string" && headerEvent) return headerEvent;
  if (payload && typeof payload === "object" && !Array.isArray(payload)) {
    const record = payload as Record<string, unknown>;
    for (const key of ["event", "type", "action"]) {
      if (typeof record[key] === "string") return record[key] as string;
    }
  }
  return null;
}

function deliveryIdOf(payload: unknown, headers: Record<string, string | string[] | undefined>): string {
  const header = headers["x-myagent-delivery-id"] || headers["x-github-delivery"];
  if (typeof header === "string" && header.trim()) return header.trim().slice(0, 160);
  if (payload && typeof payload === "object" && !Array.isArray(payload)) {
    const id = (payload as Record<string, unknown>).deliveryId ?? (payload as Record<string, unknown>).delivery_id;
    if (typeof id === "string" && id.trim()) return id.trim().slice(0, 160);
  }
  // 无调用方投递 ID 时只生成请求级唯一值；防重放由独立的 requestHash 负责，不能把相同合法事件误合并。
  return `request_${randomUUID()}`;
}

class BotWebhookServer {
  private server: Server | null = null;
  private runtime: BotRuntime | null = null;
  private running = false;
  private lastError: string | null = null;
  private hits = new Map<string, number[]>();

  public async start(runtime: BotRuntime): Promise<void> {
    this.runtime = runtime;
    if (!webhookConfig.enabled || this.server) return;
    const server = createServer((req, res) => { void this.handle(req, res); });
    this.server = server;
    await new Promise<void>((resolve, reject) => {
      server.once("listening", () => {
        this.running = true;
        this.lastError = null;
        console.log(`[Bots] Webhook 入口监听 http://${webhookConfig.host}:${webhookConfig.port}`);
        resolve();
      });
      server.once("error", (err) => {
        this.lastError = err.message;
        this.running = false;
        reject(err);
      });
      server.listen(webhookConfig.port, webhookConfig.host);
    });
  }

  public async stop(): Promise<void> {
    const server = this.server;
    this.server = null;
    this.running = false;
    if (!server) return;
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  public status(): BotWebhookStatus {
    return {
      enabled: webhookConfig.enabled,
      running: this.running,
      lastError: this.lastError,
      host: webhookConfig.host,
      port: webhookConfig.port,
      baseUrl: `http://${webhookConfig.host}:${webhookConfig.port}`,
      publicBaseUrl: webhookPublicBaseUrl()
    };
  }

  private rateLimited(token: string, now: number): boolean {
    const hits = (this.hits.get(token) ?? []).filter((t) => t > now - RATE_WINDOW_MS);
    if (hits.length >= RATE_MAX) {
      this.hits.set(token, hits);
      return true;
    }
    hits.push(now);
    this.hits.set(token, hits);
    if (this.hits.size > 1000) {
      for (const [key, values] of this.hits) {
        if (!values.some((t) => t > now - RATE_WINDOW_MS)) this.hits.delete(key);
      }
    }
    return false;
  }

  private async readRawBody(req: import("node:http").IncomingMessage): Promise<string> {
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of req) {
      const buffer = chunk as Buffer;
      size += buffer.length;
      if (size > MAX_BODY_BYTES) {
        const error = new Error("请求体超过 256 KiB") as Error & { status?: number };
        error.status = 413;
        throw error;
      }
      chunks.push(buffer);
    }
    return Buffer.concat(chunks).toString("utf8");
  }

  private send(res: import("node:http").ServerResponse, status: number, body: BotWebhookResult & { error?: string }) {
    res.writeHead(status, {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff"
    });
    res.end(JSON.stringify(body));
  }

  private async handle(req: import("node:http").IncomingMessage, res: import("node:http").ServerResponse) {
    const url = new URL(req.url ?? "/", "http://localhost");
    if (req.method === "GET" && url.pathname === "/healthz") {
      this.send(res, 200, { runId: null, status: "accepted" });
      return;
    }
    const match = url.pathname.match(/^\/v1\/bots\/webhooks\/([A-Za-z0-9_-]{20,128})$/);
    if (req.method !== "POST" || !match) {
      this.send(res, 404, { runId: null, status: "ignored", error: "Not Found" });
      return;
    }
    const token = match[1];
    try {
      const automation = daemonDb.getBotAutomationByToken(token);
      // 不区分 token 不存在、停用或删除，统一 401，避免枚举。
      if (!automation || automation.trigger_type !== "webhook" || !automation.enabled || !automation.webhook_signing_key) {
        this.send(res, 401, { runId: null, status: "ignored", error: "Webhook 无效或已停用" });
        return;
      }
      if (!automation.bot_id || !daemonDb.getBot(automation.bot_id)?.enabled) {
        this.send(res, 401, { runId: null, status: "ignored", error: "Bot 无效或已停用" });
        return;
      }
      if (this.rateLimited(token, Date.now())) {
        this.send(res, 429, { runId: null, status: "ignored", error: "请求过于频繁" });
        return;
      }
      const rawBody = await this.readRawBody(req);
      const headers = req.headers;
      const timestamp = String(headers["x-myagent-timestamp"] ?? "");
      const signature = String(headers["x-myagent-signature"] ?? "");
      if (automation.require_signature) {
        const verified = verifyWebhookSignature(automation.webhook_signing_key, timestamp, rawBody, signature);
        if (!verified.ok) {
          this.send(res, 401, { runId: null, status: "ignored", error: verified.reason });
          return;
        }
      }
      let payload: unknown = {};
      if (rawBody.trim()) {
        try { payload = JSON.parse(rawBody); } catch { payload = { text: rawBody }; }
      }
      const eventName = eventNameOf(payload, headers);
      const deliveryId = deliveryIdOf(payload, headers);
      // 签名时间戳 + 原文构成请求指纹，独立于可随意更换的 delivery ID。
      // 未启用签名时没有可信时间戳，不做请求指纹去重；调用方应提供唯一 delivery ID。
      const requestHash = automation.require_signature
        ? createHmac("sha256", automation.webhook_signing_key).update(`${timestamp}.${rawBody}`).digest("hex")
        : null;
      const filter = (() => {
        try { return JSON.parse(automation.webhook_filter || "{}"); } catch { return {}; }
      })();
      if (!webhookMatches(filter, payload, eventName)) {
        daemonDb.recordBotWebhookDelivery({ automationId: automation.id, deliveryId, status: "ignored" });
        this.send(res, 202, { runId: null, status: "ignored", reason: "事件不符合过滤条件" });
        return;
      }
      const duplicateResponse = async (runId: string | null) => {
        let existing = runId ? daemonDb.getBotRun(runId) : undefined;
        if (!existing) existing = daemonDb.getBotRunByDelivery(automation.id, deliveryId);
        for (let i = 0; i < 20 && !existing; i++) {
          await new Promise((resolve) => setTimeout(resolve, 25));
          existing = daemonDb.getBotRunByDelivery(automation.id, deliveryId);
        }
        this.send(res, 200, {
          runId: existing?.id ?? runId,
          status: existing?.status ?? "duplicate",
          duplicate: true
        });
      };
      if (requestHash) {
        const replay = daemonDb.findBotWebhookRequest(automation.id, requestHash);
        if (replay) {
          await duplicateResponse(replay.run_id);
          return;
        }
      }
      if (!daemonDb.recordBotWebhookDelivery({ automationId: automation.id, deliveryId, requestHash, status: "received" })) {
        await duplicateResponse(null);
        return;
      }
      if (!this.runtime) throw new Error("Bot 运行时尚未就绪");
      const result = this.runtime.trigger({
        automationId: automation.id,
        source: "webhook",
        deliveryId,
        eventName,
        externalEvent: buildExternalEventBlock({
          source: "generic-webhook",
          eventName,
          deliveryId,
          remoteAddress: req.socket.remoteAddress,
          body: rawBody || "{}"
        })
      });
      if (requestHash) daemonDb.updateBotWebhookDeliveryRun(automation.id, requestHash, result.run.id);
      this.send(res, result.duplicated ? 200 : 202, {
        runId: result.run.id,
        status: result.run.status,
        duplicate: result.duplicated === true
      });
    } catch (err) {
      const status = (err as { status?: number }).status ?? 400;
      const message = status === 413 ? String((err as Error).message) : "Webhook 请求无法处理";
      if (status >= 500) console.error(`[Bots] Webhook 处理失败: ${String(err)}`);
      this.send(res, status, { runId: null, status: "ignored", error: message });
    }
  }
}

export const botWebhookServer = new BotWebhookServer();
