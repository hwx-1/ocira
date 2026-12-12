import type { IncomingMessage, ServerResponse } from "node:http";
import { relayConfig } from "../config.js";

/** CORS：仅放行 Web 工作台来源与本地开发端口 */
export function applyCors(req: IncomingMessage, res: ServerResponse) {
  const origin = req.headers.origin;
  if (!origin) return;
  const allowed =
    origin === relayConfig.webAppUrl ||
    /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin);
  if (allowed) {
    res.setHeader("Access-Control-Allow-Origin", origin);
    res.setHeader("Vary", "Origin");
    res.setHeader("Access-Control-Allow-Methods", "GET, POST, PUT, PATCH, DELETE, OPTIONS");
    res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization");
    res.setHeader("Access-Control-Expose-Headers", "X-Conversation-Id, X-Request-Id");
    res.setHeader("Access-Control-Max-Age", "86400");
  }
}
