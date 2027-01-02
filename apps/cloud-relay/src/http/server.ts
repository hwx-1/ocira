import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { timingSafeEqual } from "node:crypto";
import { BILLING_ERRORS, CLOUD_ERRORS, CloudLogoutInputSchema, CloudOAuthExchangeInputSchema, CloudRefreshInputSchema } from "@myagent/protocol-sdk";
import { DESKTOP_UPDATE_RETRY_MS, type DesktopUpdateRelease } from "@myagent/protocol-sdk";
import { AiGateway } from "../ai/gateway.js";
import { AccountService, CloudApiError } from "../auth/service.js";
import { McpOAuthBroker } from "../auth/mcp-oauth-broker.js";
import { verifyAccessToken } from "../auth/tokens.js";
import { BillingService } from "../billing/service.js";
import type { AccountBotService } from "../bots/service.js";
import { BILLING_PLANS } from "../billing/plans.js";
import { ChatService } from "../chat/service.js";
import { relayConfig } from "../config.js";
import { RemoteHub } from "../remote/hub.js";
import { RemoteService } from "../remote/service.js";
import { OfflineCommandService } from "../remote/offline-queue.js";
import { CloudFallbackExecutor } from "../remote/cloud-executor.js";
import { DistributedQueueService } from "../queue/service.js";
import { applyCors } from "./cors.js";
import { HistoryService } from "../history/service.js";
import { AttachmentService } from "../attachments/service.js";
import { ProfileService, ProfileValidationError } from "../auth/profile-service.js";
import { formatUpdateFrame, type UpdatePushService } from "../updates/service.js";

/**
 * 账号 REST 层（node:http 轻量路由，零 Web 框架依赖）。
 * 统一错误体：{ error: { code, message } }，code 与 protocol-sdk CLOUD_ERRORS 对齐。
 */

type Handler = (ctx: RequestContext) => Promise<void>;

interface RequestContext {
  req: IncomingMessage;
  res: ServerResponse;
  params: Record<string, string>;
  body: Record<string, unknown>;
  userId?: string;
}

const MAX_BODY_BYTES = 64 * 1024;
const MAX_HISTORY_BODY_BYTES = 16 * 1024 * 1024;
const MAX_IMAGE_BODY_BYTES = 12 * 1024 * 1024;

function sendJson(res: ServerResponse, status: number, data: unknown) {
  const payload = JSON.stringify(data);
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
  res.end(payload);
}

function sendError(res: ServerResponse, status: number, code: number, message: string) {
  sendJson(res, status, { error: { code, message } });
}

async function readBody(req: IncomingMessage, maxBytes = MAX_BODY_BYTES): Promise<Record<string, unknown>> {
  if (req.method === "GET" || req.method === "DELETE" || req.method === "OPTIONS") return {};
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > maxBytes) throw new CloudApiError(-32600, 413, "请求体过大");
    chunks.push(chunk as Buffer);
  }
  if (chunks.length === 0) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
  } catch {
    throw new CloudApiError(-32600, 400, "请求体不是合法 JSON");
  }
}

/** 单 IP 滑动窗口限流（注册 / 登录 / 验证码等敏感入口） */
const rateBuckets = new Map<string, number[]>();
function assertRateLimit(req: IncomingMessage) {
  const ip = req.socket.remoteAddress ?? "unknown";
  const now = Date.now();
  const windowStart = now - relayConfig.authRateWindowMs;
  const hits = (rateBuckets.get(ip) ?? []).filter((ts) => ts > windowStart);
  if (hits.length >= relayConfig.authRateMaxRequests) {
    throw new CloudApiError(CLOUD_ERRORS.RATE_LIMITED, 429, "请求过于频繁，请稍后再试");
  }
  hits.push(now);
  rateBuckets.set(ip, hits);
}

async function requireUser(ctx: RequestContext): Promise<string> {
  const header = ctx.req.headers.authorization ?? "";
  const token = header.startsWith("Bearer ") ? header.slice(7) : "";
  const claims = token ? await verifyAccessToken(token) : null;
  if (!claims) {
    throw new CloudApiError(CLOUD_ERRORS.UNAUTHORIZED, 401, "登录凭证缺失或已过期");
  }
  return claims.sub;
}

interface Route {
  method: string;
  pattern: RegExp;
  keys: string[];
  handler: Handler;
  /** true = 跳过统一 JSON body 解析（流式网关自行读原始 body，上限更大） */
  rawBody?: boolean;
  bodyLimit?: number;
}

function route(method: string, path: string, handler: Handler, opts?: { rawBody?: boolean; bodyLimit?: number }): Route {
  const keys: string[] = [];
  const pattern = new RegExp(
    "^" +
      path.replace(/:[^/]+/g, (seg) => {
        keys.push(seg.slice(1));
        return "([^/]+)";
      }) +
      "$"
  );
  return { method, pattern, keys, handler, rawBody: opts?.rawBody, bodyLimit: opts?.bodyLimit };
}

function queryLimit(req: IncomingMessage, fallback: number): number {
  const url = new URL(req.url ?? "/", "http://localhost");
  const raw = Number(url.searchParams.get("limit") ?? fallback);
  return Number.isFinite(raw) && raw > 0 ? raw : fallback;
}

/** 管理端鉴权：x-admin-key 与 ADMIN_API_KEY 恒时比较；未配置密钥则整体关闭 */
function requireAdmin(ctx: RequestContext) {
  const expected = relayConfig.adminApiKey;
  const provided = String(ctx.req.headers["x-admin-key"] ?? "");
  if (!expected || !provided) {
    throw new CloudApiError(BILLING_ERRORS.ADMIN_UNAUTHORIZED, 401, "管理端未启用或密钥缺失");
  }
  const a = Buffer.from(provided);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !timingSafeEqual(a, b)) {
    throw new CloudApiError(BILLING_ERRORS.ADMIN_UNAUTHORIZED, 401, "管理端密钥错误");
  }
}

/**
 * 更新发布鉴权：优先 UPDATE_PUSH_TOKEN（请求头 x-update-push-token），
 * 未配置该令牌时回退到管理端密钥（x-admin-key）；两者都未配置则发布接口整体关闭。
 */
