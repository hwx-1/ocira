import type { IncomingMessage, ServerResponse } from "node:http";
import { relayConfig } from "../config.js";

/**
 * 推送通知：审批挂起且该用户无任何在线客户端时，向手机推送秒级唤醒。
 * 渠道优先级：用户账号面板配置 → 服务端环境变量兜底。全部走 HTTP，无 SDK 依赖。
 */
export interface PushTarget {
  barkKey?: string;
  telegramChatId?: string;
  feishuWebhook?: string;
}

export async function pushApprovalNotice(target: PushTarget, title: string, body: string, link?: string): Promise<void> {
  const jobs: Promise<unknown>[] = [];

  if (target.barkKey) {
    const url = `${relayConfig.push.barkServer}/${encodeURIComponent(target.barkKey)}/${encodeURIComponent(title)}/${encodeURIComponent(body)}${link ? `?url=${encodeURIComponent(link)}` : ""}`;
    jobs.push(fetch(url).catch((err) => console.error("[Push] Bark 推送失败:", String(err))));
  }

  if (target.telegramChatId && relayConfig.push.telegramBotToken) {
    const text = `*${title}*\n${body}${link ? `\n[打开审批中心](${link})` : ""}`;
    jobs.push(
      fetch(`https://api.telegram.org/bot${relayConfig.push.telegramBotToken}/sendMessage`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ chat_id: target.telegramChatId, text, parse_mode: "Markdown" })
      }).catch((err) => console.error("[Push] Telegram 推送失败:", String(err)))
    );
  }

  if (target.feishuWebhook) {
    jobs.push(
      fetch(target.feishuWebhook, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          msg_type: "text",
          content: { text: `${title}\n${body}${link ? `\n${link}` : ""}` }
        })
      }).catch((err) => console.error("[Push] 飞书推送失败:", String(err)))
    );
  }

  await Promise.allSettled(jobs);
}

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
    res.setHeader("Access-Control-Allow-Methods", "GET, POST, PUT, DELETE, OPTIONS");
    res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization");
    res.setHeader("Access-Control-Max-Age", "86400");
  }
}