import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { CLOUD_ERRORS, CloudLogoutInputSchema, CloudOAuthExchangeInputSchema, CloudRefreshInputSchema } from "@myagent/protocol-sdk";
import { AccountService, CloudApiError } from "../auth/service.js";
import { verifyAccessToken } from "../auth/tokens.js";
import { relayConfig } from "../config.js";
import { applyCors } from "../push/notifier.js";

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

function sendJson(res: ServerResponse, status: number, data: unknown) {
  const payload = JSON.stringify(data);
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
  res.end(payload);
}

function sendError(res: ServerResponse, status: number, code: number, message: string) {
  sendJson(res, status, { error: { code, message } });
}

async function readBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  if (req.method === "GET" || req.method === "DELETE" || req.method === "OPTIONS") return {};
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY_BYTES) throw new CloudApiError(-32600, 413, "请求体过大");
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
}

function route(method: string, path: string, handler: Handler): Route {
  const keys: string[] = [];
  const pattern = new RegExp(
    "^" +
      path.replace(/:[^/]+/g, (seg) => {
        keys.push(seg.slice(1));
        return "([^/]+)";
      }) +
      "$"
  );
  return { method, pattern, keys, handler };
}

export function createHttpServer(accounts: AccountService): Server {
  const routes: Route[] = [
    route("GET", "/healthz", async (ctx) => sendJson(ctx.res, 200, { status: "alive", ts: Date.now() })),

    // ---------- 注册 / 验证 / 登录 ----------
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
      sendJson(ctx.res, 200, await accounts.me(userId));
    }),

    // ---------- OAuth ----------
    route("GET", "/v1/auth/oauth/:provider/start", async (ctx) => {
      const { authorizeUrl } = await accounts.oauthStart(ctx.params.provider, relayConfig.publicUrl);
      ctx.res.writeHead(302, { Location: authorizeUrl });
      ctx.res.end();
    }),
    route("GET", "/v1/auth/oauth/:provider/callback", async (ctx) => {
      const url = new URL(ctx.req.url ?? "/", relayConfig.publicUrl);
      const code = url.searchParams.get("code") ?? "";
      const state = url.searchParams.get("state") ?? "";
      const { otc } = await accounts.oauthCallback(ctx.params.provider, code, state, relayConfig.publicUrl);
      // 回到 Web 账号页，用一次性 otc 兑换会话（token 不进 URL）
      ctx.res.writeHead(302, { Location: `${relayConfig.webAppUrl}/?otc=${otc}#account` });
      ctx.res.end();
    }),
    route("POST", "/v1/auth/oauth/exchange", async (ctx) => {
      assertRateLimit(ctx.req);
      const input = CloudOAuthExchangeInputSchema.parse(ctx.body);
      sendJson(ctx.res, 200, await accounts.oauthExchange(input.otc, input.deviceName));
    }),

    // ---------- 设备管理 ----------
    route("GET", "/v1/devices", async (ctx) => {
      const userId = await requireUser(ctx);
      sendJson(ctx.res, 200, { devices: await accounts.listDevices(userId) });
    }),
    route("POST", "/v1/devices", async (ctx) => {
      const userId = await requireUser(ctx);
      sendJson(ctx.res, 200, await accounts.createDevice(userId, ctx.body));
    }),
    route("DELETE", "/v1/devices/:id", async (ctx) => {
      const userId = await requireUser(ctx);
      sendJson(ctx.res, 200, await accounts.deleteDevice(userId, ctx.params.id));
    }),

    // ---------- 推送设置 ----------
    route("GET", "/v1/push", async (ctx) => {
      const userId = await requireUser(ctx);
      sendJson(ctx.res, 200, await accounts.getPushSettings(userId));
    }),
    route("PUT", "/v1/push", async (ctx) => {
      const userId = await requireUser(ctx);
      sendJson(ctx.res, 200, await accounts.savePushSettings(userId, ctx.body));
    })
  ];

  return createServer(async (req, res) => {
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
        const body = await readBody(req);
        await r.handler({ req, res, params, body });
        return;
      }
      sendError(res, 404, -32601, "接口不存在");
    } catch (err) {
      if (err instanceof CloudApiError) {
        sendError(res, err.httpStatus, err.code, err.message);
      } else if (err instanceof Error && err.name === "ZodError") {
        sendError(res, 400, -32602, `参数不合法: ${err.message}`);
      } else {
        console.error("[CloudRelay] HTTP 处理异常:", err);
        sendError(res, 500, -32603, "服务内部错误");
      }
    }
  });
}