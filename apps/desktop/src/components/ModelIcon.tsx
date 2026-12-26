import { Cloud, KeyRound, Sparkles, Terminal } from "lucide-react";
import claudeIcon from "../assets/provider-icons/claude.png";
import cursorIcon from "../assets/provider-icons/cursor.svg";
import deepseekIcon from "../assets/provider-icons/deepseek.svg";
import doubaoIcon from "../assets/provider-icons/doubao.png";
import fluxlaneIcon from "../assets/provider-icons/fluxlane.png";
import geminiIcon from "../assets/provider-icons/gemini.svg";
import glmIcon from "../assets/provider-icons/glm.png";
import grokIcon from "../assets/provider-icons/grok.png";
import groqIcon from "../assets/provider-icons/groq.svg";
import kimiIcon from "../assets/provider-icons/kimi.png";
import lmStudioIcon from "../assets/provider-icons/lm-studio.png";
import metaIcon from "../assets/provider-icons/meta.svg";
import minimaxIcon from "../assets/provider-icons/minimax.png";
import mistralIcon from "../assets/provider-icons/mistral.png";
import ollamaIcon from "../assets/provider-icons/ollama.png";
import openaiIcon from "../assets/provider-icons/openai.svg";
import openrouterIcon from "../assets/provider-icons/openrouter.png";
import qwenIcon from "../assets/provider-icons/qwen.png";
import siliconflowIcon from "../assets/provider-icons/siliconflow.png";
import traeIcon from "../assets/provider-icons/trae.png";

/** 第一层：按模型 ID / 展示名匹配模型家族 */
const MODEL_FAMILIES: ReadonlyArray<[RegExp, string]> = [
  [/claude|anthropic|sonnet|haiku|opus/i, "claude-code"],
  [/gemini|gemma/i, "gemini-cli"],
  [/deepseek/i, "deepseek"],
  [/glm|zhipu|chatglm/i, "glm"],
  [/kimi|moonshot/i, "kimi-cli"],
  [/qwen|通义|qwq/i, "qwen"],
  [/doubao|豆包|seed[-.]/i, "doubao"],
  [/gpt|openai|codex|(?:^|\W)o[134](?:$|\W)/i, "codex"],
  [/grok|xai/i, "grok"],
  [/mistral|mixtral|codestral|pixtral/i, "mistral"],
  [/minimax|abab/i, "minimax"],
  [/llama|meta-llama/i, "llama"],
  [/ollama/i, "ollama"]
];

/** 第二层：自定义别名模型按接口地址域名匹配平台官方图标 */
const HOST_PROVIDERS: ReadonlyArray<[RegExp, string]> = [
  [/(^|\.)openai\.com$/i, "codex"],
  [/(^|\.)anthropic\.com$/i, "claude-code"],
  [/(^|\.)googleapis\.com$/i, "gemini-cli"],
  [/(^|\.)deepseek\.com$/i, "deepseek"],
  [/(^|\.)bigmodel\.cn$|(^|\.)chatglm\.cn$/i, "glm"],
  [/(^|\.)moonshot\.(cn|ai)$|(^|\.)kimi\.com$/i, "kimi-cli"],
  [/(^|\.)dashscope\.aliyuncs\.com$|(^|\.)qwen\.ai$/i, "qwen"],
  [/(^|\.)volces\.com$|(^|\.)doubao\.com$/i, "doubao"],
  [/(^|\.)siliconflow\.(cn|com)$/i, "siliconflow"],
  [/(^|\.)openrouter\.ai$/i, "openrouter"],
  [/(^|\.)groq\.com$/i, "groq"],
  [/(^|\.)x\.ai$|(^|\.)grok\.com$/i, "grok"],
  [/(^|\.)mistral\.ai$/i, "mistral"],
  [/(^|\.)minimaxi\.com$|(^|\.)minimax\.(io|cn)$/i, "minimax"],
  [/(^|\.)fluxlane\.ai$/i, "fluxlane"]
];

const PROTOCOL_PROVIDERS: Record<string, string> = {
  anthropic: "claude-code",
  google: "gemini-cli"
};

interface BundledIconSpec {
  src: string;
  rounded?: boolean;
  darkMode?: "invert" | "brighten" | "dark-badge";
}

const BUNDLED_ICONS: Record<string, BundledIconSpec> = {
  codex: { src: openaiIcon, rounded: true },
  openai: { src: openaiIcon, rounded: true },
  "claude-code": { src: claudeIcon, rounded: true },
  anthropic: { src: claudeIcon, rounded: true },
  "gemini-cli": { src: geminiIcon },
  google: { src: geminiIcon },
  deepseek: { src: deepseekIcon },
  glm: { src: glmIcon, rounded: true, darkMode: "dark-badge" },
  zhipu: { src: glmIcon, rounded: true, darkMode: "dark-badge" },
  "kimi-cli": { src: kimiIcon, rounded: true, darkMode: "dark-badge" },
  moonshot: { src: kimiIcon, rounded: true, darkMode: "dark-badge" },
  qwen: { src: qwenIcon },
  dashscope: { src: qwenIcon },
  doubao: { src: doubaoIcon, rounded: true },
  siliconflow: { src: siliconflowIcon },
  openrouter: { src: openrouterIcon, rounded: true, darkMode: "dark-badge" },
  groq: { src: groqIcon, rounded: true },
  ollama: { src: ollamaIcon, darkMode: "invert" },
  "lm-studio": { src: lmStudioIcon, rounded: true },
  cursor: { src: cursorIcon, rounded: true },
  trae: { src: traeIcon, rounded: true, darkMode: "dark-badge" },
  grok: { src: grokIcon, rounded: true, darkMode: "dark-badge" },
  xai: { src: grokIcon, rounded: true, darkMode: "dark-badge" },
  mistral: { src: mistralIcon },
  minimax: { src: minimaxIcon, rounded: true },
  llama: { src: metaIcon },
  meta: { src: metaIcon },
  fluxlane: { src: fluxlaneIcon, darkMode: "brighten" }
};

