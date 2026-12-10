import { randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { BILLING_ERRORS, CLOUD_ERRORS, type BillingModelPrice, type OfficialModelProtocol } from "@myagent/protocol-sdk";
import { CloudApiError } from "../auth/service.js";
import { verifyAccessToken } from "../auth/tokens.js";
import type { BillingService } from "../billing/service.js";
import { forwardModelStream, readModelReply, type ModelUsage } from "./model-stream.js";
import { availableChannels, channelIsReady, loadUpstreams, type UpstreamChannel } from "./upstreams.js";

const MAX_INFERENCE_BODY_BYTES = 4 * 1024 * 1024;
const FIRST_RESPONSE_TIMEOUT_MS = 30_000;
const STREAM_TIMEOUT_MS = 10 * 60_000;
const REQUEST_TIMEOUT_MS = 3 * 60_000;

interface GatewayIdentity {
  userId: string;
}

function sendJson(res: ServerResponse, status: number, data: unknown) {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(data));
}

async function readInferenceBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > MAX_INFERENCE_BODY_BYTES) throw new CloudApiError(-32600, 413, "请求体过大");
    chunks.push(chunk as Buffer);
  }
  try {
    const body: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (body === null || typeof body !== "object" || Array.isArray(body)) throw new Error();
    return body as Record<string, unknown>;
  } catch {
    throw new CloudApiError(-32600, 400, "请求体必须是 JSON 对象");
  }
}

function sendUpstream(
  channel: UpstreamChannel,
  protocol: OfficialModelProtocol,
  body: Record<string, unknown>,
  stream: boolean,
  signal: AbortSignal
) {
  const headers = new Headers({ "Content-Type": "application/json" });
  const upstreamBody: Record<string, unknown> = { ...body };
  let path: string;
  if (protocol === "gemini") {
    const action = stream ? "streamGenerateContent?alt=sse" : "generateContent";
    path = `/models/${encodeURIComponent(channel.upstreamModel)}:${action}`;
    headers.set("x-goog-api-key", channel.apiKey);
  } else {
    path = protocol === "responses" ? "/responses" : "/chat/completions";
    headers.set("Authorization", `Bearer ${channel.apiKey}`);
    upstreamBody.model = channel.upstreamModel;
    if (protocol === "chat-completions" && stream) {
      upstreamBody.stream_options = {
        ...(body.stream_options as Record<string, unknown> | undefined),
        include_usage: true
      };
    }
  }
  return fetch(`${channel.baseUrl}${path}`, {
    method: "POST", headers, body: JSON.stringify(upstreamBody), signal,
    redirect: protocol === "gemini" ? "error" : "follow"
  });
}

async function upstreamFailure(response: Response, channel: UpstreamChannel): Promise<CloudApiError> {
  const now = Date.now();
  if ([401, 402].includes(response.status)) {
    channel.account.retryAfter = Infinity;
    return new CloudApiError(-32603, 503, "上游通道的凭证或额度不可用");
  }
  if (response.status === 403) {
    channel.retryAfter = now + 60_000;
    return new CloudApiError(-32603, 503, "上游通道无权调用该模型或额度不足");
  }
  if (response.status === 429) {
    const body = await response.json().catch(() => null) as { error?: { code?: string; type?: string } } | null;
    if ([body?.error?.code, body?.error?.type].includes("insufficient_quota")) {
      channel.account.retryAfter = Infinity;
      return new CloudApiError(-32603, 503, "上游通道额度不足");
    }
    const retryAfter = response.headers.get("Retry-After");
    const retryAt = retryAfter && /^\d+$/.test(retryAfter)
      ? now + Number(retryAfter) * 1000
      : Date.parse(retryAfter ?? "");
    channel.account.retryAfter = Math.max(channel.account.retryAfter, now + 1000, Number.isFinite(retryAt) ? retryAt : now + 15_000);
    return new CloudApiError(-32603, 503, "上游模型正在限流");
  }
  if (response.status >= 500) {
    return new CloudApiError(-32603, 502, "上游模型服务暂时不可用");
  }
  return new CloudApiError(-32602, response.status, "上游模型拒绝了该请求，请检查模型能力和请求参数");
}

export class AiGateway {
  private readonly models = loadUpstreams();

  constructor(private billing: BillingService) {}

  public getPricing(): BillingModelPrice[] {
    return this.models.filter((m) => m.enabled).map((m) => ({
      modelId: m.id,
      displayName: m.displayName,
      inputPer1k: m.inputPer1k,
      outputPer1k: m.outputPer1k,
      free: m.inputPer1k === 0 && m.outputPer1k === 0
    }));
  }

  /** Bearer accessToken → 用户身份（一个账号通三端，与设备无关） */
  private async authenticate(req: IncomingMessage): Promise<GatewayIdentity> {
    const header = req.headers.authorization ?? "";
    const token = header.startsWith("Bearer ") ? header.slice(7) : "";
    if (!token) throw new CloudApiError(CLOUD_ERRORS.UNAUTHORIZED, 401, "缺少 Bearer token");
    const claims = await verifyAccessToken(token);
    if (!claims) throw new CloudApiError(CLOUD_ERRORS.UNAUTHORIZED, 401, "登录凭证无效或已过期，请重新登录");
    return { userId: claims.sub };
  }

