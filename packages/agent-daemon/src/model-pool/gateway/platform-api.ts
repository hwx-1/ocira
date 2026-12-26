import { platformFetch, platformRead } from "./platform-network.js";
import { z } from "zod";
import type { PlatformQuota, ModelCapability } from "@myagent/protocol-sdk";

export function httpsOrigin(raw: unknown): string {
  try {
    const url = new URL(String(raw).trim());
    if (url.protocol === "https:" && !url.username && !url.password && !url.search && !url.hash && url.pathname === "/") {
      return url.origin;
    }
  } catch { /* show the same safe error for malformed addresses */ }
  throw new Error("请输入完整的 HTTPS 站点地址，不含路径、参数或凭证");
}

export function platformName(raw: unknown): string {
  const name = typeof raw === "string" ? raw.trim() : "";
  if (!name || name.length > 48 || /[\p{Cc}\p{Cf}]/u.test(name)) throw new Error("请输入 1 到 48 个字符的平台名称");
  return name;
}

export function compatibleBase(raw: unknown): string {
  try {
    const url = new URL(String(raw).trim());
    if (url.protocol === "https:" && !url.username && !url.password && !url.search && !url.hash) {
      const path = url.pathname.replace(/\/+$/, "");
      return url.origin + (path || "/v1");
    }
  } catch { /* report the field, never echo a URL that may contain credentials */ }
  throw new Error("请输入 HTTPS 接口地址，不含账号、参数或片段");
}

export class PlatformExpired extends Error {
  constructor(apiKey = false) {
    super(apiKey ? "API Key 无效或已失效，请重新配置" : "平台登录已失效，请重新使用 Lark 登录");
  }
}

/** OpenAI-compatible model discovery never sends a chat or any workspace content. */
export async function listKeyModels(base: string, token: string) {
  const response = await platformRead(base + "/models", { Authorization: "Bearer " + token }, 20_000).catch(() => { throw new Error("无法连接模型平台，请检查网络和接口地址"); });
  if (response.status === 401) throw new PlatformExpired(true);
  if (!response.ok) throw new Error("无法读取模型列表（HTTP " + response.status + "），请检查接口地址和权限");
  const list = z.object({ data: z.array(z.unknown()) }).safeParse(await response.json().catch(() => null));
  if (!list.success) throw new Error("平台没有返回兼容的模型列表，请检查 OpenAI 兼容接口地址");
  const seen = new Set<string>();
  const rows = list.data.data.flatMap(row => {
    const item = z.object({
      id: z.string().trim().min(1), capabilities: z.object({
        tool_call: z.boolean().optional(), vision: z.boolean().optional()
      }).nullish()
    }).safeParse(row);
    if (!item.success) return [];
    const { id, capabilities: hints } = item.data;
    if (seen.has(id) || id.includes(token) || /^(?:text-embedding-|whisper-|tts-|dall-e-|gpt-image-|omni-moderation-)/i.test(id)) return [];
    seen.add(id);
    const capabilities: ModelCapability[] = ["coding"];
    if (hints?.tool_call !== false) capabilities.push("tool_use", "structured_output");
    if (hints?.vision) capabilities.push("vision");
    return [{ modelId: id, name: id, capabilities, contextWindow: 8192 }];
  });
  if (!rows.length) throw new Error("当前密钥下没有可用的对话模型");
  return rows;
}

export function requestHeaders(token?: string, corpId?: string): Headers {
  const headers = new Headers({ "Content-Type": "application/json", "X-Timezone": Intl.DateTimeFormat().resolvedOptions().timeZone });
  if (token) headers.set("Authorization", "Bearer " + token);
  if (corpId) headers.set("X-Corp-Id", corpId);
  return headers;
}

export async function sdk<T extends z.ZodTypeAny>(
  origin: string, path: string, schema: T, options: { token?: string; corpId?: string; body?: object } = {}
): Promise<z.output<T>> {
  const url = origin + "/sdk/v1/" + path;
  const headers = requestHeaders(options.token, options.corpId);
  const request = options.body || path.includes("/authorize-url?")
    ? platformFetch(url, {
      headers, method: options.body ? "POST" : "GET", body: options.body ? JSON.stringify(options.body) : undefined,
      signal: AbortSignal.timeout(15_000), redirect: "error"
    })
    : platformRead(url, headers);
  const response = await request.catch(() => { throw new Error("无法连接模型平台，请确认网络和 API 地址"); });
  const result = await response.json().catch(() => null) as { code?: number; data?: unknown } | null;
  if (options.token && (response.status === 401 || result?.code === 401)) throw new PlatformExpired();
  if (!response.ok || (result?.code !== undefined && result.code !== 0)) {
    throw new Error("模型平台请求未通过（" + (result?.code || response.status) + "），请检查登录渠道、企业权限或重试");
  }
  // /models uses an Anthropic list envelope. The other endpoints use { code, msg, data }.
  const parsed = schema.safeParse(result?.data);
  if (!parsed.success) throw new Error("模型平台返回格式异常，请检查服务地址和版本");
  return parsed.data;
}

export const quotaSchema = z.object({
  summary: z.object({
    month_cost: z.string(), month_calls: z.number(), month_tokens: z.number()
  }).optional(),
  unlimited: z.boolean(),
  periods: z.array(z.object({
    period: z.string(), remaining: z.string().nullable(), consumed: z.string(),
    unlimited: z.boolean(), exceeded: z.boolean(), percent: z.number()
  }))
}) satisfies z.ZodType<PlatformQuota>;

const property = z.object({ is_support: z.boolean().optional(), value: z.number().optional() });
const modelSchema = z.object({
  model_id: z.string().trim().min(1), display_name: z.string().optional(),
  sdk_messages_supported: z.boolean().optional(), protocol: z.string().nullish(),
  capabilities: z.object({ tool_call: z.boolean().optional(), vision: z.boolean().optional() }).nullish(),
  properties: z.object({ tool_call: property.optional(), vision: property.optional(), context_window: property.optional() }).nullish(),
  feature_overrides: z.object({ tool_use: z.boolean().optional(), vision: z.boolean().optional(), streaming: z.boolean().optional() }).nullish()
});

export function parseModels(data: unknown[]) {
  const seen = new Set<string>();
  return data.flatMap(row => {
    const parsed = modelSchema.safeParse(row);
    if (!parsed.success) return [];
    const m = parsed.data;
    if (seen.has(m.model_id) || !(m.sdk_messages_supported ?? Boolean(m.protocol)) || m.feature_overrides?.streaming === false) return [];
    seen.add(m.model_id);
    const capabilities: ModelCapability[] = ["coding"];
    if (m.feature_overrides?.tool_use ?? m.capabilities?.tool_call ?? m.properties?.tool_call?.is_support) {
      capabilities.push("tool_use", "structured_output");
    }
    if (m.feature_overrides?.vision ?? m.capabilities?.vision ?? m.properties?.vision?.is_support) capabilities.push("vision");
    const size = m.properties?.context_window?.value ?? 0;
    return [{
      modelId: m.model_id, name: m.display_name?.trim() || m.model_id, capabilities,
      contextWindow: Number.isInteger(size) && size >= 1024 && size <= 10_000_000 ? size : 8192
    }];
  });
}
