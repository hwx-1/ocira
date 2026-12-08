import type { ComponentType } from "react";
import { Claude, DeepSeek, Kimi, Ollama, OpenAI, Qwen, Zhipu } from "@lobehub/icons";

/**
 * 模型厂商分类（模型池管理页分组 + 选择器徽标共用唯一真源）。
 * 按逻辑模型 ID 关键词归类；真实 logo 用 @lobehub/icons Avatar 变体。
 */

export type VendorKey =
  | "anthropic"
  | "openai"
  | "deepseek"
  | "moonshot"
  | "qwen"
  | "zhipu"
  | "ollama"
  | "local-cli"
  | "custom";

export interface VendorMeta {
  key: VendorKey;
  label: string;
  Icon: ComponentType<{ size: number }> | null;
}

/** 分组展示顺序 */
export const VENDOR_GROUPS: VendorMeta[] = [
  { key: "anthropic", label: "Anthropic · Claude", Icon: Claude.Avatar },
  { key: "openai", label: "OpenAI", Icon: OpenAI.Avatar },
  { key: "deepseek", label: "DeepSeek · 深度求索", Icon: DeepSeek.Avatar },
  { key: "moonshot", label: "月之暗面 · Kimi", Icon: Kimi.Avatar },
  { key: "qwen", label: "阿里 · 通义千问", Icon: Qwen.Avatar },
  { key: "zhipu", label: "智谱 · GLM", Icon: Zhipu.Avatar },
  { key: "ollama", label: "Ollama · 本地离线", Icon: Ollama.Avatar },
  { key: "local-cli", label: "本机 CLI Agent", Icon: null },
  { key: "custom", label: "自定义模型", Icon: null }
];

export function vendorKeyOf(logicalModelId: string): VendorKey {
  const id = logicalModelId.toLowerCase();
  // 本机 CLI 优先归类（local-claude-code / local-codex 等不应按厂商关键词误归）；local-ollama 仍归 Ollama
  if (id.startsWith("local-") && !id.includes("ollama")) return "local-cli";
  if (id.includes("claude") || id.includes("anthropic")) return "anthropic";
  if (id.includes("gpt") || id.includes("openai")) return "openai";
  if (id.includes("deepseek")) return "deepseek";
  if (id.includes("kimi") || id.includes("moonshot")) return "moonshot";
  if (id.includes("qwen") || id.includes("dashscope")) return "qwen";
  if (id.includes("glm") || id.includes("zhipu")) return "zhipu";
  if (id.includes("ollama")) return "ollama";
  if (id.startsWith("local-")) return "local-cli";
  return "custom";
}

export function vendorMetaOf(logicalModelId: string): VendorMeta {
  const key = vendorKeyOf(logicalModelId);
  return VENDOR_GROUPS.find((v) => v.key === key) ?? VENDOR_GROUPS[VENDOR_GROUPS.length - 1];
}