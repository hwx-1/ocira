import type { ModelPriceTier, TaskModelChoice, TaskModelOption } from "@myagent/protocol-sdk";

export const MODEL_GROUPS = [
  { source: "official", label: "官方模型" },
  { source: "local", label: "本机导入" },
  { source: "byok", label: "我的模型" },
  { source: "platform", label: "平台账号" }
] as const;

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

export function modelUnavailableReason(model: TaskModelOption, hasImages: boolean): string | undefined {
  if (!model.available) return model.unavailableReason ?? "模型暂不可用";
  if (hasImages && !model.capabilities.includes("vision")) return "这个模型不支持图片输入";
}

export function taskModelName(model: TaskModelOption) {
  if (isPendingModel(model) || model.personal || model.source === "platform") return model.displayName;
  return model.upstreamModelIds?.length ? model.upstreamModelIds.join(" / ") : model.actualModelName;
}

export function taskModelSummary(model: TaskModelOption) {
  const features: string[] = [];
  if ((model.personal || model.source === "platform") && model.actualModelName !== model.displayName) features.push(model.actualModelName);
  if (model.displayName !== taskModelName(model)) features.push(model.displayName);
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
