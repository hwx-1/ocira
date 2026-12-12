import { randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { BILLING_ERRORS, CLOUD_ERRORS, type BillingModelPrice, type OfficialModelProtocol } from "@myagent/protocol-sdk";
import { CloudApiError } from "../auth/service.js";
import { verifyAccessToken } from "../auth/tokens.js";
import type { BillingService } from "../billing/service.js";
import { deriveTitle, type ChatService, type ChatStoredMessage } from "../chat/service.js";
import { forwardModelStream, readModelReply, type ModelUsage } from "./model-stream.js";
import {
  availableChannels,
  channelIsReady,
  loadUpstreams,
  type UpstreamChannel,
  type UpstreamModel
} from "./upstreams.js";

const MAX_INFERENCE_BODY_BYTES = 4 * 1024 * 1024;
const FIRST_RESPONSE_TIMEOUT_MS = 30_000;
const STREAM_TIMEOUT_MS = 10 * 60_000;
const REQUEST_TIMEOUT_MS = 3 * 60_000;
/** 记忆提炼节奏：会话内每累计 N 条助手消息提炼一次 */
const MEMORY_EXTRACT_EVERY = 6;
/** 提炼时回看的消息条数与转录字符上限（控制成本） */
const EXTRACT_LOOKBACK = 24;
const EXTRACT_TRANSCRIPT_CHARS = 6000;
const EXTRACT_TIMEOUT_MS = 20_000;
const EXTRACT_PROMPT = [
  "从下面这段对话中提炼用户稳定、可复用的偏好或事实（例如技术栈、语言习惯、长期项目约定）。",
  "不要记录一次性任务细节、临时路径或本次对话的具体内容。",
  "最多 5 条，每条一句话、不超过 40 字，使用用户的语言。",
  "只输出 JSON 字符串数组，例如 [\"偏好 TypeScript\", \"项目使用 pnpm\"]，不要任何解释。"
].join("\n");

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

/** 取本轮用户输入（落库模式下客户端只发最新一条） */
function lastUserText(messages: unknown): string {
  if (!Array.isArray(messages)) return "";
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const item = messages[i] as { role?: unknown; content?: unknown } | null;
    if (item?.role === "user" && typeof item.content === "string") return item.content;
  }
  return "";
}

/** 落库模式的上游消息：记忆作为固定 system 前缀 + 云端历史 */
function persistedMessages(history: ChatStoredMessage[], memories: string[]): Array<{ role: string; content: string }> {
  const out: Array<{ role: string; content: string }> = [];
  if (memories.length > 0) {
    out.push({
      role: "system",
      content: `以下是用户在过往对话中沉淀的长期记忆（按时间倒序）。仅在相关时参考，不要逐条复述：\n${memories
        .map((item, index) => `${index + 1}. ${item}`)
        .join("\n")}`
    });
  }
  for (const message of history) out.push({ role: message.role, content: message.content });
  return out;
}

