import type { ModelPriceTier, TaskModelChoice, TaskModelOption } from "@myagent/protocol-sdk";

export const MODEL_GROUPS = [
  { source: "official", label: "官方模型" },
  { source: "local", label: "本机导入" },
  { source: "byok", label: "我的模型" },
  { source: "platform", label: "平台账号" }
] as const;

const HOST_LABEL_RULES: ReadonlyArray<{ pattern: RegExp; label: string; iconId: string }> = [
  { pattern: /(^|\.)openai\.com$/i, label: "OpenAI", iconId: "openai" },
  { pattern: /(^|\.)anthropic\.com$/i, label: "Anthropic", iconId: "anthropic" },
  { pattern: /(^|\.)googleapis\.com$/i, label: "Google Gemini", iconId: "google" },
  { pattern: /(^|\.)deepseek\.com$/i, label: "DeepSeek", iconId: "deepseek" },
  { pattern: /(^|\.)bigmodel\.cn$|(^|\.)chatglm\.cn$/i, label: "智谱 GLM", iconId: "zhipu" },
  { pattern: /(^|\.)moonshot\.(cn|ai)$|(^|\.)kimi\.com$/i, label: "Moonshot Kimi", iconId: "moonshot" },
  { pattern: /(^|\.)dashscope\.aliyuncs\.com$|(^|\.)qwen\.ai$/i, label: "通义千问", iconId: "dashscope" },
  { pattern: /(^|\.)volces\.com$|(^|\.)doubao\.com$/i, label: "豆包", iconId: "doubao" },
  { pattern: /(^|\.)siliconflow\.(cn|com)$/i, label: "硅基流动", iconId: "siliconflow" },
  { pattern: /(^|\.)openrouter\.ai$/i, label: "OpenRouter", iconId: "openrouter" },
  { pattern: /(^|\.)groq\.com$/i, label: "Groq", iconId: "groq" },
  { pattern: /(^|\.)x\.ai$|(^|\.)grok\.com$/i, label: "xAI", iconId: "grok" },
  { pattern: /(^|\.)mistral\.ai$/i, label: "Mistral", iconId: "mistral" },
  { pattern: /(^|\.)minimaxi\.com$|(^|\.)minimax\.(io|cn)$/i, label: "MiniMax", iconId: "minimax" },
  { pattern: /(^|\.)fluxlane\.ai$/i, label: "FluxLane", iconId: "fluxlane" }
];

/** 目录价格档展示（内置模型池目录层） */
export const PRICE_TIER_LABEL: Record<ModelPriceTier, string> = {
  free: "免费",
  low: "低价",
  standard: "标准",
  premium: "旗舰"
};

