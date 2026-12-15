import type { TaskModelOption } from "@myagent/protocol-sdk";

/**
 * 模型品牌：选择器里按「哪家公司的模型」展示对应图标（ChatGPT / Claude / Gemini …）。
 * 只影响展示，不参与路由与计费。
 */
export type ModelBrandId =
  | "openai"
  | "anthropic"
  | "google"
  | "deepseek"
  | "qwen"
  | "moonshot"
  | "zhipu"
  | "bytedance"
  | "xai"
  | "meta"
  | "mistral"
  | "byok";

/** 分组/图标栏的稳定展示顺序：主流厂商在前，未识别品牌兜底在后 */
export const MODEL_BRAND_ORDER: ModelBrandId[] = [
  "openai",
  "anthropic",
  "google",
  "deepseek",
  "qwen",
  "moonshot",
  "zhipu",
  "bytedance",
  "xai",
  "meta",
  "mistral",
  "byok"
];

export const MODEL_BRAND_LABEL: Record<ModelBrandId, { zh: string; en: string }> = {
  openai: { zh: "ChatGPT", en: "ChatGPT" },
  anthropic: { zh: "Claude", en: "Claude" },
  google: { zh: "Gemini", en: "Gemini" },
  deepseek: { zh: "DeepSeek", en: "DeepSeek" },
  qwen: { zh: "通义千问", en: "Qwen" },
  moonshot: { zh: "Kimi", en: "Kimi" },
  zhipu: { zh: "智谱 GLM", en: "GLM" },
  bytedance: { zh: "豆包", en: "Doubao" },
  xai: { zh: "Grok", en: "Grok" },
  meta: { zh: "Llama", en: "Llama" },
  mistral: { zh: "Mistral", en: "Mistral" },
  byok: { zh: "API Key 模型", en: "API Key Models" }
};

/** 按型号名/展示名识别的品牌关键字（越具体的品牌放越前面，避免误判） */
const NAME_PATTERNS: Array<[ModelBrandId, RegExp]> = [
  ["anthropic", /claude|anthropic/],
  ["openai", /\bgpt|chatgpt|openai|\bo[1-9](?:[-_.\s]|$)|codex|dall-e|whisper|text-embedding/],
  ["google", /gemini|gemma|google|\bpalm\b|antigravity/],
  ["deepseek", /deepseek/],
  ["qwen", /qwen|qwq|tongyi|通义/],
  ["moonshot", /kimi|moonshot|月之暗面/],
  ["zhipu", /\bglm|chatglm|zhipu|智谱/],
  ["bytedance", /doubao|豆包|\bseed[-_.]|bytedance|volces/],
  ["xai", /\bgrok|xai\b|x\.ai/],
  ["meta", /llama|\bmeta[-_.]/],
  ["mistral", /mistral|mixtral|codestral|magistral/]
];

/** 按接口地址识别的品牌（聚合网关不在此列，交给型号名判断） */
const HOST_PATTERNS: Array<[ModelBrandId, RegExp]> = [
  ["openai", /(^|\.)openai\.com$/],
  ["anthropic", /(^|\.)anthropic\.com$/],
  ["google", /(^|\.)googleapis\.com$/],
  ["deepseek", /(^|\.)deepseek\.com$/],
  ["qwen", /(^|\.)dashscope(-intl)?\.aliyuncs\.com$/],
  ["moonshot", /(^|\.)moonshot\.cn$/],
  ["zhipu", /(^|\.)bigmodel\.cn$/],
  ["bytedance", /(^|\.)volces\.com$/],
  ["xai", /(^|\.)x\.ai$/],
  ["mistral", /(^|\.)mistral\.ai$/]
];

export interface ModelBrandHint {
  /** 通道协议：anthropic / google 直接对应品牌，azure 归 OpenAI */
  providerType?: string | null;
  /** 通道基础地址，用于按域名识别厂商 */
  baseUrl?: string | null;
  actualModelName?: string | null;
  displayName?: string | null;
  logicalModelId?: string | null;
  /** 通道 / 待激活条目的 id（如 ep-xxx、pending:xxx） */
  id?: string | null;
}

function hostOf(baseUrl?: string | null): string {
  if (!baseUrl) return "";
  try {
    return new URL(baseUrl).hostname.toLowerCase();
  } catch {
    return "";
  }
}

/** 从协议、接口地址与型号名综合推断品牌；识别不出时返回 byok（展示 API Key 图标） */
export function modelBrandOf(hint: ModelBrandHint | null | undefined): ModelBrandId {
  if (!hint) return "byok";
  const names = [hint.actualModelName, hint.logicalModelId, hint.displayName, hint.id]
    .filter((value): value is string => Boolean(value))
    .join(" ")
    .toLowerCase();
  if (names) {
    for (const [brand, pattern] of NAME_PATTERNS) {
      if (pattern.test(names)) return brand;
    }
  }
  const host = hostOf(hint.baseUrl);
  if (host) {
    for (const [brand, pattern] of HOST_PATTERNS) {
      if (pattern.test(host)) return brand;
    }
  }
  const protocol = (hint.providerType ?? "").toLowerCase();
  if (protocol === "anthropic") return "anthropic";
  if (protocol === "google") return "google";
  if (protocol === "azure") return "openai";
  return "byok";
}

/** 任务模型条目（含通道信息）→ 品牌 */
export function taskModelBrand(model: Pick<TaskModelOption, "id" | "displayName" | "actualModelName" | "logicalModelId" | "providerType" | "baseUrl">): ModelBrandId {
  return modelBrandOf({
    id: model.id,
    displayName: model.displayName,
    actualModelName: model.actualModelName,
    logicalModelId: model.logicalModelId,
    providerType: model.providerType,
    baseUrl: model.baseUrl
  });
}