function requireUpdatePublisher(ctx: RequestContext) {
  const dedicated = relayConfig.updatePushToken;
  const expected = dedicated || relayConfig.adminApiKey;
  const provided = String(ctx.req.headers[dedicated ? "x-update-push-token" : "x-admin-key"] ?? "");
  if (!expected || !provided) {
    throw new CloudApiError(CLOUD_ERRORS.UNAUTHORIZED, 401, "更新发布接口未启用或令牌缺失");
  }
  const a = Buffer.from(provided);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !timingSafeEqual(a, b)) {
    throw new CloudApiError(CLOUD_ERRORS.UNAUTHORIZED, 401, "更新发布令牌错误");
  }
}

export function createHttpServer(
  accounts: AccountService,
  billing: BillingService,
  gateway: AiGateway,
  remote: RemoteService,
  chat: ChatService,
  history: HistoryService,
  attachments: AttachmentService,
  profiles: ProfileService,
  extras?: {
    bots?: AccountBotService;
    offlineCommands?: OfflineCommandService;
    cloudExecutor?: CloudFallbackExecutor;
    distributedQueue?: DistributedQueueService;
    updates?: UpdatePushService;
    mcpOAuthBroker?: McpOAuthBroker;
  }
): { server: Server; remoteHub: RemoteHub } {
  const mcpOAuthBroker = extras?.mcpOAuthBroker ?? new McpOAuthBroker();
  const accountBots = (ctx: RequestContext) => {
    ctx.res.setHeader("Cache-Control", "private, no-store");
    if (!extras?.bots) throw new CloudApiError(-32601, 501, "Bot 备份未启用");
    return extras.bots;
  };
  const requireHost = async (ctx: RequestContext) => {
    const token = String(ctx.req.headers["x-host-token"] ?? "");
    const host = await remote.authHostToken(token);
    if (!host) {
      throw new CloudApiError(CLOUD_ERRORS.UNAUTHORIZED, 401, "宿主凭证缺失或无效");
    }
    return host;
  };
  const requireUserOrHost = async (ctx: RequestContext): Promise<{ userId: string; hostId?: string }> => {
    const hostToken = String(ctx.req.headers["x-host-token"] ?? "");
    if (hostToken) {
      const host = await remote.authHostToken(hostToken);
      if (host) return { userId: host.userId, hostId: host.hostId };
    }
    return { userId: await requireUser(ctx) };
  };
  const routes: Route[] = [
    route("GET", "/healthz", async (ctx) => sendJson(ctx.res, 200, { status: "alive", ts: Date.now() })),

    // ---------- 邮箱验证码免密登录（Web / 桌面 / 手机通用） ----------
    route("POST", "/v1/auth/email-code/send", async (ctx) => {
      assertRateLimit(ctx.req);
      sendJson(ctx.res, 200, await accounts.sendLoginCode(ctx.body));
    }),
    route("POST", "/v1/auth/email-code/login", async (ctx) => {
      assertRateLimit(ctx.req);
      sendJson(ctx.res, 200, await accounts.loginWithEmailCode(ctx.body));
    }),

    // ---------- 手机号短信验证码免密登录（Web / 桌面 / 手机通用） ----------
    route("POST", "/v1/auth/phone-code/send", async (ctx) => {
      assertRateLimit(ctx.req);
      sendJson(ctx.res, 200, await accounts.sendPhoneLoginCode(ctx.body));
    }),
    route("POST", "/v1/auth/phone-code/login", async (ctx) => {
      assertRateLimit(ctx.req);
      sendJson(ctx.res, 200, await accounts.loginWithPhoneCode(ctx.body));
    }),

    // ---------- 注册 / 验证 / 密码登录（历史客户端兼容） ----------
    route("POST", "/v1/auth/register", async (ctx) => {
      assertRateLimit(ctx.req);
      sendJson(ctx.res, 200, await accounts.register(ctx.body));
    }),
    route("POST", "/v1/auth/verify-email", async (ctx) => {
      assertRateLimit(ctx.req);
      sendJson(ctx.res, 200, await accounts.verifyEmail(ctx.body));
    }),
    route("POST", "/v1/auth/resend-code", async (ctx) => {
      assertRateLimit(ctx.req);
      sendJson(ctx.res, 200, await accounts.resendCode(ctx.body));
    }),
    route("POST", "/v1/auth/forgot-password", async (ctx) => {
      assertRateLimit(ctx.req);
      sendJson(ctx.res, 200, await accounts.forgotPassword(ctx.body));
    }),
    route("POST", "/v1/auth/reset-password", async (ctx) => {
      assertRateLimit(ctx.req);
      sendJson(ctx.res, 200, await accounts.resetPassword(ctx.body));
    }),
    route("POST", "/v1/auth/login", async (ctx) => {
      assertRateLimit(ctx.req);
      sendJson(ctx.res, 200, await accounts.login(ctx.body));
    }),
    route("POST", "/v1/auth/refresh", async (ctx) => {
      const input = CloudRefreshInputSchema.parse(ctx.body);
      sendJson(ctx.res, 200, await accounts.refresh(input.refreshToken));
    }),
    route("POST", "/v1/auth/logout", async (ctx) => {
      const input = CloudLogoutInputSchema.parse(ctx.body);
      sendJson(ctx.res, 200, await accounts.logout(input.refreshToken));
    }),
    route("GET", "/v1/auth/me", async (ctx) => {
      const userId = await requireUser(ctx);
      const profile = await profiles.getProfile(userId).catch((err) => {
        if (err instanceof ProfileValidationError) return accounts.me(userId);
        throw err;
      });
      const avatarUrl = await attachments.signedUrlByObjectKey(userId, profile.avatarKey);
      sendJson(ctx.res, 200, { ...profile, avatarUrl: avatarUrl ?? null });
    }),
    route("PATCH", "/v1/auth/me", async (ctx) => {
      const userId = await requireUser(ctx);
      try {
        const profile =
          ctx.body.displayName !== undefined
            ? await profiles.updateDisplayName(userId, ctx.body.displayName)
            : ctx.body.avatarAttachmentId !== undefined
              ? await profiles.updateAvatar(
                  userId,
                  ctx.body.avatarAttachmentId === null ? null : String(ctx.body.avatarAttachmentId)
                )
              : await profiles.getProfile(userId);
        const avatarUrl = await attachments.signedUrlByObjectKey(userId, profile.avatarKey);
        sendJson(ctx.res, 200, { ...profile, avatarUrl: avatarUrl ?? null });
      } catch (err) {
        if (err instanceof ProfileValidationError) {
          throw new CloudApiError(-32602, err.httpStatus, err.message);
        }
        throw err;
      }
    }),

    // ---------- OAuth & 桌面端浏览器统一授权 ----------
    route("GET", "/v1/auth/oauth/providers", async (ctx) => {
      sendJson(ctx.res, 200, {
        providers: (["github", "google"] as const).map((id) => ({ id, configured: accounts.oauthConfigured(id) })),
        methods: { email: true, phone: true }
      });
    }),
    route("GET", "/v1/auth/oauth/:provider/start", async (ctx) => {
      const url = new URL(ctx.req.url ?? "/", relayConfig.publicUrl);
      const desktopFlowId = url.searchParams.get("desktop_flow") || undefined;
      const { authorizeUrl } = await accounts.oauthStart(ctx.params.provider, relayConfig.publicUrl, desktopFlowId, {
        validateWebFlow: Boolean(desktopFlowId)
      });
      ctx.res.writeHead(302, { Location: authorizeUrl });
      ctx.res.end();
    }),
    // ---------- 桌面端 Codex 式浏览器授权（OAuth / Web 统一登录页） ----------
    route("POST", "/v1/auth/desktop-flow/start", async (ctx) => {
      assertRateLimit(ctx.req);
      sendJson(ctx.res, 200, await accounts.startDesktopWebFlow());
    }),
    route("POST", "/v1/auth/desktop-flow/complete", async (ctx) => {
      assertRateLimit(ctx.req);
      const userId = await requireUser(ctx);
      sendJson(ctx.res, 200, await accounts.completeDesktopWebFlow(userId, ctx.body));
    }),
    route("POST", "/v1/auth/oauth/desktop-start", async (ctx) => {
      assertRateLimit(ctx.req);
      const provider = String((ctx.body as Record<string, unknown>)?.provider ?? "github");
      if (provider === "web") {
        sendJson(ctx.res, 200, await accounts.startDesktopWebFlow());
        return;
      }
      sendJson(ctx.res, 200, await accounts.startDesktopFlow(provider, relayConfig.publicUrl));
    }),
    route("GET", "/v1/auth/oauth/desktop-poll", async (ctx) => {
      const url = new URL(ctx.req.url ?? "/", relayConfig.publicUrl);
      const flowId = url.searchParams.get("flow_id") ?? "";
      if (!/^[A-Za-z0-9_-]{16,64}$/.test(flowId)) {
        throw new CloudApiError(CLOUD_ERRORS.UNAUTHORIZED, 400, "flow_id 非法");
      }
      sendJson(ctx.res, 200, await accounts.pollDesktopFlow(flowId));
    }),
    route("POST", "/v1/auth/oauth/desktop-cancel", async (ctx) => {
      const flowId = String((ctx.body as Record<string, unknown>)?.flowId ?? "");
      sendJson(ctx.res, 200, { cancelled: await accounts.cancelDesktopFlow(flowId) });
    }),
    route("GET", "/v1/auth/oauth/:provider/callback", async (ctx) => {
      const url = new URL(ctx.req.url ?? "/", relayConfig.publicUrl);
      const code = url.searchParams.get("code") ?? "";
      const state = url.searchParams.get("state") ?? "";
      const isDesktopFlow = state.startsWith("df.");
      try {
        const { otc, desktopFlowId } = await accounts.oauthCallback(ctx.params.provider, code, state, relayConfig.publicUrl);
        if (desktopFlowId !== null) {
          // 桌面浏览器授权：会话暂存供桌面轮询一次性取走，浏览器跳 Web 完成页
          await accounts.completeDesktopFlow(desktopFlowId, otc);
          ctx.res.writeHead(302, { Location: `${relayConfig.webAppUrl}/auth/desktop-done` });
          ctx.res.end();
          return;
        }
        // 回到 Web 工作台，用一次性 otc 兑换会话（token 不进 URL）
        ctx.res.writeHead(302, { Location: `${relayConfig.webAppUrl}/app?otc=${otc}` });
        ctx.res.end();
      } catch {
        // 授权失败也要给浏览器一个可读页面，不能把 JSON 错误体甩给用户
        const target = isDesktopFlow ? `${relayConfig.webAppUrl}/auth/desktop-done?error=1` : `${relayConfig.webAppUrl}/login?error=oauth`;
        ctx.res.writeHead(302, { Location: target });
        ctx.res.end();
      }
    }),
    route("POST", "/v1/auth/oauth/exchange", async (ctx) => {
      assertRateLimit(ctx.req);
      const input = CloudOAuthExchangeInputSchema.parse(ctx.body);
      sendJson(ctx.res, 200, await accounts.oauthExchange(input.otc, input.deviceName));
    }),

    // ---------- MCP 一键浏览器 OAuth Broker（GitHub / Slack / Asana / Feishu） ----------
    route("GET", "/v1/mcp-oauth/providers", async (ctx) => {
      sendJson(ctx.res, 200, { providers: mcpOAuthBroker.listProviders() });
    }),
    route("POST", "/v1/mcp-oauth/desktop-start", async (ctx) => {
      assertRateLimit(ctx.req);
      const provider = String((ctx.body as Record<string, unknown>)?.provider ?? "");
      try {
        sendJson(ctx.res, 200, mcpOAuthBroker.startFlow(provider, relayConfig.publicUrl));
      } catch (err) {
        throw new CloudApiError(-32602, 400, err instanceof Error ? err.message : "无法发起 MCP OAuth 授权");
      }
    }),
    route("GET", "/v1/mcp-oauth/desktop-poll", async (ctx) => {
      const url = new URL(ctx.req.url ?? "/", relayConfig.publicUrl);
      const flowId = url.searchParams.get("flow_id") ?? "";
      if (!/^[A-Za-z0-9_-]{16,64}$/.test(flowId)) {
        throw new CloudApiError(CLOUD_ERRORS.UNAUTHORIZED, 400, "flow_id 非法");
      }
      sendJson(ctx.res, 200, mcpOAuthBroker.pollFlow(flowId));
    }),
    route("GET", "/v1/mcp-oauth/:provider/callback", async (ctx) => {
      const url = new URL(ctx.req.url ?? "/", relayConfig.publicUrl);
      const code = url.searchParams.get("code") ?? "";
      const state = url.searchParams.get("state") ?? "";
      const outcome = await mcpOAuthBroker.completeCallback(ctx.params.provider, code, state, relayConfig.publicUrl);
      const esc = (s: string) => s.replace(/[&<>"']/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", "\"": "&quot;", "'": "&#39;" }[ch] ?? ch));
      ctx.res.writeHead(outcome.ok ? 200 : 400, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
      ctx.res.end(
        `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>Ocira MCP 授权</title></head>` +
        `<body style="font-family:system-ui,sans-serif;display:grid;place-items:center;min-height:100vh;margin:0;background:#0f1115;color:#eef2f7">` +
        `<div style="max-width:440px;padding:28px;border-radius:16px;background:#181c23;border:1px solid #2b3240;text-align:center">` +
        `<h2 style="margin:0 0 10px">${outcome.ok ? "授权已完成" : "授权未完成"}</h2>` +
        `<p style="margin:0;color:#a9b3c4;line-height:1.6">${esc(outcome.message)}</p>` +
        `</div></body></html>`
      );
    }),

    // ---------- 商业化计费 ----------
    route("GET", "/v1/billing/plans", async (ctx) => {
      sendJson(ctx.res, 200, { plans: BILLING_PLANS });
    }),
    route("GET", "/v1/billing/overview", async (ctx) => {
      const userId = await requireUser(ctx);
      sendJson(ctx.res, 200, { ...(await billing.overview(userId)), pricing: gateway.getPricing() });
    }),
    route("GET", "/v1/billing/usage", async (ctx) => {
      const userId = await requireUser(ctx);
      sendJson(ctx.res, 200, { usage: await billing.listUsage(userId, queryLimit(ctx.req, 50)) });
    }),
    route("GET", "/v1/billing/ledger", async (ctx) => {
      const userId = await requireUser(ctx);
      sendJson(ctx.res, 200, { ledger: await billing.listLedger(userId, queryLimit(ctx.req, 50)) });
    }),
    route("POST", "/v1/billing/redeem", async (ctx) => {
      assertRateLimit(ctx.req);
      const userId = await requireUser(ctx);
      sendJson(ctx.res, 200, await billing.redeem(userId, ctx.body));
    }),
    route("POST", "/v1/billing/orders", async (ctx) => {
      const userId = await requireUser(ctx);
      const productId = String(ctx.body.productId ?? "");
      sendJson(ctx.res, 200, await billing.createOrder(userId, productId));
    }),
    route("GET", "/v1/billing/orders", async (ctx) => {
      const userId = await requireUser(ctx);
      sendJson(ctx.res, 200, { orders: await billing.listOrders(userId, queryLimit(ctx.req, 20)) });
    }),

    // ---------- official-cloud 云网关 ----------
    route("GET", "/v1/ai/models", async (ctx) => {
      await gateway.handleModels(ctx.req, ctx.res);
    }),
    route(
      "POST",
      "/v1/ai/chat/completions",
      async (ctx) => {
        await gateway.handleInference(ctx.req, ctx.res, "chat-completions");
      },
      { rawBody: true }
    ),
    route(
      "POST",
      "/v1/ai/responses",
      async (ctx) => {
        await gateway.handleInference(ctx.req, ctx.res, "responses");
      },
      { rawBody: true }
    ),
    route(
      "POST",
      "/v1/ai/gemini/models/:modelAction",
      async (ctx) => {
        await gateway.handleInference(ctx.req, ctx.res, "gemini", ctx.params.modelAction);
      },
      { rawBody: true }
    ),
    route(
      "POST",
      "/v1/ai/audio/transcriptions",
      async (ctx) => {
        await gateway.handleAudioTranscription(ctx.req, ctx.res);
      },
      { rawBody: true }
    ),

    // ---------- 手机端对话与记忆（云端落库） ----------
    route("GET", "/v1/chat/conversations", async (ctx) => {
      const userId = await requireUser(ctx);
      sendJson(ctx.res, 200, { conversations: await chat.listConversations(userId, queryLimit(ctx.req, 50)) });
    }),
    route("GET", "/v1/chat/conversations/:id", async (ctx) => {
      const userId = await requireUser(ctx);
      if (!(await chat.ownsConversation(userId, ctx.params.id))) {
        throw new CloudApiError(-32602, 404, "会话不存在或已删除");
      }
      const messages = await chat.listMessages(userId, ctx.params.id);
      sendJson(ctx.res, 200, { conversationId: ctx.params.id, messages });
    }),
    route("DELETE", "/v1/chat/conversations/:id", async (ctx) => {
      const userId = await requireUser(ctx);
      const deleted = await chat.deleteConversation(userId, ctx.params.id);
      if (!deleted) throw new CloudApiError(-32602, 404, "会话不存在或已删除");
      sendJson(ctx.res, 200, { deleted: true });
    }),
    route("GET", "/v1/chat/memories", async (ctx) => {
      const userId = await requireUser(ctx);
      ctx.res.setHeader("Cache-Control", "private, no-store");
      sendJson(ctx.res, 200, await chat.memory.list(userId));
    }),
    route("DELETE", "/v1/chat/memories/:id", async (ctx) => {
      const userId = await requireUser(ctx);
      const deleted = await chat.memory.remove(userId, { id: ctx.params.id });
      if (!deleted) throw new CloudApiError(-32602, 404, "记忆不存在或已删除");
      sendJson(ctx.res, 200, { deleted: true });
    }),
    route("DELETE", "/v1/chat/memories", async (ctx) => {
      await chat.memory.remove(await requireUser(ctx), "memories");
      sendJson(ctx.res, 200, { cleared: true });
    }),
    route("GET", "/v1/chat/prefs", async (ctx) => {
      const userId = await requireUser(ctx);
      ctx.res.setHeader("Cache-Control", "private, no-store");
      sendJson(ctx.res, 200, await chat.memory.getPreferences(userId));
    }),
    // Preserve the old combined switch. New clients use PATCH so an older
    // relay cannot silently turn a read-only choice into a write permission.
    route("PUT", "/v1/chat/prefs", async (ctx) => {
      const userId = await requireUser(ctx);
      const enabled = ctx.body?.memoryEnabled;
      if (typeof enabled !== "boolean" || Object.keys(ctx.body).length !== 1) {
        throw new CloudApiError(-32602, 400, "旧版接口只接受 memoryEnabled 布尔值");
      }
      sendJson(ctx.res, 200, await chat.memory.setPreferences(userId, enabled, enabled));
    }),
    route("PATCH", "/v1/chat/prefs", async (ctx) => {
      const userId = await requireUser(ctx);
      const { memoryEnabled, memoryAutoGenerate, memoryRevision } = ctx.body ?? {};
      if (typeof memoryEnabled !== "boolean" || typeof memoryAutoGenerate !== "boolean"
          || (!memoryEnabled && memoryAutoGenerate) || typeof memoryRevision !== "string"
          || !/^[0-9]{1,19}$/.test(memoryRevision) || Object.keys(ctx.body).length !== 3) {
        throw new CloudApiError(-32602, 400, "请提交有效的记忆开关和版本号");
      }
      sendJson(ctx.res, 200, await chat.memory.setPreferences(userId, memoryEnabled, memoryAutoGenerate, memoryRevision));
    }),
    route("DELETE", "/v1/chat/data", async (ctx) => {
      await chat.memory.remove(await requireUser(ctx), "all");
      sendJson(ctx.res, 200, { cleared: true });
    }),

    // ---------- 桌面 Bot 身份备份 ----------
    route("GET", "/v1/bots", async (ctx) => {
      sendJson(ctx.res, 200, await accountBots(ctx).list(await requireUser(ctx)));
    }),
    route("GET", "/v1/bots/:id", async (ctx) => {
      sendJson(ctx.res, 200, await accountBots(ctx).get(await requireUser(ctx), ctx.params.id));
    }),
    route("PUT", "/v1/bots/:id", async (ctx) => {
      sendJson(ctx.res, 200, await accountBots(ctx).put(await requireUser(ctx), ctx.params.id, ctx.body));
    }, { bodyLimit: 3 * 1024 * 1024 }),
    route("DELETE", "/v1/bots/:id", async (ctx) => {
      sendJson(ctx.res, 200, await accountBots(ctx).remove(await requireUser(ctx), ctx.params.id));
    }),

    // ---------- 三端云端历史与私有附件 ----------
    route("POST", "/v1/history/sync", async (ctx) => {
      const userId = await requireUser(ctx);
      sendJson(ctx.res, 200, await history.syncBatch(userId, ctx.body as never));
    }, { bodyLimit: MAX_HISTORY_BODY_BYTES }),
    route("GET", "/v1/history/conversations", async (ctx) => {
      const userId = await requireUser(ctx);
      const url = new URL(ctx.req.url ?? "/", "http://localhost");
      sendJson(ctx.res, 200, await history.listConversations(userId, {
        limit: queryLimit(ctx.req, 50),
        archived: url.searchParams.get("archived") === "true" || url.searchParams.get("archived") === "1",
        cursor: url.searchParams.get("cursor")
      }));
    }),
    route("GET", "/v1/history/conversations/:id/messages", async (ctx) => {
      const userId = await requireUser(ctx);
      if (!(await chat.ownsConversation(userId, ctx.params.id))) {
        throw new CloudApiError(-32602, 404, "会话不存在或已删除");
      }
      const url = new URL(ctx.req.url ?? "/", "http://localhost");
      const result = await history.listMessagePage(userId, ctx.params.id, {
        limit: queryLimit(ctx.req, 100),
        before: url.searchParams.get("before")
      });
      const ids = result.messages.flatMap((m) => (m.attachments ?? []).map((a) => a.id));
      const views = await attachments.listForUser(userId, ids);
      const byId = new Map(views.map((a) => [a.id, a]));
      result.messages = result.messages.map((m) => ({
        ...m,
        attachments: (m.attachments ?? []).map((a) => byId.get(a.id)).filter((a): a is NonNullable<typeof a> => Boolean(a))
      }));
      sendJson(ctx.res, 200, { ...result, conversationId: ctx.params.id });
    }),
    route("PATCH", "/v1/history/conversations/:id", async (ctx) => {
      const userId = await requireUser(ctx);
      await history.updateConversation(userId, ctx.params.id, {
        title: ctx.body.title,
        archived: ctx.body.archived
      });
      sendJson(ctx.res, 200, { updated: true });
    }),
    route("DELETE", "/v1/history/conversations/:id", async (ctx) => {
      const userId = await requireUser(ctx);
      sendJson(ctx.res, 200, await history.deleteConversation(userId, ctx.params.id));
    }),
    route("GET", "/v1/history/tasks", async (ctx) => {
      const userId = await requireUser(ctx);
      const url = new URL(ctx.req.url ?? "/", "http://localhost");
      sendJson(ctx.res, 200, await history.listTasks(userId, {
        limit: queryLimit(ctx.req, 50),
        archived: url.searchParams.get("archived") === "true",
        deviceId: url.searchParams.get("deviceId") ?? undefined,
        cursor: url.searchParams.get("cursor")
      }));
    }),
    route("GET", "/v1/history/tasks/:deviceId/:taskId", async (ctx) => {
      const userId = await requireUser(ctx);
      sendJson(ctx.res, 200, await history.getTask(userId, ctx.params.deviceId, ctx.params.taskId));
    }),
    route("GET", "/v1/history/tasks/:deviceId/:taskId/events", async (ctx) => {
      const userId = await requireUser(ctx);
      const url = new URL(ctx.req.url ?? "/", "http://localhost");
      sendJson(ctx.res, 200, await history.getTaskEvents(userId, ctx.params.deviceId, ctx.params.taskId, {
        limit: queryLimit(ctx.req, 200),
        beforeSeq: Number(url.searchParams.get("beforeSeq") ?? 0),
        sinceSeq: Number(url.searchParams.get("sinceSeq") ?? 0)
      }));
    }),
    route("POST", "/v1/attachments/upload", async (ctx) => {
      const userId = await requireUser(ctx);
      const view = await attachments.uploadImage(userId, {
        deviceId: ctx.body.deviceId === undefined ? "" : String(ctx.body.deviceId),
        localId: ctx.body.localId === undefined ? undefined : String(ctx.body.localId),
        kind: ctx.body.kind === "avatar" || ctx.body.kind === "task" ? ctx.body.kind : "chat",
        name: ctx.body.name === undefined ? undefined : String(ctx.body.name),
        mimeType: ctx.body.mimeType === undefined ? undefined : String(ctx.body.mimeType),
        data: ctx.body.data === undefined ? undefined : String(ctx.body.data),
        conversationId: ctx.body.conversationId === undefined ? undefined : String(ctx.body.conversationId),
        taskId: ctx.body.taskId === undefined ? undefined : String(ctx.body.taskId)
      });
      // 客户端永远不需要知道 objectKey，签名 URL 才是唯一访问路径。
      const { objectKey: _objectKey, ...safe } = view;
      sendJson(ctx.res, 200, safe);
    }, { bodyLimit: MAX_IMAGE_BODY_BYTES }),
    route("GET", "/v1/attachments/:id/url", async (ctx) => {
      const userId = await requireUser(ctx);
      const row = await attachments.getOwned(userId, ctx.params.id);
      sendJson(ctx.res, 200, { url: await attachments.signedUrl(row), expiresIn: 300 });
    }),
    route("DELETE", "/v1/attachments/:id", async (ctx) => {
      const userId = await requireUser(ctx);
      sendJson(ctx.res, 200, await attachments.remove(userId, ctx.params.id));
    }),
    // 本地对象驱动的签名内容路由：签名绑定附件 id 与过期时间，不依赖 Bucket 公共读。
    route("GET", "/v1/attachments/:id/content", async (ctx) => {
      const url = new URL(ctx.req.url ?? "/", "http://localhost");
      attachments.assertLocalSignature(
        ctx.params.id,
        url.searchParams.get("expires"),
        url.searchParams.get("signature")
      );
      const image = await attachments.openBySignedId(ctx.params.id);
      ctx.res.writeHead(200, {
        "Content-Type": image.mimeType,
        "Content-Length": image.body.length,
        "Cache-Control": "private, max-age=60",
        "X-Content-Type-Options": "nosniff"
      });
      ctx.res.end(image.body);
    }),

    // ---------- 远程操作（设备中继） ----------
    route("POST", "/v1/remote/hosts", async (ctx) => {
      const userId = await requireUser(ctx);
      sendJson(ctx.res, 200, await remote.registerHost(userId, ctx.body));
    }),
    route("GET", "/v1/remote/hosts", async (ctx) => {
      const userId = await requireUser(ctx);
      sendJson(ctx.res, 200, { hosts: await remote.listHosts(userId) });
    }),
    route("DELETE", "/v1/remote/hosts/:id", async (ctx) => {
      const userId = await requireUser(ctx);
      const pairingIds = await remote.pairingIdsOfHost(ctx.params.id);
      const result = await remote.revokeHost(userId, ctx.params.id);
      for (const pairingId of pairingIds) remoteHub.dropPairing(pairingId);
      sendJson(ctx.res, 200, result);
    }),
    route("POST", "/v1/remote/pairings", async (ctx) => {
      const userId = await requireUser(ctx);
      sendJson(ctx.res, 200, await remote.createPairing(userId, ctx.body));
    }),
    route("GET", "/v1/remote/pairings", async (ctx) => {
      const userId = await requireUser(ctx);
      const pairings = await remote.listPairings(userId);
      sendJson(ctx.res, 200, {
        pairings: pairings.map((p) => ({ ...p, online: remoteHub.isClientOnline(p.id) }))
      });
    }),
    route("POST", "/v1/remote/pairings/claim", async (ctx) => {
      assertRateLimit(ctx.req);
      const userId = await requireUser(ctx);
      sendJson(ctx.res, 200, await remote.claimPairing(userId, ctx.body));
    }),
    route("DELETE", "/v1/remote/pairings/:id", async (ctx) => {
      const userId = await requireUser(ctx);
      const result = await remote.revokePairing(userId, ctx.params.id);
      if (result.revoked) remoteHub.dropPairing(ctx.params.id);
      sendJson(ctx.res, 200, result);
    }),
    // 扫码入口：302 到 Web 端远控页。浏览器会保留原 URL 的 # 片段（端到端密钥不经过中继）
    route("GET", "/v1/remote/pair", async (ctx) => {
      const url = new URL(ctx.req.url ?? "/", relayConfig.publicUrl);
      const code = url.searchParams.get("code") ?? "";
      const target = new URL(`${relayConfig.webAppUrl}/remote`);
      if (code) target.searchParams.set("code", code);
      target.searchParams.set("relay", relayConfig.publicUrl);
      ctx.res.writeHead(302, { Location: target.toString() });
      ctx.res.end();
    }),

    // ---------- 离线远控指令邮箱（桌面离线排队，恢复在线自动投递执行） ----------
    route("POST", "/v1/remote/offline-commands", async (ctx) => {
      if (!extras?.offlineCommands) throw new CloudApiError(-32601, 501, "离线指令邮箱未启用");
      const userId = await requireUser(ctx);
      const res = await extras.offlineCommands.enqueue(userId, ctx.body);
      if (res.command.status === "pending") {
        remoteHub.notifyHost(res.command.hostId, { sys: "offline_commands_ready", commandId: res.command.id });
      }
      sendJson(ctx.res, 200, res);
    }, { bodyLimit: 512 * 1024 }),
    route("GET", "/v1/remote/offline-commands", async (ctx) => {
      if (!extras?.offlineCommands) throw new CloudApiError(-32601, 501, "离线指令邮箱未启用");
      const userId = await requireUser(ctx);
      const url = new URL(ctx.req.url ?? "/", "http://localhost");
      const commands = await extras.offlineCommands.listForUser(userId, {
        hostId: url.searchParams.get("hostId") ?? undefined,
        status: url.searchParams.get("status") ?? undefined,
        limit: queryLimit(ctx.req, 50)
      });
      sendJson(ctx.res, 200, { commands });
    }),
    route("DELETE", "/v1/remote/offline-commands/:id", async (ctx) => {
      if (!extras?.offlineCommands) throw new CloudApiError(-32601, 501, "离线指令邮箱未启用");
      const userId = await requireUser(ctx);
      sendJson(ctx.res, 200, await extras.offlineCommands.cancelForUser(userId, ctx.params.id));
    }),
    route("POST", "/v1/remote/host/offline-commands/pull", async (ctx) => {
      if (!extras?.offlineCommands) throw new CloudApiError(-32601, 501, "离线指令邮箱未启用");
      const host = await requireHost(ctx);
      const limit = Number(ctx.body.limit ?? 20);
      const commands = await extras.offlineCommands.pullForHost(host.hostId, Number.isFinite(limit) ? limit : 20);
      sendJson(ctx.res, 200, { commands });
    }),
    route("POST", "/v1/remote/host/offline-commands/:id/ack", async (ctx) => {
      if (!extras?.offlineCommands) throw new CloudApiError(-32601, 501, "离线指令邮箱未启用");
      const host = await requireHost(ctx);
      const command = await extras.offlineCommands.ackFromHost(host.hostId, ctx.params.id, ctx.body);
      if (command.pairingId) {
        remoteHub.notifyClient(command.pairingId, {
          sys: "offline_command_updated",
          commandId: command.id,
          status: command.status
        });
      }
      sendJson(ctx.res, 200, { command });
    }, { bodyLimit: 512 * 1024 }),

    // ---------- 云端自主回退执行（无桌面宿主在线时直接执行任务并落入 cloud_tasks） ----------
    route("POST", "/v1/remote/cloud-tasks", async (ctx) => {
      if (!extras?.cloudExecutor) throw new CloudApiError(-32601, 501, "云端回退执行器未启用");
      const userId = await requireUser(ctx);
      sendJson(ctx.res, 200, await extras.cloudExecutor.runTask(userId, ctx.body));
    }, { bodyLimit: 256 * 1024 }),

    // ---------- 跨宿主分布式共享任务队列与租约机制 ----------
    route("POST", "/v1/queue/tasks", async (ctx) => {
      if (!extras?.distributedQueue) throw new CloudApiError(-32601, 501, "分布式任务队列未启用");
      const identity = await requireUserOrHost(ctx);
      const res = await extras.distributedQueue.enqueue(identity.userId, ctx.body);
      // 唤醒有权限且在线的开发机尽快认领
      const hosts = await remote.listHosts(identity.userId);
      for (const h of hosts) {
        if (h.online && (!res.task.targetHostId || res.task.targetHostId === h.id)) {
          remoteHub.notifyHost(h.id, { sys: "distributed_queue_ready", taskId: res.task.id });
        }
      }
      sendJson(ctx.res, 200, res);
    }, { bodyLimit: 256 * 1024 }),
    route("GET", "/v1/queue/tasks", async (ctx) => {
      if (!extras?.distributedQueue) throw new CloudApiError(-32601, 501, "分布式任务队列未启用");
      const identity = await requireUserOrHost(ctx);
      const url = new URL(ctx.req.url ?? "/", "http://localhost");
      const tasks = await extras.distributedQueue.listForUser(identity.userId, {
        status: url.searchParams.get("status") ?? undefined,
        limit: queryLimit(ctx.req, 50)
      });
      sendJson(ctx.res, 200, { tasks });
    }),
    route("GET", "/v1/queue/tasks/:id", async (ctx) => {
      if (!extras?.distributedQueue) throw new CloudApiError(-32601, 501, "分布式任务队列未启用");
      const identity = await requireUserOrHost(ctx);
      sendJson(ctx.res, 200, { task: await extras.distributedQueue.getForUser(identity.userId, ctx.params.id) });
    }),
    route("DELETE", "/v1/queue/tasks/:id", async (ctx) => {
      if (!extras?.distributedQueue) throw new CloudApiError(-32601, 501, "分布式任务队列未启用");
      const identity = await requireUserOrHost(ctx);
      sendJson(ctx.res, 200, await extras.distributedQueue.cancel(identity.userId, ctx.params.id));
    }),
    route("POST", "/v1/queue/host/heartbeat", async (ctx) => {
      if (!extras?.distributedQueue) throw new CloudApiError(-32601, 501, "分布式任务队列未启用");
      const host = await requireHost(ctx);
      sendJson(ctx.res, 200, await extras.distributedQueue.heartbeatHost(host.hostId, ctx.body));
    }),
    route("POST", "/v1/queue/host/claim", async (ctx) => {
      if (!extras?.distributedQueue) throw new CloudApiError(-32601, 501, "分布式任务队列未启用");
      const host = await requireHost(ctx);
      sendJson(ctx.res, 200, await extras.distributedQueue.claim(host.hostId, host.userId, ctx.body));
    }),
    route("POST", "/v1/queue/host/tasks/:id/renew", async (ctx) => {
      if (!extras?.distributedQueue) throw new CloudApiError(-32601, 501, "分布式任务队列未启用");
      const host = await requireHost(ctx);
      sendJson(ctx.res, 200, await extras.distributedQueue.renewLease(host.hostId, ctx.params.id, ctx.body));
    }),
    route("POST", "/v1/queue/host/tasks/:id/running", async (ctx) => {
      if (!extras?.distributedQueue) throw new CloudApiError(-32601, 501, "分布式任务队列未启用");
      const host = await requireHost(ctx);
      sendJson(ctx.res, 200, { task: await extras.distributedQueue.markRunning(host.hostId, ctx.params.id, ctx.body) });
    }),
    route("POST", "/v1/queue/host/tasks/:id/complete", async (ctx) => {
      if (!extras?.distributedQueue) throw new CloudApiError(-32601, 501, "分布式任务队列未启用");
      const host = await requireHost(ctx);
      sendJson(ctx.res, 200, { task: await extras.distributedQueue.complete(host.hostId, ctx.params.id, ctx.body) });
    }),
    route("POST", "/v1/queue/host/tasks/:id/release", async (ctx) => {
      if (!extras?.distributedQueue) throw new CloudApiError(-32601, 501, "分布式任务队列未启用");
      const host = await requireHost(ctx);
      sendJson(ctx.res, 200, { task: await extras.distributedQueue.release(host.hostId, ctx.params.id, ctx.body) });
    }),

    // ---------- 桌面端更新推送（SSE 订阅 + 发布广播） ----------
    route("GET", "/v1/updates/latest", async (ctx) => {
      await requireUser(ctx);
      if (!extras?.updates) throw new CloudApiError(-32601, 501, "更新推送未启用");
      sendJson(ctx.res, 200, { update: await extras.updates.latest() });
    }),
    // SSE 订阅：Authorization: Bearer accessToken；连接即先收到当前最新版本快照，
    // 之后每次发布/元数据变化广播 update.available，每 25s 发一条注释心跳。
    route("GET", "/v1/updates/stream", async (ctx) => {
      await requireUser(ctx);
      if (!extras?.updates) throw new CloudApiError(-32601, 501, "更新推送未启用");
      const updates = extras.updates;
      const { req, res } = ctx;
      res.writeHead(200, {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-cache, no-transform",
        Connection: "keep-alive",
        "X-Accel-Buffering": "no"
      });
      // 建议客户端断线后 5s 重连
      res.write(`retry: ${DESKTOP_UPDATE_RETRY_MS}\n\n`);
      let lastId: string | null = null;
      let lastPublishedAt = -1;
      const send = (release: DesktopUpdateRelease) => {
        const id = `${release.version}:${release.publishedAt}`;
        // 去重并防止快照晚到覆盖已广播的更新版本
        if (id === lastId || release.publishedAt < lastPublishedAt) return;
        lastId = id;
        lastPublishedAt = release.publishedAt;
        res.write(formatUpdateFrame(release));
      };
      // 先订阅再取快照，避免两者之间发生的发布被漏掉
      const unsubscribe = updates.subscribe({ send, close: () => res.end() });
      try {
        const latest = await updates.latest();
        if (latest) send(latest);
      } catch {
        // 首帧快照读取失败不致命：后续广播仍可用，客户端重连会再取一次
      }
      const heartbeat = setInterval(() => {
        res.write(`: heartbeat ${Date.now()}\n\n`);
      }, relayConfig.updateHeartbeatMs);
      heartbeat.unref?.();
      let cleaned = false;
      const cleanup = () => {
        if (cleaned) return;
        cleaned = true;
        clearInterval(heartbeat);
        unsubscribe();
      };
      req.on("close", cleanup);
      res.on("close", cleanup);
    }),
    route("POST", "/v1/updates/publish", async (ctx) => {
      requireUpdatePublisher(ctx);
      if (!extras?.updates) throw new CloudApiError(-32601, 501, "更新推送未启用");
      const result = await extras.updates.publish(ctx.body);
      sendJson(ctx.res, 200, { update: result.release, changed: result.changed, delivered: result.delivered });
    }),

    // ---------- 管理端（ADMIN_API_KEY） ----------
    route("POST", "/v1/admin/redeem-codes", async (ctx) => {
      requireAdmin(ctx);
      sendJson(ctx.res, 200, await billing.adminCreateRedeemCodes(ctx.body));
    }),
    route("GET", "/v1/admin/redeem-codes", async (ctx) => {
      requireAdmin(ctx);
      sendJson(ctx.res, 200, { codes: await billing.adminListRedeemCodes(queryLimit(ctx.req, 100)) });
    }),
    route("POST", "/v1/admin/users/:id/balance", async (ctx) => {
      requireAdmin(ctx);
      const amount = Number(ctx.body.amount);
      if (!Number.isInteger(amount) || amount === 0) {
        throw new CloudApiError(-32602, 400, "amount 必须为非零整数");
      }
      sendJson(ctx.res, 200, await billing.adminAdjustBalance(ctx.params.id, amount, ctx.body.note ? String(ctx.body.note) : undefined));
    }),
    route("POST", "/v1/admin/orders/:id/complete", async (ctx) => {
      requireAdmin(ctx);
      sendJson(ctx.res, 200, await billing.adminCompleteOrder(ctx.params.id));
    })
  ];

  const remoteHub = new RemoteHub(remote);

  const server = createServer(async (req, res) => {
    applyCors(req, res);
    if (req.method === "OPTIONS") {
      res.writeHead(204);
      res.end();
      return;
    }
    const pathname = (req.url ?? "/").split("?")[0];
    try {
      for (const r of routes) {
        if (r.method !== req.method) continue;
        const match = r.pattern.exec(pathname);
        if (!match) continue;
        const params: Record<string, string> = {};
        r.keys.forEach((key, i) => (params[key] = decodeURIComponent(match[i + 1])));
        const body = r.rawBody ? {} : await readBody(req, r.bodyLimit);
        await r.handler({ req, res, params, body });
        return;
      }
      sendError(res, 404, -32601, "接口不存在");
    } catch (err) {
      if (err instanceof CloudApiError) {
        sendError(res, err.httpStatus, err.code, err.message);
      } else if (err instanceof Error && err.name === "ZodError") {
        const issues = (err as { issues?: Array<{ message?: string }> }).issues;
        const detail = issues?.[0]?.message || err.message;
        sendError(res, 400, -32602, `参数不合法: ${detail}`);
      } else {
        console.error("[CloudRelay] HTTP 处理异常:", err instanceof Error ? err.name : "unknown");
        sendError(res, 500, -32603, "服务内部错误");
      }
    }
  });

  // 远程操作 WebSocket 中枢：/v1/remote/ws 升级请求由它接管，其余路径直接断开
  remoteHub.attach(server);
  return { server, remoteHub };
}