function matchBaseUrlHost(baseUrl?: string): string | undefined {
  if (!baseUrl) return undefined;
  try {
    const parsed = new URL(baseUrl);
    const host = parsed.hostname.toLowerCase();
    if ((host === "127.0.0.1" || host === "localhost") && parsed.port === "11434") return "ollama";
    if ((host === "127.0.0.1" || host === "localhost") && parsed.port === "1234") return "lm-studio";
    return HOST_PROVIDERS.find(([pattern]) => pattern.test(host))?.[1];
  } catch {
    return undefined;
  }
}

/**
 * 3 级纯本地图标匹配（零运行时外网请求，不泄露自定义模型名或私有地址）：
 * 1. 按模型 ID / 展示名匹配模型家族；
 * 2. 按接口地址域名（baseUrl）或原生协议（providerType）匹配平台官方图标；
 * 3. 回退到调用方指定的来源默认图标（byok / cloud / lm-studio 等）。
 */
export function resolveModelIconFamily(options: {
  name: string;
  baseUrl?: string;
  providerType?: string;
  fallback?: string;
}): string {
  const byModel = MODEL_FAMILIES.find(([pattern]) => pattern.test(options.name))?.[1];
  if (byModel) return byModel;
  const byHost = matchBaseUrlHost(options.baseUrl);
  if (byHost) return byHost;
  if (options.providerType && PROTOCOL_PROVIDERS[options.providerType]) {
    return PROTOCOL_PROVIDERS[options.providerType];
  }
  return options.fallback ?? "lm-studio";
}

/** 只根据型号、接口域名与来源选取随应用打包的官方图标，不向外部服务发送任何请求。 */
export function ModelIcon({
  name,
  baseUrl,
  providerType,
  fallback = "lm-studio",
  size = 15
}: {
  name: string;
  baseUrl?: string;
  providerType?: string;
  fallback?: string;
  size?: number;
}) {
  const family = resolveModelIconFamily({ name, baseUrl, providerType, fallback });
  return (
    <span className="inline-flex shrink-0 items-center justify-center" aria-hidden="true" data-model-icon={family}>
      <ProviderBrandIcon id={family} size={size} />
    </span>
  );
}

/** 官方标签页图标（随应用本地打包）与系统内置图标兜底 */
export function ProviderBrandIcon({ id, size = 16 }: { id: string; size?: number }) {
  const bundled = BUNDLED_ICONS[id];
  if (bundled) {
    const cls = [
      "oc-provider-icon shrink-0",
      bundled.rounded ? "rounded-[4px]" : "",
      bundled.darkMode === "invert"
        ? "oc-provider-icon--invert"
        : bundled.darkMode === "brighten"
          ? "oc-provider-icon--brighten"
          : bundled.darkMode === "dark-badge"
            ? "oc-provider-icon--dark-badge"
            : ""
    ]
      .filter(Boolean)
      .join(" ");
    return (
      <img
        src={bundled.src}
        alt=""
        width={size}
        height={size}
        decoding="async"
        draggable={false}
        className={cls}
        style={{ width: size, height: size }}
      />
    );
  }
  if (id === "antigravity") {
    return (
      <svg width={size} height={size} viewBox="0 0 24 24" fill="none" aria-hidden="true">
        <defs>
          <linearGradient id="agy-grad" x1="4" y1="20" x2="20" y2="4" gradientUnits="userSpaceOnUse">
            <stop offset="0%" stopColor="#4285F4" />
            <stop offset="55%" stopColor="#3B82F6" />
            <stop offset="100%" stopColor="#34A853" />
          </linearGradient>
        </defs>
        <path
          d="M12 3L4.2 20.2h3.15l1.75-4h5.8l1.75 4h3.15L12 3Zm-1.65 10.4L12 9.2l1.65 4.2h-3.3Z"
          fill="url(#agy-grad)"
        />
      </svg>
    );
  }
  if (id === "openclaw" || id === "opencode") {
    return <Terminal size={size} strokeWidth={1.8} className="text-fg" />;
  }
  if (id === "byok") {
    return <KeyRound size={size - 1} strokeWidth={1.8} className="text-fg-muted" />;
  }
  if (id === "cloud") {
    return <Cloud size={size} strokeWidth={1.8} className="text-[#3B82F6]" />;
  }
  return <Sparkles size={size - 1} strokeWidth={1.8} className="text-fg-muted" />;
}
