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

const MAX_INFERENCE_BODY_BYTES = 16 * 1024 * 1024;
const MAX_VOICE_BYTES = 15 * 1024 * 1024;
const FIRST_RESPONSE_TIMEOUT_MS = 30_000;
const STREAM_TIMEOUT_MS = 10 * 60_000;
const REQUEST_TIMEOUT_MS = 3 * 60_000;
/** 记忆提炼节奏：会话内每累计 N 条助手消息提炼一次 */
const MEMORY_EXTRACT_EVERY = 6;
/** 同一会话上一轮收尾落库的等待上限：新提问插队时先等它写完，避免历史顺序颠倒 */
const TURN_TAIL_WAIT_MS = 1_200;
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

type ContentPart =
  | { type: "text"; text: string }
  | { type: "image_url"; image_url: { url: string } };

interface ExtractedUserInput {
  /** 用于落库、标题与记忆提炼的纯文本 */
  persistedText: string;
  /** 发给上游模型的原始 content（纯文本或包含 image_url 的多模态数组） */
  upstreamContent: string | ContentPart[];
  imageCount: number;
}

/** 取本轮用户输入：支持纯字符串与 OpenAI 多模态 content 数组 */
function extractLastUserInput(messages: unknown): ExtractedUserInput {
  if (!Array.isArray(messages)) return { persistedText: "", upstreamContent: "", imageCount: 0 };
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const item = messages[i] as { role?: unknown; content?: unknown } | null;
    if (item?.role !== "user") continue;
    if (typeof item.content === "string") {
      return { persistedText: item.content, upstreamContent: item.content, imageCount: 0 };
    }
    if (Array.isArray(item.content)) {
      const parts: ContentPart[] = [];
      const textChunks: string[] = [];
      let imageCount = 0;
      for (const raw of item.content) {
        if (!raw || typeof raw !== "object") continue;
        const part = raw as { type?: unknown; text?: unknown; image_url?: { url?: unknown } };
        if (part.type === "text" && typeof part.text === "string" && part.text.trim()) {
          parts.push({ type: "text", text: part.text });
          textChunks.push(part.text.trim());
        } else if (
          part.type === "image_url" &&
          typeof part.image_url?.url === "string" &&
          /^data:image\/(png|jpeg|jpg|webp|gif);base64,/i.test(part.image_url.url)
        ) {
          parts.push({ type: "image_url", image_url: { url: part.image_url.url } });
          imageCount += 1;
        }
      }
      const joined = textChunks.join("\n").trim();
      const persistedText =
        imageCount > 0
          ? joined
            ? `${joined}\n[附 ${imageCount} 张图片]`
            : `[附 ${imageCount} 张图片]`
          : joined;
      return {
        persistedText,
        upstreamContent: imageCount > 0 ? parts : joined,
        imageCount
      };
    }
  }
  return { persistedText: "", upstreamContent: "", imageCount: 0 };
}

