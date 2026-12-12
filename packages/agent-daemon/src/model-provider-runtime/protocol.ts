import { z } from "zod";

/** Provider 协议独立演进；不向 protocol-sdk 或桌面既有联合类型添加假设。 */
export const MODEL_PROVIDER_PROTOCOL_VERSION = 1;
export const PROVIDER_MODEL_PREFIX = "provider:";
export const PROVIDER_ENDPOINT_PREFIX = "ep-provider-";

export const ProviderErrorCodeSchema = z.enum([
  "UNAUTHORIZED",
  "INVALID_PARAMS",
  "UNKNOWN_METHOD",
  "TIMEOUT",
  "CANCELLED",
  "UNAVAILABLE",
  "RATE_LIMITED",
  "UPSTREAM_ERROR",
  "PROTOCOL_MISMATCH",
  "INTERNAL_ERROR"
]);
export type ProviderErrorCode = z.infer<typeof ProviderErrorCodeSchema>;

export const ProviderModelSchema = z.object({
  /** Provider 内的上游型号，不是 Daemon 的全局路由 ID。 */
  id: z.string().min(1).max(256),
  displayName: z.string().min(1).max(200).optional(),
  contextWindow: z.number().int().min(1024).max(10_000_000).optional(),
  capabilities: z.array(z.enum([
    "reasoning", "coding", "fast", "vision", "tool_use", "structured_output"
  ])).default(["tool_use"]),
  pricing: z.object({
    inputPer1k: z.number().finite().nonnegative().optional(),
    outputPer1k: z.number().finite().nonnegative().optional()
  }).optional()
});
export type ProviderModel = z.infer<typeof ProviderModelSchema>;

export const ProviderToolSchema = z.object({
  name: z.string().min(1).max(128),
  description: z.string().max(4000).optional(),
  /** JSON Schema；只允许可序列化数据，不把 Daemon 工具对象传入子进程。 */
  parameters: z.record(z.string(), z.unknown()).default({ type: "object", properties: {} })
});
export type ProviderTool = z.infer<typeof ProviderToolSchema>;

export const ProviderMessageSchema = z.object({
  role: z.enum(["system", "user", "assistant", "tool"]),
  content: z.string(),
  toolCallId: z.string().optional(),
  toolCalls: z.array(z.object({
    id: z.string().min(1),
    name: z.string().min(1),
    arguments: z.string()
  })).optional()
});
export type ProviderMessage = z.infer<typeof ProviderMessageSchema>;

export const ProviderGenerateParamsSchema = z.object({
  requestId: z.string().min(1).max(128),
  model: z.string().min(1).max(256),
  system: z.string().max(200_000).optional(),
  messages: z.array(ProviderMessageSchema).min(1).max(2000),
  tools: z.array(ProviderToolSchema).max(500).optional(),
  temperature: z.number().finite().min(0).max(2).optional(),
  maxOutputTokens: z.number().int().positive().max(1_000_000).optional(),
  signal: z.undefined().optional()
});
export type ProviderGenerateParams = z.infer<typeof ProviderGenerateParamsSchema>;

export const ProviderUsageSchema = z.object({
  inputTokens: z.number().finite().nonnegative().default(0),
  outputTokens: z.number().finite().nonnegative().default(0),
  cachedInputTokens: z.number().finite().nonnegative().optional()
});
export type ProviderUsage = z.infer<typeof ProviderUsageSchema>;

export const ProviderStreamEventSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("text-delta"), text: z.string().max(64_000) }),
  z.object({
    type: z.literal("tool-call"),
    id: z.string().min(1).max(256),
    name: z.string().min(1).max(128),
    /** 完整 JSON 字符串；参数分片在 Provider 内聚合，避免宿主执行半成品。 */
    arguments: z.string().max(2_000_000)
  }),
  z.object({ type: z.literal("usage"), usage: ProviderUsageSchema }),
  z.object({
    type: z.literal("finish"),
    finishReason: z.enum(["stop", "length", "tool-calls", "content-filter", "unknown"]).default("stop"),
    usage: ProviderUsageSchema.optional()
  })
]);
export type ProviderStreamEvent = z.infer<typeof ProviderStreamEventSchema>;