/** 待激活条目：目录里有、但还没配任何通道的模型（引擎用 pending: 前缀标识，不可选） */
export function isPendingModel(model: TaskModelOption): boolean {
  return model.id.startsWith("pending:");
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * 去掉重复的「平台名称 · 」前缀，让平台分组下直接展示纯模型名。
 * 同时兼容历史遗留的 "平台名称 · xxx" 展示名。
 */
export function stripPlatformPrefix(name: string, platformLabel?: string): string {
  const trimmed = name.trim();
  if (!trimmed) return name;
  if (platformLabel?.trim()) {
    const re = new RegExp(`^${escapeRegExp(platformLabel.trim())}\\s*[·•]\\s*`, "i");
    const stripped = trimmed.replace(re, "").trim();
    if (stripped && stripped !== trimmed) return stripped;
  }
  return trimmed;
}

/** 从历史 "平台名称 · 模型名" 格式中提取隐式平台名称（仅在引擎未返回 platformLabel 时兜底）。 */
export function splitLegacyPlatformDisplay(name: string): { platform?: string; model: string } {
  const trimmed = name.trim();
  const idx = trimmed.indexOf(" · ");
  if (idx > 0 && idx + 3 < trimmed.length) {
    const left = trimmed.slice(0, idx).trim();
    const right = trimmed.slice(idx + 3).trim();
    if (left && right) return { platform: left, model: right };
  }
  return { model: trimmed };
}

export function inferClientPlatform(baseUrl?: string, providerType?: string): { key: string; label: string; iconId?: string } | undefined {
  if (baseUrl) {
    try {
      const parsed = new URL(baseUrl);
      const host = parsed.hostname.toLowerCase();
      if ((host === "127.0.0.1" || host === "localhost") && parsed.port === "11434") {
        return { key: "host:ollama", label: "Ollama", iconId: "ollama" };
      }
      if ((host === "127.0.0.1" || host === "localhost") && parsed.port === "1234") {
        return { key: "host:lm-studio", label: "LM Studio", iconId: "lm-studio" };
      }
      const matched = HOST_LABEL_RULES.find((r) => r.pattern.test(host));
      if (matched) return { key: `host:${matched.iconId}`, label: matched.label, iconId: matched.iconId };
      return undefined;
    } catch {
      /* ignore malformed URL */
    }
  }
  if (providerType === "anthropic") return { key: "proto:anthropic", label: "Anthropic", iconId: "anthropic" };
  if (providerType === "google") return { key: "proto:google", label: "Google Gemini", iconId: "google" };
  return undefined;
}

export function taskModelPlatform(model: TaskModelOption): { key: string; label: string; iconId?: string; order: number } {
  if (model.providerId) {
    return { key: `plugin:${model.providerId}`, label: model.providerId, iconId: "byok", order: 4 };
  }
  if (model.source === "platform") {
    const legacy = !model.platformLabel ? splitLegacyPlatformDisplay(model.displayName).platform : undefined;
    const label = model.platformLabel?.trim() || legacy || "平台账号";
    const key = model.platformAccountId ? `platform:${model.platformAccountId}` : `platform:${label}`;
    return { key, label, iconId: model.platformIconId ?? "cloud", order: 1 };
  }
  if (model.source === "byok") {
    if (model.platformLabel?.trim()) {
      const label = model.platformLabel.trim();
      const key = model.platformAccountId ? `platform:${model.platformAccountId}` : `platform:${label}`;
      return { key, label, iconId: model.platformIconId ?? "byok", order: 2 };
    }
    const inferred = model.personal ? inferClientPlatform(model.personal.baseUrl, model.personal.providerType) : undefined;
    if (inferred) {
      return { key: `platform:${inferred.key}`, label: inferred.label, iconId: inferred.iconId, order: 2 };
    }
    return { key: "source:byok", label: "我的模型", iconId: "byok", order: 2 };
  }
  if (model.source === "local") {
    if (model.platformLabel?.trim()) {
      const label = model.platformLabel.trim();
      const key = model.platformAccountId ? `local:${model.platformAccountId}` : `local:${label}`;
      return { key, label, iconId: model.platformIconId ?? "lm-studio", order: 3 };
    }
    return { key: "source:local", label: "本机导入", iconId: "lm-studio", order: 3 };
  }
  return { key: "source:official", label: "官方模型", iconId: "cloud", order: 0 };
}

export interface TaskModelGroup {
  key: string;
  label: string;
  iconId?: string;
  entries: TaskModelOption[];
}

export function groupTaskModels(taskModels: readonly TaskModelOption[]): TaskModelGroup[] {
  const buckets = new Map<string, TaskModelGroup & { order: number }>();
  for (const model of taskModels) {
    const platform = taskModelPlatform(model);
    let bucket = buckets.get(platform.key);
    if (!bucket) {
      bucket = { key: platform.key, label: platform.label, iconId: platform.iconId, order: platform.order, entries: [] };
      buckets.set(platform.key, bucket);
    }
    bucket.entries.push(model);
  }
  return Array.from(buckets.values())
    .sort((a, b) => a.order - b.order)
    .map(({ key, label, iconId, entries }) => ({ key, label, iconId, entries }));
}

export function modelUnavailableReason(model: TaskModelOption, hasImages: boolean): string | undefined {
  if (!model.available) return model.unavailableReason ?? "模型暂不可用";
  if (hasImages && !model.capabilities.includes("vision")) return "这个模型不支持图片输入";
}

export function taskModelName(model: TaskModelOption) {
  if (model.source === "platform") {
    if (model.platformLabel?.trim()) {
      return stripPlatformPrefix(model.displayName, model.platformLabel);
    }
    return splitLegacyPlatformDisplay(model.displayName).model;
  }
  if (isPendingModel(model) || model.personal) {
    return stripPlatformPrefix(model.displayName, model.platformLabel);
  }
  const raw = model.upstreamModelIds?.length ? model.upstreamModelIds.join(" / ") : model.actualModelName;
  return stripPlatformPrefix(raw, model.platformLabel);
}

export function taskModelSummary(model: TaskModelOption) {
  const features: string[] = [];
  const cleanName = taskModelName(model);
  if ((model.personal || model.source === "platform") && model.actualModelName !== cleanName) features.push(model.actualModelName);
  const cleanDisplay = model.source === "platform" && !model.platformLabel
    ? splitLegacyPlatformDisplay(model.displayName).model
    : stripPlatformPrefix(model.displayName, model.platformLabel);
  if (cleanDisplay !== cleanName) features.push(cleanDisplay);
  features.push(model.capabilities.includes("vision") ? "支持图片" : "文本");
  if (model.pricing) {
    const { input_per_1k: input, output_per_1k: output } = model.pricing;
    features.push(input === 0 && output === 0 ? "免费" : `入 ${input} / 出 ${output} 点/千 token`);
  } else if (model.priceTier) {
    features.push(PRICE_TIER_LABEL[model.priceTier]);
  }
  return features.join("，");
}

/** A blank picker on a follow-up can mean "unchanged", not "switch to Auto".
 * Only send a fresh choice for a new task, a user edit, or an explicit summon.
 * Otherwise let the daemon restore the previous round's effective Bot binding. */
export function taskRouteRequest(options: {
  modelId: string; hasModelDirectory: boolean; followUp: boolean; changed: boolean; summoned: boolean;
}): { modelChoice?: TaskModelChoice; preferredModelId?: string } {
  const { modelId, hasModelDirectory, followUp, changed, summoned } = options;
  if (followUp && !changed && !summoned) return {};
  if (!hasModelDirectory) return modelId ? { preferredModelId: modelId } : {};
  return { modelChoice: modelId ? { mode: "manual", modelId } : { mode: "auto" } };
}
