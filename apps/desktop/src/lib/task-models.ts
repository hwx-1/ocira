import type { ModelPriceTier, TaskModelOption } from "@myagent/protocol-sdk";

export const MODEL_GROUPS = [
  { source: "official", label: "官方模型" },
  { source: "local", label: "本机导入" },
  { source: "byok", label: "我的模型" }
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
  if (isPendingModel(model)) return model.displayName;
  return model.upstreamModelIds?.length ? model.upstreamModelIds.join(" / ") : model.actualModelName;
}

/**
 * 模型条目的副标题：不再输出「支持图片 / 文本 / 免费 / 入 x 出 y 点/千 token」这类描述与价格文案，
 * 只在展示名与型号不同的时候补一个别名（选择器以品牌图标 + 名称为主）。
 */
export function taskModelSummary(model: TaskModelOption): string {
  if (isPendingModel(model)) return "";
  const name = taskModelName(model);
  return model.displayName && model.displayName !== name ? model.displayName : "";
}
