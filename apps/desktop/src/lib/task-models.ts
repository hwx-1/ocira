import type { TaskModelOption } from "@myagent/protocol-sdk";

export const MODEL_GROUPS = [
  { source: "official", label: "官方模型" },
  { source: "byok", label: "我的模型" }
] as const;

export function modelUnavailableReason(model: TaskModelOption, hasImages: boolean): string | undefined {
  if (!model.available) return model.unavailableReason ?? "模型暂不可用";
  if (hasImages && !model.capabilities.includes("vision")) return "这个模型不支持图片输入";
}

export function taskModelSummary(model: TaskModelOption) {
  const features = [model.capabilities.includes("vision") ? "支持图片" : "文本"];
  if (model.pricing) {
    const { input_per_1k: input, output_per_1k: output } = model.pricing;
    features.push(input === 0 && output === 0 ? "免费" : `入 ${input} / 出 ${output} 点/千 token`);
  } else {
    features.push(model.actualModelName);
  }
  return features.join("，");
}