export const ProviderProbeResultSchema = z.object({
  ok: z.boolean(),
  latencyMs: z.number().nonnegative(),
  message: z.string().max(2000).optional(),
  models: z.array(ProviderModelSchema).max(10_000).optional()
});
export type ProviderProbeResult = z.infer<typeof ProviderProbeResultSchema>;

export interface ProviderUsageRecord extends ProviderUsage {
  providerId: string;
  modelId: string;
  requestId: string;
  traceId?: string;
  expertId?: string;
  latencyMs: number;
  success: boolean;
  errorCode?: ProviderErrorCode;
  /** 固定为第三方 provider；Daemon 不接受子进程提交的 cloud/official 来源。 */
  source: "provider";
}

export interface ProviderEndpointConfig {
  /** 仅允许 HTTPS（本地测试可显式允许 HTTP loopback），主机必须命中 allowedHosts。 */
  baseUrl?: string;
  /** Provider 自己的端点凭据，由 Daemon 在 configure 时单独发给该进程。 */
  apiKey?: string;
  headers?: Record<string, string>;
  /** 该 Provider 明确获准的主机名；空数组时使用注册层允许列表。 */
  allowedHosts?: string[];
  /** 静态目录；未提供时适配器可请求 baseUrl/models。 */
  models?: ProviderModel[];
  allowInsecureLocalhost?: boolean;
}

export interface ProviderModelSnapshot {
  /** 全局唯一且永不以 cloud- 开头的逻辑模型 ID。 */
  logicalModelId: string;
  /** 模型池 endpoint ID。 */
  endpointId: string;
  providerId: string;
  upstreamModelId: string;
  displayName: string;
  capabilities: ProviderModel["capabilities"];
  contextWindow?: number;
  healthy: boolean;
  enabled: boolean;
}

export function providerLogicalModelId(providerId: string, upstreamModelId: string): string {
  const encode = (value: string) => Buffer.from(value, "utf8").toString("base64url");
  return `${PROVIDER_MODEL_PREFIX}${encode(providerId)}.${encode(upstreamModelId)}`;
}

export function providerEndpointId(providerId: string): string {
  return `${PROVIDER_ENDPOINT_PREFIX}${providerId}`.slice(0, 256);
}

export function isProviderModelId(value: string): boolean {
  return value.startsWith(PROVIDER_MODEL_PREFIX) || value.startsWith(PROVIDER_ENDPOINT_PREFIX);
}

export function redactProviderText(input: string, secrets: string[] = []): string {
  let output = input.slice(0, 2000);
  for (const secret of secrets) {
    if (secret.length >= 4) output = output.split(secret).join("[REDACTED]");
  }
  return output
    .replace(/\b(Bearer\s+)[A-Za-z0-9._~+/=-]+/gi, "$1[REDACTED]")
    .replace(/\b(sk-[A-Za-z0-9_-]{6,})/g, "[REDACTED]")
    .replace(/\b[A-Fa-f0-9]{64}\b/g, "[REDACTED]")
    .replace(/((?:authorization|api[_-]?key|access[_-]?token|refresh[_-]?token|id[_-]?token|secret|password|private[_-]?key|cloud[-_]?session)\s*[:=]\s*)[^\s,;"']+/gi, "$1[REDACTED]");
}

export function normalizeProviderError(code: ProviderErrorCode | undefined, message: string, secrets: string[] = []): {
  code: ProviderErrorCode;
  message: string;
} {
  const allowed = new Set<ProviderErrorCode>(ProviderErrorCodeSchema.options);
  return {
    code: code && allowed.has(code) ? code : "INTERNAL_ERROR",
    message: redactProviderText(message || "Provider 未提供错误信息", secrets)
  };
}
