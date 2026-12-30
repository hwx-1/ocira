import type { ComponentType } from "react";
import {
  Antigravity,
  Claude,
  Cursor,
  DeepSeek,
  Doubao,
  Gemini,
  Grok,
  Kimi,
  LmStudio,
  Meta,
  Minimax,
  Mistral,
  Ollama,
  OpenAI,
  OpenClaw,
  OpenCode,
  Qwen,
  Trae,
  Windsurf,
  ZAI
} from "@lobehub/icons";

/**
 * 模型厂商分类（Web 模型选择器分组与徽标共用唯一真源）。
 * 按逻辑模型 ID 关键词归类；全部使用 @lobehub/icons 官方透明原型变体（无底色）。
 */

export type VendorKey =
  | "anthropic"
  | "openai"
  | "google"
  | "deepseek"
  | "moonshot"
  | "qwen"
  | "zhipu"
  | "doubao"
  | "xai"
  | "mistral"
  | "minimax"
  | "meta"
  | "ollama"
  | "local-cli"
  | "custom";

export interface VendorMeta {
  key: VendorKey;
  label: string;
  Icon: ComponentType<{ size?: number }> | null;
}

/** 分组展示顺序 */
export const VENDOR_GROUPS: VendorMeta[] = [
  { key: "anthropic", label: "Anthropic · Claude", Icon: Claude.Color },
  { key: "openai", label: "OpenAI", Icon: OpenAI },
  { key: "google", label: "Google · Gemini", Icon: Gemini.Color },
  { key: "deepseek", label: "DeepSeek · 深度求索", Icon: DeepSeek.Color },
  { key: "moonshot", label: "月之暗面 · Kimi", Icon: Kimi.Color },
  { key: "qwen", label: "阿里 · 通义千问", Icon: Qwen.Color },
  { key: "zhipu", label: "智谱 · GLM", Icon: ZAI },
  { key: "doubao", label: "字节 · 豆包", Icon: Doubao.Color },
  { key: "xai", label: "xAI · Grok", Icon: Grok },
  { key: "mistral", label: "Mistral", Icon: Mistral.Color },
  { key: "minimax", label: "MiniMax", Icon: Minimax.Color },
  { key: "meta", label: "Meta · Llama", Icon: Meta.Color },
  { key: "ollama", label: "Ollama · 本地离线", Icon: Ollama },
  { key: "local-cli", label: "本机 CLI Agent", Icon: null },
  { key: "custom", label: "自定义模型", Icon: null }
];

const MODEL_ICON_RULES: ReadonlyArray<[RegExp, ComponentType<{ size?: number }>]> = [
  [/claude|anthropic|sonnet|haiku|opus/i, Claude.Color],
  [/gemini|gemma/i, Gemini.Color],
  [/deepseek/i, DeepSeek.Color],
  [/kimi|moonshot/i, Kimi.Color],
  [/qwen|dashscope|通义|qwq/i, Qwen.Color],
  [/glm|zhipu|chatglm/i, ZAI],
  [/doubao|豆包|seed[-.]/i, Doubao.Color],
  [/gpt|openai|codex|(?:^|\W)o[134](?:$|\W)/i, OpenAI],
  [/grok|xai/i, Grok],
  [/mistral|mixtral|codestral|pixtral/i, Mistral.Color],
  [/minimax|abab/i, Minimax.Color],
  [/llama|meta-llama/i, Meta.Color],
  [/antigravity/i, Antigravity.Color],
  [/openclaw/i, OpenClaw.Color],
  [/opencode/i, OpenCode],
  [/cursor/i, Cursor],
  [/trae/i, Trae.Color],
  [/windsurf/i, Windsurf],
  [/lm[-_]?studio/i, LmStudio],
  [/ollama/i, Ollama]
];

export function vendorKeyOf(logicalModelId: string): VendorKey {
  const id = logicalModelId.toLowerCase();
  // 本机 CLI 优先归类（local-claude-code / local-codex 等不应按厂商关键词误归）；local-ollama 仍归 Ollama
  if (id.startsWith("local-") && !id.includes("ollama")) return "local-cli";
  if (/claude|anthropic|sonnet|haiku|opus/.test(id)) return "anthropic";
  if (/gpt|openai|codex|(?:^|\W)o[134](?:$|\W)/.test(id)) return "openai";
  if (/gemini|gemma/.test(id)) return "google";
  if (/deepseek/.test(id)) return "deepseek";
  if (/kimi|moonshot/.test(id)) return "moonshot";
  if (/qwen|dashscope|通义|qwq/.test(id)) return "qwen";
  if (/glm|zhipu|chatglm/.test(id)) return "zhipu";
  if (/doubao|豆包|seed[-.]/.test(id)) return "doubao";
  if (/grok|xai/.test(id)) return "xai";
  if (/mistral|mixtral|codestral|pixtral/.test(id)) return "mistral";
  if (/minimax|abab/.test(id)) return "minimax";
  if (/llama|meta-llama/.test(id)) return "meta";
  if (/ollama/.test(id)) return "ollama";
  if (id.startsWith("local-")) return "local-cli";
  return "custom";
}

export function vendorMetaOf(logicalModelId: string): VendorMeta {
  const key = vendorKeyOf(logicalModelId);
  return VENDOR_GROUPS.find((v) => v.key === key) ?? VENDOR_GROUPS[VENDOR_GROUPS.length - 1];
}

/** 按模型 ID / 展示名解析单个模型的官方透明图标（支持本机 CLI 项与多厂商模型） */
export function modelIconOf(logicalModelId: string, displayName?: string): ComponentType<{ size?: number }> | null {
  const metaIcon = vendorMetaOf(logicalModelId).Icon;
  if (metaIcon) return metaIcon;
  const target = `${logicalModelId} ${displayName ?? ""}`;
  return MODEL_ICON_RULES.find(([pattern]) => pattern.test(target))?.[1] ?? null;
}
