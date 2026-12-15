/** 用户自建（自带 Key）模型的供应商预设：模型池「添加模型」与编辑弹窗共用 */
export const PERSONAL_PROVIDERS = {
  "openai-compatible": { label: "OpenAI 兼容", url: "https://api.openai.com/v1", protocol: "openai-compatible" },
  fluxlane: { label: "FluxLane", url: "https://run.fluxlane.ai/v1", protocol: "openai-compatible" },
  anthropic: { label: "Anthropic", url: "https://api.anthropic.com/v1", protocol: "anthropic" },
  google: { label: "Google Gemini", url: "https://generativelanguage.googleapis.com/v1beta", protocol: "google" }
} as const;

export type PersonalProviderPresetId = keyof typeof PERSONAL_PROVIDERS;
export type PersonalProviderProtocol = "openai-compatible" | "anthropic" | "google";

/** 回填「供应商或协议」下拉：FluxLane 与 OpenAI 兼容同协议，需按地址区分 */
export function personalPresetOf(protocol: string | undefined, baseUrl: string | undefined): PersonalProviderPresetId {
  const normalized = (baseUrl ?? "").replace(/\/+$/, "");
  if (protocol === "anthropic") return "anthropic";
  if (protocol === "google") return "google";
  if (normalized === PERSONAL_PROVIDERS.fluxlane.url) return "fluxlane";
  return "openai-compatible";
}

/** 自己添加的模型：模型池里的个人模型 id 以 personal- 开头 */
export function isPersonalModelId(logicalModelId: string | null | undefined): boolean {
  return Boolean(logicalModelId && logicalModelId.startsWith("personal-"));
}