/** 落库模式的上游消息：记忆作为固定 system 前缀 + 云端历史（本轮若有图片则替换为多模态 content） */
function persistedMessages(
  history: ChatStoredMessage[],
  memories: string[],
  latestUpstreamContent?: string | ContentPart[]
): Array<{ role: string; content: string | ContentPart[] }> {
  const out: Array<{ role: string; content: string | ContentPart[] }> = [];
  if (memories.length > 0) {
    out.push({
      role: "system",
      content: `以下是用户在过往对话中沉淀的长期记忆（按时间倒序）。仅在相关时参考，不要逐条复述：\n${memories
        .map((item, index) => `${index + 1}. ${item}`)
        .join("\n")}`
    });
  }
  for (let i = 0; i < history.length; i += 1) {
    const message = history[i];
    const isLastUser = i === history.length - 1 && message.role === "user" && latestUpstreamContent !== undefined;
    out.push({
      role: message.role,
      content: isLastUser ? latestUpstreamContent : message.content
    });
  }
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

/** Only advertise a timed outage, never a busy slot, disabled credential or permission denial. */
function setCooldownHint(res: ServerResponse, model: UpstreamModel) {
  const now = Date.now();
  let earliest = Infinity;
  for (const channel of model.channels) {
    if (!channel.enabled || (channel.permissionDeniedUntil ?? 0) > now) continue;
    const readyAt = Math.max(channel.retryAfter, channel.account.retryAfter);
    if (readyAt <= now) return; // A ready channel may just be at its concurrency limit.
    earliest = Math.min(earliest, readyAt);
  }
  // Recompute after settlement, rounding up so a retry cannot land inside cooldown.
  // Send seconds only, never forward arbitrary upstream headers or error messages.
  const seconds = Math.ceil((earliest - now) / 1000);
  if (Number.isSafeInteger(seconds) && seconds > 0) res.setHeader("Retry-After", String(seconds));
}

async function upstreamFailure(response: Response, channel: UpstreamChannel): Promise<CloudApiError> {
  const now = Date.now();
  if ([401, 402].includes(response.status)) {
    channel.account.retryAfter = Infinity;
    return new CloudApiError(-32603, 503, "上游通道的凭证或额度不可用");
  }
  if (response.status === 403) {
    channel.retryAfter = now + 60_000;
    channel.permissionDeniedUntil = channel.retryAfter;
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
  /**
   * 每个会话当前这一轮的「收尾落库」promise。
   * 用户手动停止后客户端会立刻发出等待队列里的下一条提问，
   * 新提问先等上一轮把已生成的部分回复写完，再写自己的用户消息，避免历史顺序乱掉。
   */
  private readonly conversationTails = new Map<string, Promise<void>>();

  /** 等同一会话上一轮收尾完成；无在途轮次时立即返回，最多等 TURN_TAIL_WAIT_MS */
  private async waitConversationTail(conversationId: string): Promise<void> {
    const tail = this.conversationTails.get(conversationId);
    if (!tail) return;
    await Promise.race([
      tail.catch(() => undefined),
      new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, TURN_TAIL_WAIT_MS);
        timer.unref?.();
      })
    ]);
  }

  /** 登记该会话有一轮正在进行，返回的 release 在本轮收尾落库后调用 */
  private markConversationTurn(conversationId: string): () => void {
    let release!: () => void;
    const tail = new Promise<void>((resolve) => {
      release = resolve;
    });
    this.conversationTails.set(conversationId, tail);
    return () => {
      if (this.conversationTails.get(conversationId) === tail) this.conversationTails.delete(conversationId);
      release();
    };
  }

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
        reasoning_efforts: m.protocol === "gemini" ? undefined : m.reasoningEfforts,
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
    const receivedAt = performance.now();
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
    if (candidates.length === 0) {
      setCooldownHint(res, model);
      throw new CloudApiError(-32603, 503, "该模型的官方通道目前不可用或已满载");
    }

    // 手机端落库模式：服务端保存用户消息、注入记忆，并以云端历史作为上游上下文
    const persist = body.persist === true;
    let conversationId: string | null = null;
    /** 本轮登记到会话尾链后的释放函数：本轮收尾落库完成后调用 */
    let releaseTurn: (() => void) | null = null;
    let requestBody = body;
    if (persist) {
      const incoming = extractLastUserInput(body.messages);
      if (!incoming.persistedText.trim()) throw new CloudApiError(-32602, 400, "消息内容不能为空");
      const requestedId = typeof body.conversationId === "string" ? body.conversationId.trim() : "";
      if (requestedId) {
        if (!(await this.chat.ownsConversation(identity.userId, requestedId))) {
          throw new CloudApiError(-32602, 404, "会话不存在或已删除");
        }
        conversationId = requestedId;
      } else {
        conversationId = await this.chat.createConversation(identity.userId, deriveTitle(incoming.persistedText));
      }
      // 同一会话上一轮（可能刚被用户手动停止）先完成收尾落库，再写本轮提问，保证聊天历史顺序正确
      await this.waitConversationTail(conversationId);
      releaseTurn = this.markConversationTurn(conversationId);
      // 客户端稳定消息 ID：网络重试时同一条提问不会重复落库。
      const clientMessageId =
        typeof body.clientMessageId === "string" && body.clientMessageId.trim()
          ? body.clientMessageId.trim().slice(0, 128)
          : null;
      await this.chat.appendMessage(identity.userId, conversationId, {
        role: "user",
        content: incoming.persistedText,
        clientMessageId
      });
      const history = await this.chat.listMessages(identity.userId, conversationId);
      const memories = (await this.chat.isMemoryEnabled(identity.userId))
        ? await this.chat.recentMemories(identity.userId)
        : [];
      requestBody = {
        ...body,
        messages: persistedMessages(history, memories, incoming.imageCount > 0 ? incoming.upstreamContent : undefined)
      };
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

    const preparedAt = performance.now();
    let attempts = 0;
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
          attempts++;
          const upstream = await sendUpstream(channel, protocol, requestBody, stream, signal);
          if (!upstream.ok) {
            const err = await upstreamFailure(upstream, channel);
            await upstream.body?.cancel().catch(() => undefined);
            throw err;
          }
          if (stream) {
            if (!upstream.body) throw new Error("上游没有返回事件流");
            await forwardModelStream(upstream.body, res, signal, usage, protocol, () => {
              clearTimeout(firstTimer);
              // Only relative counters. The first accepted SSE event may be a tool or
              // reasoning signal, NOT the user's first visible reply token.
              res.setHeader("Server-Timing", `ocira-prep;dur=${Math.round(preparedAt - receivedAt)}, ocira-first;dur=${Math.round(performance.now() - preparedAt)}, ocira-attempts;desc="${attempts}"`);
            });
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

    // 落库模式下先落库助手回答再结束响应，避免客户端紧接着切换会话拉历史时竞态漏消息；记忆提炼保持异步。
    // 用户「停止生成」会断开连接并 abort 本次请求，此时已流出的内容同样要落库，保证对话现场不丢；
    // 上游中途失败/超时同理保留已生成部分，与桌面端 daemon 的行为保持一致。
    const replyText = usage.text ?? "";
    const stopped = status === "aborted";
    const interrupted = status === "upstream_error";
    if (persist && conversationId && (status === "ok" || stopped || interrupted) && replyText.trim()) {
      const targetConversation = conversationId;
      const content = status === "ok" ? replyText : interrupted ? `${replyText.trim()}\n\n（回复中断，内容未完成）` : replyText;
      try {
        await this.chat.appendMessage(identity.userId, targetConversation, {
          role: "assistant",
          content,
          modelId: model.id
        });
        if (status === "ok") void this.maybeExtractMemories(identity.userId, targetConversation);
      } catch (err) {
        console.warn("[CloudRelay] 对话落库失败:", err instanceof Error ? err.message : err);
      }
    }

    // 本轮收尾完成才放行同一会话的下一轮提问
    releaseTurn?.();

    if (res.destroyed) return;
    if (status === "ok") {
      if (stream) res.end();
      else sendJson(res, 200, responseBody);
      return;
    }
    if (status === "aborted") failure = new CloudApiError(-32603, 504, "模型调用超时");
    if (!res.headersSent) {
      if (failure.httpStatus === 502 || failure.httpStatus === 503) setCooldownHint(res, model);
      throw failure;
    }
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

  /** 云端语音转文字：POST /v1/ai/audio/transcriptions（接收 base64 音频，转发至 OpenAI 兼容 /audio/transcriptions） */
  public async handleAudioTranscription(req: IncomingMessage, res: ServerResponse) {
    await this.authenticate(req);
    const body = await readInferenceBody(req);
    const rawBase64 = typeof body.audioBase64 === "string" ? body.audioBase64 : "";
    const mimeType = typeof body.mimeType === "string" && body.mimeType.trim() ? body.mimeType.trim() : "audio/m4a";
    const language = typeof body.language === "string" ? body.language.trim() : "";
    const clean = rawBase64.replace(/^data:[^,]+,/, "");
    const buffer = Buffer.from(clean, "base64");
    if (buffer.length === 0) throw new CloudApiError(-32602, 400, "录音内容为空");
    if (buffer.length > MAX_VOICE_BYTES) throw new CloudApiError(-32600, 413, "录音超过 15MB 上限");

    const envUrl = (process.env.CLOUD_VOICE_API_URL ?? "").trim().replace(/\/+$/, "");
    const envKey = (process.env.CLOUD_VOICE_API_KEY ?? "").trim();
    const envModel = (process.env.CLOUD_VOICE_MODEL ?? "whisper-1").trim() || "whisper-1";

    let baseUrl = envUrl;
    let apiKey = envKey;
    if (!baseUrl || !apiKey) {
      const fallback = this.pickExtractionModel();
      if (fallback) {
        baseUrl = fallback.channel.baseUrl.replace(/\/+$/, "");
        apiKey = fallback.channel.apiKey;
      }
    }
    if (!baseUrl || !apiKey) {
      throw new CloudApiError(-32603, 503, "云端暂未配置语音转写通道（请配置 CLOUD_VOICE_API_URL / CLOUD_VOICE_API_KEY）");
    }

    const ext = mimeType.includes("wav")
      ? "wav"
      : mimeType.includes("mp3") || mimeType.includes("mpeg")
        ? "mp3"
        : mimeType.includes("ogg")
          ? "ogg"
          : mimeType.includes("webm")
            ? "webm"
            : "m4a";
    const form = new FormData();
    form.append("file", new Blob([buffer], { type: mimeType }), `voice.${ext}`);
    form.append("model", envModel);
    if (language) form.append("language", language);

    const upstream = await fetch(`${baseUrl}/audio/transcriptions`, {
      method: "POST",
      headers: { Authorization: `Bearer ${apiKey}` },
      body: form,
      signal: AbortSignal.timeout(60_000)
    });
    if (!upstream.ok) {
      const detail = await upstream.text().catch(() => "");
      throw new CloudApiError(-32603, upstream.status >= 500 ? 502 : upstream.status, detail.slice(0, 200) || "云端语音转写失败");
    }
    const json = (await upstream.json()) as { text?: unknown };
    sendJson(res, 200, { text: typeof json.text === "string" ? json.text.trim() : "", via: "cloud" });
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