/** 从模型输出里抠出 JSON 字符串数组；格式不符直接放弃，不影响主流程 */
function parseMemoryItems(text: string): string[] {
  const start = text.indexOf("[");
  const end = text.lastIndexOf("]");
  if (start < 0 || end <= start) return [];
  try {
    const parsed: unknown = JSON.parse(text.slice(start, end + 1));
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((item): item is string => typeof item === "string")
      .map((item) => item.trim())
      .filter((item) => item.length > 0)
      .slice(0, 5);
  } catch {
    return [];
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

  constructor(
    private billing: BillingService,
    private chat: ChatService
  ) {}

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

    // 手机端落库模式：服务端保存用户消息、注入记忆，并以云端历史作为上游上下文
    const persist = body.persist === true;
    let conversationId: string | null = null;
    let requestBody = body;
    if (persist) {
      const incoming = lastUserText(body.messages);
      if (!incoming.trim()) throw new CloudApiError(-32602, 400, "消息内容不能为空");
      const requestedId = typeof body.conversationId === "string" ? body.conversationId.trim() : "";
      if (requestedId) {
        if (!(await this.chat.ownsConversation(identity.userId, requestedId))) {
          throw new CloudApiError(-32602, 404, "会话不存在或已删除");
        }
        conversationId = requestedId;
      } else {
        conversationId = await this.chat.createConversation(identity.userId, deriveTitle(incoming));
      }
      const clientMessageId =
        typeof body.clientMessageId === "string" && body.clientMessageId.trim()
          ? body.clientMessageId.trim().slice(0, 128)
          : null;
      await this.chat.appendMessage(identity.userId, conversationId, {
        role: "user",
        content: incoming,
        clientMessageId
      });
      const history = await this.chat.listMessages(identity.userId, conversationId);
      const memories = (await this.chat.isMemoryEnabled(identity.userId))
        ? await this.chat.recentMemories(identity.userId)
        : [];
      requestBody = { ...body, messages: persistedMessages(history, memories) };
      res.setHeader("X-Conversation-Id", conversationId);
    }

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
          const upstream = await sendUpstream(channel, protocol, requestBody, stream, signal);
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

    // 落库模式下保存助手回答（流结束后异步写入，不拖慢客户端收尾）
    const replyText = usage.text ?? "";
    if (persist && conversationId && status === "ok" && replyText.trim()) {
      const targetConversation = conversationId;
      void this.chat
        .appendMessage(identity.userId, targetConversation, {
          role: "assistant",
          content: replyText,
          modelId: model.id
        })
        .then(() => this.maybeExtractMemories(identity.userId, targetConversation))
        .catch((err: unknown) => {
          console.warn("[CloudRelay] 对话落库失败:", err instanceof Error ? err.message : err);
        });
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

  /**
   * 记忆提炼：会话内每累计 MEMORY_EXTRACT_EVERY 条助手消息触发一次。
   * 使用最便宜的 chat-completions 通道，不写用量、不扣用户额度；失败静默返回。
   */
  private async maybeExtractMemories(userId: string, conversationId: string): Promise<void> {
    try {
      if (!(await this.chat.isMemoryEnabled(userId))) return;
      const count = await this.chat.countAssistantMessages(conversationId);
      if (count === 0 || count % MEMORY_EXTRACT_EVERY !== 0) return;
      const picked = this.pickExtractionModel();
      if (!picked) return;
      const history = await this.chat.listMessages(userId, conversationId, EXTRACT_LOOKBACK);
      const transcript = history
        .map((message) => `${message.role === "user" ? "用户" : "助手"}：${message.content}`)
        .join("\n")
        .slice(-EXTRACT_TRANSCRIPT_CHARS);
      const upstream = await sendUpstream(
        picked.channel,
        "chat-completions",
        {
          model: picked.model.id,
          messages: [
            { role: "system", content: EXTRACT_PROMPT },
            { role: "user", content: transcript }
          ],
          stream: false,
          temperature: 0.2,
          max_tokens: 300
        },
        false,
        AbortSignal.timeout(EXTRACT_TIMEOUT_MS)
      );
      if (!upstream.ok) {
        await upstream.body?.cancel().catch(() => undefined);
        return;
      }
      const reply = (await upstream.json()) as { choices?: Array<{ message?: { content?: unknown } }> };
      const content = reply.choices?.[0]?.message?.content;
      if (typeof content !== "string") return;
      await this.chat.addMemories(userId, conversationId, parseMemoryItems(content));
    } catch (err) {
      console.warn("[CloudRelay] 记忆提炼失败:", err instanceof Error ? err.message : err);
    }
  }

  /** 提炼模型：可用的 chat-completions 模型中按输入+输出费率取最低 */
  private pickExtractionModel(): { model: UpstreamModel; channel: UpstreamChannel } | null {
    const now = Date.now();
    const best = this.models
      .filter((model) => model.enabled && model.protocol === "chat-completions")
      .map((model) => ({ model, channels: availableChannels(model, now) }))
      .filter((item) => item.channels.length > 0)
      .sort(
        (a, b) => a.model.inputPer1k + a.model.outputPer1k - (b.model.inputPer1k + b.model.outputPer1k)
      )[0];
    return best ? { model: best.model, channel: best.channels[0] } : null;
  }
}
