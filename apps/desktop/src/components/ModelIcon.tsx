import { Cloud, KeyRound, Sparkles } from "lucide-react";
import fluxlaneIcon from "../assets/provider-icons/fluxlane.png";
import { OFFICIAL_MODEL_ICONS } from "./official-model-icons";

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
  [/hunyuan|混元/i, "hunyuan"],
  [/ernie|wenxin|文心/i, "wenxin"],
  [/step[-._]?\d|stepfun|阶跃/i, "stepfun"],
  [/(?:^|[\s/_-])yi[-._\d]|01\.ai/i, "yi"],
  [/spark|星火/i, "spark"],
  [/baichuan|百川/i, "baichuan"],
  [/command[-._]?[ar]|cohere/i, "cohere"],
  [/sonar|perplexity/i, "perplexity"],
  [/nova[-._]|bedrock/i, "bedrock"],
  [/antigravity/i, "antigravity"],
  [/openclaw/i, "openclaw"],
  [/opencode/i, "opencode"],
  [/windsurf/i, "windsurf"],
  [/cursor/i, "cursor"],
  [/trae/i, "trae"],
  [/ollama/i, "ollama"]
];

/** 第二层：自定义别名模型按接口地址域名匹配平台官方图标 */
const HOST_PROVIDERS: ReadonlyArray<[RegExp, string]> = [
  [/(^|\.)openai\.com$/i, "codex"],
  [/(^|\.)anthropic\.com$/i, "claude-code"],
  [/(^|\.)googleapis\.com$/i, "gemini-cli"],
  [/(^|\.)deepseek\.com$/i, "deepseek"],
  [/(^|\.)bigmodel\.cn$|(^|\.)chatglm\.cn$|(^|\.)z\.ai$/i, "glm"],
  [/(^|\.)moonshot\.(cn|ai)$|(^|\.)kimi\.com$/i, "kimi-cli"],
  [/(^|\.)dashscope\.aliyuncs\.com$|(^|\.)qwen\.ai$/i, "qwen"],
  [/(^|\.)volces\.com$|(^|\.)doubao\.com$/i, "doubao"],
  [/(^|\.)siliconflow\.(cn|com)$/i, "siliconflow"],
  [/(^|\.)openrouter\.ai$/i, "openrouter"],
  [/(^|\.)groq\.com$/i, "groq"],
  [/(^|\.)x\.ai$|(^|\.)grok\.com$/i, "grok"],
  [/(^|\.)mistral\.ai$/i, "mistral"],
  [/(^|\.)minimaxi\.com$|(^|\.)minimax\.(io|cn)$/i, "minimax"],
  [/(^|\.)openai\.azure\.com$|(^|\.)azure\.com$/i, "azure"],
  [/(^|\.)amazonaws\.com$/i, "bedrock"],
  [/(^|\.)cohere\.(com|ai)$/i, "cohere"],
  [/(^|\.)perplexity\.ai$/i, "perplexity"],
  [/(^|\.)stepfun\.com$/i, "stepfun"],
  [/(^|\.)lingyiwanwu\.com$|(^|\.)01\.ai$/i, "yi"],
  [/(^|\.)baichuan-ai\.com$/i, "baichuan"],
  [/(^|\.)huggingface\.co$/i, "huggingface"],
  [/(^|\.)fluxlane\.ai$/i, "fluxlane"]
];

const PROTOCOL_PROVIDERS: Record<string, string> = {
  anthropic: "claude-code",
  google: "gemini-cli",
  azure: "azure",
  bedrock: "bedrock"
};

/** 映射家族 / 渠道 / 本机工具 ID 到官方透明原型图标键 */
const ICON_ALIASES: Record<string, string> = {
  codex: "openai",
  openai: "openai",
  "claude-code": "claude",
  claude: "claude",
  anthropic: "claude",
  "gemini-cli": "gemini",
  gemini: "gemini",
  google: "gemini",
  deepseek: "deepseek",
  glm: "glm",
  zhipu: "glm",
  "kimi-cli": "kimi",
  kimi: "kimi",
  moonshot: "kimi",
  qwen: "qwen",
  "qwen-code": "qwen",
  dashscope: "qwen",
  doubao: "doubao",
  siliconflow: "siliconflow",
  openrouter: "openrouter",
  groq: "groq",
  ollama: "ollama",
  "lm-studio": "lm-studio",
  cursor: "cursor",
  trae: "trae",
  grok: "grok",
  xai: "grok",
  mistral: "mistral",
  minimax: "minimax",
  llama: "meta",
  meta: "meta",
  antigravity: "antigravity",
  openclaw: "openclaw",
  opencode: "opencode",
  windsurf: "windsurf",
  azure: "azure",
  bedrock: "bedrock",
  cohere: "cohere",
  perplexity: "perplexity",
  hunyuan: "hunyuan",
  wenxin: "wenxin",
  baidu: "wenxin",
  stepfun: "stepfun",
  yi: "yi",
  spark: "spark",
  baichuan: "baichuan",
  huggingface: "huggingface"
};

export function hasOfficialProviderIcon(id: string): boolean {
  if (id === "fluxlane") return true;
  const key = ICON_ALIASES[id];
  return Boolean(key && OFFICIAL_MODEL_ICONS[key]);
}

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

/** 只根据型号、接口域名与来源选取官方透明原型图标，不向外部服务发送任何请求，也不加底色。 */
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

/** 官方透明原型图标（零背景色）与通用功能图标兜底 */
export function ProviderBrandIcon({ id, size = 16 }: { id: string; size?: number }) {
  const officialKey = ICON_ALIASES[id];
  const OfficialIcon = officialKey ? OFFICIAL_MODEL_ICONS[officialKey] : undefined;
  if (OfficialIcon) {
    return <OfficialIcon size={size} />;
  }
  if (id === "fluxlane") {
    return (
      <img
        src={fluxlaneIcon}
        alt=""
        width={size}
        height={size}
        decoding="async"
        draggable={false}
        className="oc-provider-icon oc-provider-icon--brighten shrink-0"
        style={{ width: size, height: size }}
      />
    );
  }
  if (id === "byok") {
    return <KeyRound size={size - 1} strokeWidth={1.8} className="text-fg-muted" />;
  }
  if (id === "cloud") {
    return <Cloud size={size} strokeWidth={1.8} className="text-[#3B82F6]" />;
  }
  return <Sparkles size={size - 1} strokeWidth={1.8} className="text-fg-muted" />;
}
