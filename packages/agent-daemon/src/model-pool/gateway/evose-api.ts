import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import type { EvoseOrigins, EvoseQuota, ModelCapability } from "@myagent/protocol-sdk";

export function httpsOrigin(raw: unknown): string {
  try {
    const url = new URL(String(raw).trim());
    if (url.protocol === "https:" && !url.username && !url.password && !url.search && !url.hash && url.pathname === "/") {
      return url.origin;
    }
  } catch { /* show the same safe error for malformed addresses */ }
  throw new Error("请输入完整的 HTTPS 站点地址，不含路径、参数或凭证");
}

/** Use only the public host hint. The Evose desktop client's credential store is never used. */
export function suggestedOrigins(): EvoseOrigins {
  try {
    const settings = JSON.parse(readFileSync(join(homedir(), ".evose", "settings.json"), "utf8"));
    const apiOrigin = httpsOrigin(settings?.evoseAuth?.baseUrl);
    return { apiOrigin, webOrigin: apiOrigin.replace(/^https:\/\/api\./, "https://") };
  } catch { return { apiOrigin: "", webOrigin: "" }; }
}

export class EvoseExpired extends Error {
  constructor() { super("EvoseAI 登录已失效，请重新使用 Lark 登录"); }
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
  const response = await fetch(origin + "/sdk/v1/" + path, {
    headers: requestHeaders(options.token, options.corpId),
    method: options.body ? "POST" : "GET", body: options.body ? JSON.stringify(options.body) : undefined,
    signal: AbortSignal.timeout(15_000), redirect: "error"
  }).catch(() => { throw new Error("无法连接 EvoseAI，请确认公司网络和 API 地址"); });
  const result = await response.json().catch(() => null) as { code?: number; data?: unknown } | null;
  if (options.token && (response.status === 401 || result?.code === 401)) throw new EvoseExpired();
  if (!response.ok || (result?.code !== undefined && result.code !== 0)) {
    throw new Error("EvoseAI 请求未通过（" + (result?.code || response.status) + "），请检查登录渠道、企业权限或重试");
  }
  // /models uses an Anthropic list envelope. The other endpoints use { code, msg, data }.
  const parsed = schema.safeParse(result?.data);
  if (!parsed.success) throw new Error("EvoseAI 返回格式异常，请检查服务地址和版本");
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
}) satisfies z.ZodType<EvoseQuota>;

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
