import fs from "node:fs";
import path from "node:path";
import type { IncomingMessage, ServerResponse } from "node:http";
import { z } from "zod";
import { BILLING_ERRORS, CLOUD_ERRORS, type BillingModelPrice } from "@myagent/protocol-sdk";
import { AccountService, CloudApiError } from "../auth/service.js";
import { verifyAccessToken } from "../auth/tokens.js";
import type { BillingService } from "../billing/service.js";
import { relayConfig } from "../config.js";

/**
 * official-cloud 云网关（OpenAI 兼容）。
 *
 * 安全红线：平台厂商 Key 只存本服务（official-models.json / 环境变量注入），绝不下发。
 * 用户侧（本地 Daemon 的 official-cloud 通道 / Web）只持有平台签发的 token：
 * - accessToken（JWT，Web 短期会话）
 * - deviceToken（设备长期凭证，与中继接入同一枚，Daemon 通道 apiKey 直接填它）
 *
 * 计费：请求前预检余额（免费模型放行）；请求后按上游 usage 计量，
 * 以「每 1K token 折算算力点」原子扣减并落用量账本。BYOK 不经本网关，永远免费。
 */

const UpstreamModelSchema = z.object({
  /** 对外逻辑模型 id（用户请求体里的 model） */
  id: z.string().min(1),
  displayName: z.string().min(1),
  /** 上游 OpenAI 兼容 base URL（含 /v1） */
  baseUrl: z.string().url(),
  /** 平台厂商 Key（仅服务端持有） */
  apiKey: z.string().min(1),
  /** 上游真实模型名 */
  upstreamModel: z.string().min(1),
  /** 每 1K 输入 token 算力点单价；0/0 = 免费模型 */
  inputPer1k: z.number().min(0).default(0),
  outputPer1k: z.number().min(0).default(0),
  enabled: z.boolean().default(true)
});
export type UpstreamModel = z.infer<typeof UpstreamModelSchema>;

const GatewayConfigSchema = z.object({ models: z.array(UpstreamModelSchema).default([]) });

const MAX_CHAT_BODY_BYTES = 4 * 1024 * 1024;
const STREAM_TIMEOUT_MS = 10 * 60_000;
const REQUEST_TIMEOUT_MS = 3 * 60_000;

function loadUpstreams(): UpstreamModel[] {
  const file = process.env.OFFICIAL_MODELS_CONFIG || path.join(relayConfig.homeDir, "official-models.json");
  if (!fs.existsSync(file)) {
    console.log(`[CloudRelay] 云网关未配置模型供给（${file} 不存在），/v1/ai 返回空目录`);
    return [];
  }
  try {
    const parsed = GatewayConfigSchema.parse(JSON.parse(fs.readFileSync(file, "utf8")));
    console.log(`[CloudRelay] 云网关已加载 ${parsed.models.length} 个官方模型供给`);
    return parsed.models;
  } catch (err) {
    console.error(`[CloudRelay] 云网关配置解析失败（${file}）:`, err instanceof Error ? err.message : err);
    return [];
  }
}

interface GatewayIdentity {
  userId: string;
  deviceId: string | null;
}

function sendJson(res: ServerResponse, status: number, data: unknown) {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(data));
}

function sendError(res: ServerResponse, status: number, code: number, message: string) {
  // OpenAI 风格错误体，Daemon 侧 openai-compatible 适配可直接透出
  sendJson(res, status, { error: { code, message, type: "myagent_gateway_error" } });
}

async function readChatBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > MAX_CHAT_BODY_BYTES) throw new CloudApiError(-32600, 413, "请求体过大");
    chunks.push(chunk as Buffer);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
  } catch {
    throw new CloudApiError(-32600, 400, "请求体不是合法 JSON");
  }
}

export class AiGateway {
  private models: UpstreamModel[];

  constructor(private accounts: AccountService, private billing: BillingService) {
    this.models = loadUpstreams();
  }

  public getPricing(): BillingModelPrice[] {
    return this.models
      .filter((m) => m.enabled)
      .map((m) => ({
        modelId: m.id,
        displayName: m.displayName,
        inputPer1k: m.inputPer1k,
        outputPer1k: m.outputPer1k,
        free: m.inputPer1k === 0 && m.outputPer1k === 0
      }));
  }

  /** Bearer token → 用户身份：accessToken（Web）或 deviceToken（Daemon） */
  private async authenticate(req: IncomingMessage): Promise<GatewayIdentity> {
    const header = req.headers.authorization ?? "";
    const token = header.startsWith("Bearer ") ? header.slice(7) : "";
    if (!token) throw new CloudApiError(CLOUD_ERRORS.UNAUTHORIZED, 401, "缺少 Bearer token");
    const claims = await verifyAccessToken(token);
    if (claims) return { userId: claims.sub, deviceId: null };
    const device = await this.accounts.findDeviceByToken(token);
    if (device) return { userId: device.user_id, deviceId: device.id };
    throw new CloudApiError(CLOUD_ERRORS.UNAUTHORIZED, 401, "token 无效或已撤销");
  }

  /** GET /v1/ai/models — OpenAI 兼容模型目录 */
  public async handleModels(req: IncomingMessage, res: ServerResponse) {
    await this.authenticate(req);
    sendJson(res, 200, {
      object: "list",
      data: this.models
        .filter((m) => m.enabled)
        .map((m) => ({
          id: m.id,
          object: "model",
          owned_by: "myagent-official",
          display_name: m.displayName,
          pricing: { input_per_1k: m.inputPer1k, output_per_1k: m.outputPer1k }
        }))
    });
  }

