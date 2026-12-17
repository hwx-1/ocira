import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { BotWebhookResult, BotWebhookStatus, BotWebhookFilter } from "@myagent/protocol-sdk";
import { daemonDb } from "../db/sqlite.js";
import { buildExternalEventBlock } from "./bot-store.js";
import { DuplicateWebhookDelivery, webhookMatches, type BotRuntime } from "./bot-runtime.js";
import { checkFromEvent, checkIsCurrent, checkKey, requireCheckPolicy, validGitHubSignature } from "./github-check.js";
import { verifyProjectCommit } from "../sandbox/git-worktree.js";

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

  private async readRawBody(req: import("node:http").IncomingMessage): Promise<Buffer> {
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
    return Buffer.concat(chunks);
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
      const bytes = await this.readRawBody(req);
      const rawBody = bytes.toString("utf8");
      const headers = req.headers;
      const timestamp = String(headers["x-myagent-timestamp"] ?? "");
      const signature = String(headers["x-myagent-signature"] ?? "");
      const filter = JSON.parse(automation.webhook_filter || "{}") as BotWebhookFilter;
      const target = filter.gitHubCheck;
      if (target !== undefined) {
        requireCheckPolicy(automation);
        if (!target || !validGitHubSignature(automation.webhook_signing_key, bytes, String(headers["x-hub-signature-256"] ?? ""))) {
          this.send(res, 401, { runId: null, status: "ignored", error: "GitHub 签名无效" });
          return;
        }
        if (headers["x-github-event"] !== "check_run") {
          this.send(res, 202, { runId: null, status: "ignored", reason: "仅接收 check_run 事件" });
          return;
        }
      } else if (automation.require_signature) {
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
      const deliveryId = target ? String(headers["x-github-delivery"] ?? "") : deliveryIdOf(payload, headers);
      if (target && !/^[a-zA-Z0-9-]{1,160}$/.test(deliveryId)) {
        this.send(res, 202, { runId: null, status: "ignored", reason: "无效投递编号" });
        return;
      }
      // Separate transport replay detection from content identity: a valid retry can
      // carry a new signature timestamp, but must not change the event or body.
      const contentHash = createHmac("sha256", automation.webhook_signing_key)
        .update(JSON.stringify([eventName])).update(bytes).digest("hex");
      const check = target && checkFromEvent(target, payload);
      // Native events can be redelivered under another ID, including a fresh check run for the same commit.
      const requestHash = check ? checkKey(check) : automation.require_signature
        ? createHmac("sha256", automation.webhook_signing_key).update(`${timestamp}.${rawBody}`).digest("hex")
        : null;
      const replyToDuplicate = () => {
        const receipt = daemonDb.getBotWebhookReceipt(automation.id, deliveryId, requestHash);
        if (!receipt) return false;
        if (receipt.delivery_id === deliveryId && (receipt.content_hash
          ? receipt.content_hash !== contentHash : !!target || !requestHash || receipt.request_hash !== requestHash)) {
          this.send(res, 409, { runId: null, status: "ignored", reason: "投递编号的内容已变化或缺少可核对的原始指纹" });
          return true;
        }
        const existing = receipt.run_id
          ? daemonDb.getBotRun(receipt.run_id)
          : daemonDb.getBotRunByDelivery(automation.id, receipt.delivery_id);
        const runId = existing?.id ?? receipt.run_id;
        if (!runId && receipt.status !== "ignored") {
          // Old releases recorded the delivery separately. A missing run may also mean
          // its history was pruned. Never redispatch an operation with an unknown outcome.
          this.send(res, 409, { runId: null, status: "ignored", reason: "旧投递缺少运行回执，请人工核对原任务" });
        } else {
          if (receipt.delivery_id !== deliveryId) {
            // Remember aliases too: replaying an already-deduped delivery ID
            // with different content must not create a second operation.
            if (!daemonDb.recordBotWebhookDelivery({ automationId: automation.id, deliveryId, contentHash,
                requestHash, runId, status: receipt.status === "ignored" ? "ignored" : "alias" })) {
              this.send(res, 409, { runId: null, status: "ignored", reason: "投递编号已登记，请核对原事件" });
              return true;
            }
          }
          this.send(res, 200, {
            runId, status: existing?.status ?? (receipt.status === "ignored" ? "ignored" : "duplicate"), duplicate: true
          });
        }
        return true;
      };
      if (replyToDuplicate()) return;
      if (target && !check) {
        this.send(res, 202, { runId: null, status: "ignored", reason: "不属于当前目标的检查失败" });
        return;
      }
      if (!webhookMatches(filter, payload, eventName)) {
        daemonDb.recordBotWebhookDelivery({ automationId: automation.id, deliveryId, contentHash, status: "ignored" });
        this.send(res, 202, { runId: null, status: "ignored", reason: "事件不符合过滤条件" });
        return;
      }
      if (check) {
        if (!await checkIsCurrent(check)) {
          this.send(res, 202, { runId: null, status: "ignored", reason: "已过期的 PR 或检查结果" });
          return;
        }
        // A second request can have completed while awaiting the read-only API.
        if (replyToDuplicate()) return;
      }
      const current = daemonDb.getBotAutomationByToken(token);
      if (!current?.enabled || current.id !== automation.id || current.require_signature !== automation.require_signature ||
        current.project_path !== automation.project_path || current.isolation !== automation.isolation ||
        current.group_id !== automation.group_id || current.prompt !== automation.prompt ||
        current.webhook_signing_key !== automation.webhook_signing_key || current.webhook_filter !== automation.webhook_filter ||
        !daemonDb.getBot(current.bot_id)?.enabled) {
        this.send(res, 401, { runId: null, status: "ignored", error: "自动化配置已变化" });
        return;
      }
      if (check) {
        if (daemonDb.hasActiveBotRun(automation.id)) {
          this.send(res, 409, { runId: null, status: "ignored", reason: "已有活动任务，请在结束后重新投递" });
          return;
        }
        try { verifyProjectCommit(current.project_path!, check); }
        catch {
          this.send(res, 409, { runId: null, status: "ignored", reason: "请核对本地仓库并同步对应提交后重新投递" });
          return;
        }
      }
      if (!this.runtime) throw Object.assign(new Error("Bot 运行时尚未就绪"), { status: 503 });
      let result: ReturnType<BotRuntime["trigger"]>;
      try {
        result = this.runtime.trigger({
          automationId: automation.id,
          source: "webhook",
          deliveryId,
          requestHash, contentHash,
          eventName,
          gitHubCheck: check,
          externalEvent: buildExternalEventBlock({
            source: check ? "github-check" : "generic-webhook",
            eventName,
            deliveryId,
            remoteAddress: check ? undefined : req.socket.remoteAddress,
            body: check ? JSON.stringify({ ...check, conclusion: "failure" }) : rawBody || "{}"
          })
        });
      } catch (error) {
        if (error instanceof DuplicateWebhookDelivery && replyToDuplicate()) return;
        throw Object.assign(new Error("暂时无法登记 Webhook 运行", { cause: error }), { status: 503 });
      }
      this.send(res, result.duplicated ? 200 : 202, {
        runId: result.run.id,
        status: result.run.status,
        duplicate: result.duplicated === true
      });
    } catch (err) {
      const { code, status: explicitStatus } = err as { code?: string; status?: number };
      const storageError = typeof code === "string" && code.startsWith("SQLITE_");
      const status = explicitStatus ?? (storageError ? 503 : 400);
      const message = status === 413 ? String((err as Error).message) : "Webhook 请求无法处理";
      if (status >= 500) console.error(`[Bots] Webhook 处理失败: ${storageError ? code : String(err)}`);
      this.send(res, status, { runId: null, status: "ignored", error: message });
    }
  }
}

export const botWebhookServer = new BotWebhookServer();