  public async handleModels(req: IncomingMessage, res: ServerResponse) {
    await this.authenticate(req);
    const requestedProtocols = new URLSearchParams(req.url?.split("?")[1]).get("protocols")?.split(",") ?? [];
    sendJson(res, 200, {
      object: "list",
      data: this.models.filter((m) => m.enabled).map((m) => ({
        id: m.id,
        object: "model",
        owned_by: "myagent-official",
        display_name: m.displayName,
        upstream_model_ids: [...new Set(m.channels.map((channel) => channel.upstreamModel))],
        protocol: m.protocol,
        capabilities: m.capabilities,
        context_window: m.contextWindow,
        price_tier: m.priceTier,
        available: (m.protocol === "chat-completions" || requestedProtocols.includes(m.protocol))
          && m.channels.some((ch) => channelIsReady(ch)),
        pricing: { input_per_1k: m.inputPer1k, output_per_1k: m.outputPer1k }
      }))
    });
  }

  public async handleInference(req: IncomingMessage, res: ServerResponse, protocol: OfficialModelProtocol, modelAction?: string) {
    const identity = await this.authenticate(req);
    const body = await readInferenceBody(req);
    let modelId = body.model;
    let stream = body.stream === true;
    if (protocol === "gemini") {
      const action = modelAction?.match(/^([^:]+):(generateContent|streamGenerateContent)$/);
      if (!action) throw new CloudApiError(-32602, 400, "Gemini 推理路径无效");
      modelId = action[1];
      stream = action[2] === "streamGenerateContent";
    }
    const model = this.models.find((m) => m.id === modelId && m.protocol === protocol && m.enabled);
    if (!model) {
      throw new CloudApiError(BILLING_ERRORS.MODEL_NOT_AVAILABLE, 404, "云网关未提供该模型，请刷新模型列表");
    }

    const free = model.inputPer1k === 0 && model.outputPer1k === 0;
    await this.billing.assertCanUse(identity.userId, free);
    const candidates = availableChannels(model);
    if (candidates.length === 0) throw new CloudApiError(-32603, 503, "该模型的官方通道目前不可用或已满载");

    const requestId = randomUUID();
    const startedAt = Date.now();
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(new Error("推理超时")), stream ? STREAM_TIMEOUT_MS : REQUEST_TIMEOUT_MS);
    const onClose = () => {
      if (!res.writableEnded) controller.abort(new Error("客户端断开"));
    };
    res.once("close", onClose);
    if (res.destroyed) onClose();
    res.setHeader("X-Request-Id", requestId);

    let used = candidates[0];
    let usage: ModelUsage = { outputChars: 0 };
    let status: "ok" | "aborted" | "upstream_error" = "upstream_error";
    let failure = new CloudApiError(-32603, 503, "该模型的官方通道暂时不可用");
    let responseBody: unknown;
    try {
      for (const [index, channel] of candidates.entries()) {
        if (controller.signal.aborted) break;
        if (!availableChannels(model).includes(channel)) continue;
        used = channel;
        usage = { outputChars: 0 };
        channel.account.inFlight++;
        const firstResponse = new AbortController();
        const firstTimer = index < candidates.length - 1
          ? setTimeout(() => firstResponse.abort(), FIRST_RESPONSE_TIMEOUT_MS)
          : undefined;
        const signal = AbortSignal.any([controller.signal, firstResponse.signal]);
        try {
          const upstream = await sendUpstream(channel, protocol, body, stream, signal);
          if (!upstream.ok) {
            const err = await upstreamFailure(upstream, channel);
            await upstream.body?.cancel().catch(() => undefined);
            throw err;
          }
          if (stream) {
            if (!upstream.body) throw new Error("上游没有返回事件流");
            await forwardModelStream(upstream.body, res, signal, usage, protocol, () => clearTimeout(firstTimer));
          } else {
            const reply = await upstream.json();
            readModelReply(reply, usage, protocol);
            responseBody = reply;
          }
          status = "ok";
          break;
        } catch (err) {
          if (controller.signal.aborted) break;
          failure = err instanceof CloudApiError
            ? err
            : new CloudApiError(-32603, 502, "上游模型未完整返回结果");
          if (failure.httpStatus >= 500) {
            channel.retryAfter = Math.max(channel.retryAfter, Date.now() + 5000);
            console.warn("[CloudRelay] 官方通道失败", {
              requestId, modelId: model.id, channelId: channel.id,
              status: failure.httpStatus, streamed: res.headersSent
            });
          }
          if (failure.httpStatus < 500 || res.headersSent) break;
        } finally {
          clearTimeout(firstTimer);
          channel.account.inFlight--;
        }
      }
      if (controller.signal.aborted) status = "aborted";
      const inputTokens = usage.inputTokens ?? 0;
      const outputTokens = usage.outputTokens ?? Math.ceil(usage.outputChars / 4);
      const credits = Math.ceil((inputTokens * model.inputPer1k + outputTokens * model.outputPer1k) / 1000);
      await this.billing.settleUsage({
        id: requestId,
        userId: identity.userId,
        modelId: model.id,
        upstreamModel: used.upstreamModel,
        inputTokens,
        outputTokens,
        credits,
        latencyMs: Date.now() - startedAt,
        status
      });
    } catch (err) {
      console.error("[CloudRelay] 推理结算失败:", requestId, err instanceof Error ? err.name : "unknown");
      status = "upstream_error";
      failure = new CloudApiError(-32603, 500, "模型用量结算失败");
    } finally {
      clearTimeout(timeout);
      res.off("close", onClose);
    }

    if (res.destroyed) return;
    if (status === "ok") {
      if (stream) res.end();
      else sendJson(res, 200, responseBody);
      return;
    }
    if (status === "aborted") failure = new CloudApiError(-32603, 504, "模型调用超时");
    if (!res.headersSent) throw failure;
    if (protocol === "gemini") {
      res.destroy(failure);
      return;
    }
    const streamError = protocol === "responses"
      ? { type: "error", message: failure.message, code: "myagent_gateway_error", sequence_number: 0 }
      : { error: { message: failure.message, type: "myagent_gateway_error", code: failure.code } };
    res.end(`data: ${JSON.stringify(streamError)}\n\n`);
  }
}