  /** POST /v1/ai/chat/completions — OpenAI 兼容对话（支持 SSE 流式） */
  public async handleChat(req: IncomingMessage, res: ServerResponse) {
    const identity = await this.authenticate(req);
    const body = await readChatBody(req);
    const modelId = typeof body.model === "string" ? body.model : "";
    const model = this.models.find((m) => m.id === modelId && m.enabled);
    if (!model) {
      throw new CloudApiError(BILLING_ERRORS.MODEL_NOT_AVAILABLE, 404, `云网关未提供模型 "${modelId}"，请查看 /v1/ai/models`);
    }

    const free = model.inputPer1k === 0 && model.outputPer1k === 0;
    await this.billing.assertCanUse(identity.userId, free);

    const stream = body.stream === true;
    const upstreamBody: Record<string, unknown> = { ...body, model: model.upstreamModel };
    if (stream) {
      upstreamBody.stream_options = { ...(body.stream_options as Record<string, unknown> | undefined), include_usage: true };
    }

    const startedAt = Date.now();
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), stream ? STREAM_TIMEOUT_MS : REQUEST_TIMEOUT_MS);
    // 客户端断开 → 立即中止上游，停止烧平台 Key
    req.on("close", () => {
      if (!res.writableEnded) controller.abort();
    });

    let upstream: Response;
    try {
      upstream = await fetch(`${model.baseUrl.replace(/\/$/, "")}/chat/completions`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${model.apiKey}` },
        body: JSON.stringify(upstreamBody),
        signal: controller.signal
      });
    } catch (err) {
      clearTimeout(timeout);
      await this.billing.recordUsage({
        userId: identity.userId,
        deviceId: identity.deviceId,
        modelId: model.id,
        upstreamModel: model.upstreamModel,
        inputTokens: 0,
        outputTokens: 0,
        credits: 0,
        latencyMs: Date.now() - startedAt,
        status: controller.signal.aborted ? "aborted" : "upstream_error"
      });
      throw new CloudApiError(-32603, 502, `上游模型服务不可达: ${err instanceof Error ? err.message : String(err)}`);
    }

    if (!upstream.ok) {
      clearTimeout(timeout);
      const text = await upstream.text().catch(() => "");
      await this.billing.recordUsage({
        userId: identity.userId,
        deviceId: identity.deviceId,
        modelId: model.id,
        upstreamModel: model.upstreamModel,
        inputTokens: 0,
        outputTokens: 0,
        credits: 0,
        latencyMs: Date.now() - startedAt,
        status: "upstream_error"
      });
      res.writeHead(upstream.status, { "Content-Type": upstream.headers.get("content-type") ?? "application/json" });
      res.end(text);
      return;
    }

    const meter = async (inputTokens: number, outputTokens: number, status: "ok" | "aborted" | "upstream_error") => {
      const credits = free ? 0 : Math.ceil((inputTokens / 1000) * model.inputPer1k + (outputTokens / 1000) * model.outputPer1k);
      const usageId = await this.billing.recordUsage({
        userId: identity.userId,
        deviceId: identity.deviceId,
        modelId: model.id,
        upstreamModel: model.upstreamModel,
        inputTokens,
        outputTokens,
        credits,
        latencyMs: Date.now() - startedAt,
        status
      });
      if (credits > 0) {
        await this.billing.charge(identity.userId, credits, usageId, `${model.id} 用量扣减`);
      }
    };

    try {
      if (!stream) {
        const json = (await upstream.json()) as { usage?: { prompt_tokens?: number; completion_tokens?: number } };
        await meter(json.usage?.prompt_tokens ?? 0, json.usage?.completion_tokens ?? 0, "ok");
        sendJson(res, 200, json);
        return;
      }

      // SSE 透传：原样转发字节流，同时旁路解析 usage 与内容长度（usage 缺失时估算兜底）
      res.writeHead(200, {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-cache",
        Connection: "keep-alive",
        "X-Accel-Buffering": "no"
      });
      const reader = upstream.body!.getReader();
      const decoder = new TextDecoder();
      let sseBuffer = "";
      let usage: { prompt_tokens?: number; completion_tokens?: number } | null = null;
      let contentChars = 0;

      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        res.write(Buffer.from(value));
        sseBuffer += decoder.decode(value, { stream: true });
        const lines = sseBuffer.split("\n");
        sseBuffer = lines.pop() ?? "";
        for (const line of lines) {
          if (!line.startsWith("data: ")) continue;
          const payload = line.slice(6).trim();
          if (!payload || payload === "[DONE]") continue;
          try {
            const obj = JSON.parse(payload) as {
              usage?: { prompt_tokens?: number; completion_tokens?: number };
              choices?: Array<{ delta?: { content?: string } }>;
            };
            if (obj.usage?.prompt_tokens != null) usage = obj.usage;
            const delta = obj.choices?.[0]?.delta?.content;
            if (typeof delta === "string") contentChars += delta.length;
          } catch {
            /* 非 JSON 心跳行忽略 */
          }
        }
      }
      res.end();
      // usage 缺失兜底：按内容字符数估算 token（≈4 字符/token），宁可粗估不可漏计
      const inputTokens = usage?.prompt_tokens ?? 0;
      const outputTokens = usage?.completion_tokens ?? Math.ceil(contentChars / 4);
      await meter(inputTokens, outputTokens, "ok");
    } catch (err) {
      if (controller.signal.aborted) {
        await meter(0, 0, "aborted").catch(() => undefined);
      } else {
        console.error("[CloudRelay] 云网关流式转发异常:", err);
        await meter(0, 0, "upstream_error").catch(() => undefined);
      }
      if (!res.writableEnded) res.end();
    } finally {
      clearTimeout(timeout);
    }
  }
}