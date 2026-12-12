import { tool } from "ai";
import { z } from "zod";
import type { EngineSettings } from "@myagent/protocol-sdk";
import { engineSettings } from "../system/settings.js";

/**
 * 浏览器工具（设置页「浏览器」）：
 * - browser.open：在桌面端内置浏览器面板打开指定 URL；
 * - browser.fetch：按浏览器安全策略抓取网页正文与链接供模型阅读。
 * 严格遵守 settings.browser.enabled、仅 http/https、黑名单优先于白名单的域名规则。
 */

function hostMatchesRule(host: string, rawRule: string): boolean {
  const rule = rawRule.trim().toLowerCase().replace(/^\.+/, "");
  if (!rule) return false;
  return host === rule || host.endsWith(`.${rule}`);
}

export function isBrowserUrlAllowed(
  rawUrl: string,
  browser: EngineSettings["browser"] = engineSettings.get().browser
): { ok: true; url: URL } | { ok: false; reason: string } {
  if (!browser.enabled) {
    return { ok: false, reason: "内置浏览器已禁用：请先在「设置 → 浏览器」中开启" };
  }
  const trimmed = rawUrl.trim();
  if (!trimmed) return { ok: false, reason: "网址不能为空" };
  const normalized = /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
  let parsed: URL;
  try {
    parsed = new URL(normalized);
  } catch {
    return { ok: false, reason: `非法网址: ${rawUrl}` };
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return { ok: false, reason: `仅允许 http / https 协议，已拦截: ${parsed.protocol}` };
  }
  const host = parsed.hostname.toLowerCase();
  if (!host) return { ok: false, reason: "网址缺少主机名" };

  if (browser.blockedDomains.some((rule) => hostMatchesRule(host, rule))) {
    return { ok: false, reason: `域名命中浏览器黑名单: ${host}` };
  }
  const allowList = browser.allowedDomains.map((r) => r.trim()).filter(Boolean);
  if (allowList.length > 0 && !allowList.some((rule) => hostMatchesRule(host, rule))) {
    return { ok: false, reason: `域名不在浏览器白名单内: ${host}` };
  }
  return { ok: true, url: parsed };
}

function htmlToReadableText(html: string): { title: string; text: string } {
  const titleMatch = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html);
  const title = (titleMatch?.[1] ?? "").replace(/\s+/g, " ").trim();
  const stripped = html
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<noscript[\s\S]*?<\/noscript>/gi, " ")
    .replace(/<(?:br|p|div|li|tr|h[1-6])[^>]*>/gi, "\n")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .replace(/[ \t]{2,}/g, " ")
    .trim();
  return { title, text: stripped };
}

export function createBrowserTools(params: {
  taskId: string;
  openUrl: (url: string, taskId: string) => void;
  abortSignal?: AbortSignal;
}) {
  return {
    "browser.open": tool({
      description: "在桌面端内置浏览器面板中打开指定网页（遵守设置页「浏览器」的启用开关与域名策略）",
      parameters: z.object({
        url: z.string().describe("要打开的 http / https 网址")
      }),
      execute: async ({ url }) => {
        if (params.abortSignal?.aborted) throw new Error("任务已取消");
        const checked = isBrowserUrlAllowed(url);
        if (!checked.ok) throw new Error(checked.reason);
        params.openUrl(checked.url.toString(), params.taskId);
        return { opened: true, url: checked.url.toString() };
      }
    }),

    "browser.fetch": tool({
      description: "抓取指定网页的标题与可读正文（遵守设置页「浏览器」的启用开关与域名黑白名单）",
      parameters: z.object({
        url: z.string().describe("要抓取的 http / https 网址"),
        maxChars: z.number().int().min(500).max(40_000).default(12_000).describe("返回正文最大字符数")
      }),
      execute: async ({ url, maxChars }) => {
        if (params.abortSignal?.aborted) throw new Error("任务已取消");
        const checked = isBrowserUrlAllowed(url);
        if (!checked.ok) throw new Error(checked.reason);

        const controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(), 15_000);
        const onParentAbort = () => controller.abort();
        params.abortSignal?.addEventListener("abort", onParentAbort, { once: true });
        try {
          const res = await fetch(checked.url.toString(), {
            method: "GET",
            redirect: "follow",
            signal: controller.signal,
            headers: {
              "user-agent": "Ocira-Browser/1.0",
              accept: "text/html,application/xhtml+xml,text/plain,application/json;q=0.9,*/*;q=0.8"
            }
          });
          // 重定向后的最终 URL 也必须通过域名策略检查
          const finalChecked = isBrowserUrlAllowed(res.url || checked.url.toString());
          if (!finalChecked.ok) throw new Error(`重定向目标被拦截: ${finalChecked.reason}`);

          const contentType = res.headers.get("content-type") ?? "";
          const rawBody = await res.text();
          if (contentType.includes("text/html") || contentType.includes("application/xhtml")) {
            const { title, text } = htmlToReadableText(rawBody);
            return {
              url: finalChecked.url.toString(),
              status: res.status,
              contentType,
              title,
              content: text.slice(0, maxChars),
              truncated: text.length > maxChars
            };
          }
          return {
            url: finalChecked.url.toString(),
            status: res.status,
            contentType,
            title: "",
            content: rawBody.slice(0, maxChars),
            truncated: rawBody.length > maxChars
          };
        } finally {
          clearTimeout(timeout);
          params.abortSignal?.removeEventListener("abort", onParentAbort);
        }
      }
    })
  };
}
