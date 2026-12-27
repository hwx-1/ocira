import { z } from "zod";

// "default" means no wire override. Do not infer effort support from the generic
// reasoning capability: most providers use a different protocol or fixed settings.
export const ExplicitReasoningEffortSchema = z.enum(["minimal", "low", "medium", "high", "xhigh", "max"]);
export type ExplicitReasoningEffort = z.infer<typeof ExplicitReasoningEffortSchema>;
export const ReasoningEffortSchema = z.union([z.literal("default"), ExplicitReasoningEffortSchema]);
export type ReasoningEffort = z.infer<typeof ReasoningEffortSchema>;

export const ModelCapabilitySchema = z.enum([
  "reasoning",
  "coding",
  "fast",
  "vision",
  "tool_use",
  "structured_output"
]);

export type ModelCapability = z.infer<typeof ModelCapabilitySchema>;

export const ProviderTypeSchema = z.enum([
  "anthropic",
  "openai-compatible",
  "google",
  "azure",
  "bedrock",
  /** 本机已安装的 Agent CLI（Claude Code / Codex / Gemini CLI），复用用户自己的订阅与登录态 */
  "local-cli",
  /** 官方云端代理网关（商业模式）：平台 Key 只存服务器，本地仅持用户 token，OpenAI 兼容转发 */
  "official-cloud"
]);

export type ProviderType = z.infer<typeof ProviderTypeSchema>;

/** 支持 headless 调用（可接入模型池执行）的本机 CLI 种类 */
export const LocalCliKindSchema = z.enum(["claude-code", "codex", "gemini-cli", "openclaw", "opencode", "kimi-cli", "antigravity"]);

export type LocalCliKind = z.infer<typeof LocalCliKindSchema>;

/** 价格档位：目录展示用，帮助用户理解成本 */
export const ModelPriceTierSchema = z.enum(["free", "low", "standard", "premium"]);

export type ModelPriceTier = z.infer<typeof ModelPriceTierSchema>;

/** 逻辑模型：用户可见、可选择的路由单元，与物理通道（Endpoint）解耦 */
export const LogicalModelSchema = z.object({
  id: z
    .string()
    .min(1)
    .max(64)
    .regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/, "ID 仅允许字母/数字/点/横线/下划线"),
  displayName: z.string().min(1).max(128),
  capabilities: z.array(ModelCapabilitySchema).min(1),
  contextWindow: z.number().int().min(1024).max(10_000_000).default(128_000),
  fallbackIds: z.array(z.string()).default([]),
  builtIn: z.boolean().optional(),
  /** 官方出厂目录条目（区别于用户自定义），展示「官方推荐」徽标 */
  official: z.boolean().optional(),
  /** 目录展示简介 */
  description: z.string().max(256).optional(),
  priceTier: ModelPriceTierSchema.optional()
});

export type LogicalModel = z.infer<typeof LogicalModelSchema>;

export const CreateLogicalModelInputSchema = LogicalModelSchema.omit({ builtIn: true, official: true });

export type CreateLogicalModelInput = z.infer<typeof CreateLogicalModelInputSchema>;

/** Azure / Bedrock 等原生协议的附加凭据与配置（不使用裸 apiKey 的厂商走这里） */
export const EndpointExtraConfigSchema = z.object({
  /** Distinguishes an explicit 128k window from the placeholder saved by old clients. */
  personalWindowDeclared: z.boolean().optional(),
  /** OpenAI-compatible custom proxy: declare ONLY levels accepted by the actual upstream. */
  reasoningEfforts: z.array(ExplicitReasoningEffortSchema).optional(),
  azureResourceName: z.string().optional(),
  azureApiVersion: z.string().optional(),
  bedrockRegion: z.string().optional(),
  bedrockAccessKeyId: z.string().optional(),
  bedrockSecretAccessKey: z.string().optional(),
  bedrockSessionToken: z.string().optional(),
  /** local-cli 通道：CLI 种类与本机可执行文件绝对路径 */
  cliKind: LocalCliKindSchema.optional(),
  cliPath: z.string().optional(),
  /** 本机 AI 应用/编辑器来源标识（如 ollama / lm-studio / openclaw / claude-code） */
  localAppKind: z.string().optional()
});

export type EndpointExtraConfig = z.infer<typeof EndpointExtraConfigSchema>;

export const CreateEndpointInputSchema = z
  .object({
    endpointId: z.string().optional(),
    logicalModelId: z.string().min(1),
    providerType: ProviderTypeSchema,
    baseUrl: z.string().optional(),
    actualModelName: z.string().min(1),
    apiKey: z.string().default(""),
    weight: z.number().int().min(1).max(100).default(10),
    extraConfig: EndpointExtraConfigSchema.optional()
  })
  .superRefine((val, ctx) => {
    if (val.providerType === "local-cli") {
      if (!val.extraConfig?.cliKind || !val.extraConfig?.cliPath?.trim()) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: "local-cli 通道必须提供 cliKind 与 cliPath（本机 CLI 可执行文件路径）"
        });
      }
    } else if (val.providerType === "bedrock") {
      const ec = val.extraConfig;
      if (!ec?.bedrockRegion || !ec?.bedrockAccessKeyId || !ec?.bedrockSecretAccessKey) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: "Bedrock 通道必须提供 region / accessKeyId / secretAccessKey"
        });
      }
    } else if (val.providerType === "official-cloud") {
      if (!val.baseUrl?.trim()) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: "official-cloud 通道必须提供云网关地址 baseUrl"
        });
      }
    } else if (!val.apiKey.trim()) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: "该协议类型必须提供 API Key" });
    }
    if (val.providerType === "azure" && !val.extraConfig?.azureResourceName && !val.baseUrl?.trim()) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "Azure 通道必须提供 resourceName 或 baseUrl"
      });
    }
  });

export type CreateEndpointInput = z.input<typeof CreateEndpointInputSchema>;

/**
 * 官方通道供给配置（official-models.json，运维方在 Daemon 侧配置一次，全端开箱即用）。
 * 自用模式：channels 里填运营方自己的厂商 Key；
 * 商业模式：channels 指向云网关（official-cloud），平台 Key 不落本地。
 */
export const OfficialModelsConfigSchema = z.object({
  channels: z.array(CreateEndpointInputSchema).default([])
});

export type OfficialModelsConfig = z.input<typeof OfficialModelsConfigSchema>;

export interface EndpointStatusView {
  endpointId: string;
  logicalModelId: string;
  providerType: ProviderType;
  baseUrl?: string;
  actualModelName: string;
  maskedKey: string;
  weight: number;
  enabled: boolean;
  /** 官方供给通道（env / official-models.json 注入）：用户不可删除，仅可禁用 */
  official?: boolean;
  status: "healthy" | "degraded" | "circuit_open";
  consecutiveFailures: number;
  circuitOpenRemainingSec: number;
  totalCalls: number;
  avgLatencyMs: number;
  /** 所属平台账号 ID（用于按平台归类） */
  platformAccountId?: string;
  /** 所属平台名称（组标题直接显示该名称，组内显示纯模型名） */
  platformLabel?: string;
  /** 所属平台品牌图标标识 */
  platformIconId?: string;
}

export interface ModelPoolSnapshot {
  logicalModels: LogicalModel[];
  endpoints: EndpointStatusView[];
  taskModels?: TaskModelOption[];
  usageSummary: {
    totalCalls: number;
    totalInputTokens: number;
    totalOutputTokens: number;
  };
}

export const ModelPricingSchema = z.object({
  input_per_1k: z.number().finite().nonnegative(),
  output_per_1k: z.number().finite().nonnegative()
});

export const OfficialModelProtocolSchema = z.enum(["chat-completions", "responses", "gemini"]);
export type OfficialModelProtocol = z.infer<typeof OfficialModelProtocolSchema>;

export const OfficialModelDirectorySchema = z.object({
  data: z.array(z.object({
    id: z.string().min(1),
    display_name: z.string().min(1),
    reasoning_efforts: z.array(ExplicitReasoningEffortSchema).optional(),
    upstream_model_ids: z.array(z.string().min(1)).optional(),
    protocol: OfficialModelProtocolSchema.default("chat-completions"),
    capabilities: z.array(ModelCapabilitySchema).default([]),
    context_window: LogicalModelSchema.shape.contextWindow,
    price_tier: ModelPriceTierSchema.optional(),
    pricing: ModelPricingSchema,
    available: z.boolean().default(true)
  }))
});

export type OfficialModelEntry = z.infer<typeof OfficialModelDirectorySchema>["data"][number];

export interface TaskModelOption {
  id: string;
  displayName: string;
  source: "official" | "byok" | "local" | "platform";
  actualModelName: string;
  /** 仅「我的模型」独立创建的通道可编辑。凭证始终留在引擎。 */
  personal?: { providerType: NonNullable<AddPersonalModelInput["providerType"]>; baseUrl: string; contextWindow?: number };
  /** 所属逻辑模型 id（待激活条目也带上，便于界面判断激活状态） */
  logicalModelId?: string;
  /** 所属平台账号 ID（用于按平台账号归类） */
  platformAccountId?: string;
  /** 所属平台名称（组标题直接显示该名称，组内仅显示纯模型名） */
  platformLabel?: string;
  /** 所属平台品牌图标标识 */
  platformIconId?: string;
  /** 第三方进程 Provider 的来源限定插件 ID；官方/普通 BYOK 通道无此字段。 */
  providerId?: string;
  /** 完整上游型号。官方通道的 actualModelName 是云网关请求所用的目录 ID。 */
  upstreamModelIds?: string[];
  reasoningEfforts?: ExplicitReasoningEffort[];
  capabilities: ModelCapability[];
  priceTier?: ModelPriceTier;
  pricing?: z.infer<typeof ModelPricingSchema>;
  enabled: boolean;
  available: boolean;
  unavailableReason?: string;
}

export const TaskModelChoiceSchema = z.discriminatedUnion("mode", [
  z.object({ mode: z.literal("auto") }),
  z.object({ mode: z.literal("manual"), modelId: z.string().min(1).max(256) })
]);
export type TaskModelChoice = z.infer<typeof TaskModelChoiceSchema>;

export const AddPersonalModelInputSchema = z.object({
  displayName: LogicalModelSchema.shape.displayName.trim().min(1),
  providerType: z.enum(["openai-compatible", "anthropic", "google"]).default("openai-compatible"),
  baseUrl: z.string().trim().url(),
  actualModelName: z.string().trim().min(1).max(256),
  apiKey: z.string().trim().min(1),
  contextWindow: LogicalModelSchema.shape.contextWindow.removeDefault().optional(),
  vision: z.boolean().default(false)
});
export type AddPersonalModelInput = z.input<typeof AddPersonalModelInputSchema>;

export const UpdatePersonalModelInputSchema = AddPersonalModelInputSchema.extend({
  endpointId: z.string().trim().min(1),
  providerType: AddPersonalModelInputSchema.shape.providerType.removeDefault(),
  vision: z.boolean(),
  /** Omit to retain the same model's window, null to clear it explicitly. */
  contextWindow: AddPersonalModelInputSchema.shape.contextWindow.nullable(),
  apiKey: z.string().trim().optional()
});
export type UpdatePersonalModelInput = z.input<typeof UpdatePersonalModelInputSchema>;

/** 对话消息内容部分：纯文本或图片（dataURL / base64），支持多模态识图 */
export const ChatContentPartSchema = z.union([
  z.object({ type: z.literal("text"), text: z.string() }),
  z.object({ type: z.literal("image"), image: z.string(), mimeType: z.string().optional() })
]);

/** 用户对话选模型请求：strict=true 时锁定所选逻辑模型，故障不降级直接报错 */
export const ChatMessageSchema = z.object({
  role: z.enum(["system", "user", "assistant"]),
  content: z.union([z.string(), z.array(ChatContentPartSchema).min(1)])
});

export type ChatMessage = z.infer<typeof ChatMessageSchema>;

export const MAX_TASK_ATTACHMENTS = 4;

export const ChatSendInputSchema = z.object({
  messages: z.array(ChatMessageSchema).min(1),
  attachmentIds: z.array(z.string().min(1).max(128)).max(MAX_TASK_ATTACHMENTS).optional(),
  preferredModelId: z.string().optional(),
  reasoningEffort: ReasoningEffortSchema.optional(),
  strict: z.boolean().default(false),
  /** 续接已有会话；缺省时 daemon 新建会话并在结果中返回 sessionId */
  sessionId: z.string().optional(),
  /** 用户显式选择绑定的专家 ID；缺省时走默认普通对话，不注入任何专家提示词 */
  expertId: z.string().min(1).optional(),
  /** Bot 对话拥有独立会话；普通对话省略。 */
  botId: z.string().min(1).optional(),
  /** 通过 @ 单轮召唤的 Bot ID（不改变会话归属，仅本轮采用该 Bot 身份与记忆作答）。 */
  summonedBotId: z.string().min(1).optional(),
  /** 通过 / 单轮召唤的本机 Skill ID 或名称列表（本轮注入对应 SKILL.md 规范）。 */
  skillIds: z.array(z.string().min(1)).max(12).optional(),
  /** 客户端用来识别早于 RPC 响应到达的流事件。 */
  requestId: z.string().min(1).max(128).optional(),
  /** Local desktop can reconcile persisted rows without fetching the entire thread. */
  committedTurnV1: z.boolean().optional(),
  /** 显式重试上一条未收到回复的用户消息，复用已落库的该条消息而不重复写入。 */
  retry: z.boolean().optional(),
  /**
   * 客户端当前打开的项目目录：AI 生成的素材（图片/图标/PDF 等）会写入该项目的 myagent-assets/ 目录。
   * Bot 对话优先用 Bot 自己绑定的项目目录。
   */
  projectPath: z.string().min(1).optional()
});

export type ChatSendInput = z.input<typeof ChatSendInputSchema>;

/** 三方厂商接入预设：选厂商自动填 baseUrl / 协议，用户只需补 Key 与模型名 */
export interface ProviderPreset {
  id: string;
  label: string;
  providerType: ProviderType;
  baseUrl?: string;
  suggestedModels: string[];
  keyHint: string;
}

export const PROVIDER_PRESETS: ProviderPreset[] = [
  {
    id: "deepseek",
    label: "DeepSeek（深度求索）",
    providerType: "openai-compatible",
    baseUrl: "https://api.deepseek.com/v1",
    suggestedModels: ["deepseek-chat", "deepseek-reasoner"],
    keyHint: "platform.deepseek.com 创建 API Key"
  },
  {
    id: "moonshot",
    label: "Moonshot Kimi（月之暗面）",
    providerType: "openai-compatible",
    baseUrl: "https://api.moonshot.cn/v1",
    suggestedModels: ["kimi-k2-0905-preview", "moonshot-v1-128k", "moonshot-v1-32k"],
    keyHint: "platform.moonshot.cn 创建 API Key"
  },
  {
    id: "dashscope",
    label: "阿里通义千问（百炼 DashScope）",
    providerType: "openai-compatible",
    baseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1",
    suggestedModels: ["qwen-max", "qwen-plus", "qwen3-coder-plus", "qwen-turbo"],
    keyHint: "bailian.console.aliyun.com 创建 API Key"
  },
  {
    id: "zhipu",
    label: "智谱 GLM",
    providerType: "openai-compatible",
    baseUrl: "https://open.bigmodel.cn/api/paas/v4",
    suggestedModels: ["glm-4.6", "glm-4-plus", "glm-4-air"],
    keyHint: "open.bigmodel.cn 创建 API Key"
  },
  {
    id: "siliconflow",
    label: "硅基流动 SiliconCloud",
    providerType: "openai-compatible",
    baseUrl: "https://api.siliconflow.cn/v1",
    suggestedModels: ["deepseek-ai/DeepSeek-V3.1", "Qwen/Qwen3-Coder-480B-A35B-Instruct", "moonshotai/Kimi-K2-Instruct"],
    keyHint: "cloud.siliconflow.cn 创建 API Key"
  },
  {
    id: "openrouter",
    label: "OpenRouter（海外聚合）",
    providerType: "openai-compatible",
    baseUrl: "https://openrouter.ai/api/v1",
    suggestedModels: ["anthropic/claude-sonnet-4.5", "openai/gpt-4o", "google/gemini-2.5-pro"],
    keyHint: "openrouter.ai 创建 API Key"
  },
  {
    id: "groq",
    label: "Groq（极速推理）",
    providerType: "openai-compatible",
    baseUrl: "https://api.groq.com/openai/v1",
    suggestedModels: ["llama-3.3-70b-versatile", "qwen/qwen3-32b"],
    keyHint: "console.groq.com 创建 API Key"
  },
  {
    id: "openai",
    label: "OpenAI 官方",
    providerType: "openai-compatible",
    baseUrl: "https://api.openai.com/v1",
    suggestedModels: ["gpt-4o", "gpt-4o-mini", "o3"],
    keyHint: "platform.openai.com 创建 API Key"
  },
  {
    id: "anthropic",
    label: "Anthropic Claude 官方",
    providerType: "anthropic",
    baseUrl: "https://api.anthropic.com",
    suggestedModels: ["claude-sonnet-4-5", "claude-3-7-sonnet-20250219", "claude-3-5-haiku-20241022"],
    keyHint: "console.anthropic.com 创建 API Key"
  },
  {
    id: "google",
    label: "Google Gemini 官方",
    providerType: "google",
    baseUrl: "https://generativelanguage.googleapis.com/v1beta",
    suggestedModels: ["gemini-2.5-pro", "gemini-2.5-flash"],
    keyHint: "aistudio.google.com 创建 API Key"
  },
  {
    id: "azure",
    label: "Azure OpenAI（原生协议）",
    providerType: "azure",
    suggestedModels: ["gpt-4o（填部署名 Deployment Name）"],
    keyHint: "Azure Portal → OpenAI 资源 → Keys and Endpoint；模型名填部署名"
  },
  {
    id: "bedrock",
    label: "AWS Bedrock（原生协议）",
    providerType: "bedrock",
    suggestedModels: [
      "anthropic.claude-sonnet-4-5-20250929-v1:0",
      "anthropic.claude-3-5-haiku-20241022-v1:0",
      "amazon.nova-pro-v1:0"
    ],
    keyHint: "AWS IAM Access Key（需 bedrock:InvokeModel 权限），无需 API Key"
  },
  {
    id: "ollama",
    label: "本地 Ollama（离线免费）",
    providerType: "openai-compatible",
    baseUrl: "http://127.0.0.1:11434/v1",
    suggestedModels: ["qwen2.5-coder:7b", "llama3.1:8b"],
    keyHint: "本地服务无需真实 Key，任意填（如 ollama）"
  },
  {
    id: "official-cloud",
    label: "MyAgent 官方云网关（商业模式）",
    providerType: "official-cloud",
    suggestedModels: ["deepseek-chat", "glm-4-flash", "kimi-k2-0905-preview"],
    keyHint: "baseUrl 填平台云网关地址，API Key 填平台签发的用户 token；官方厂商 Key 不落本地"
  }
];

/** 本机 Agent CLI 登录/凭据状态（只回传状态与来源提示，绝不回传密钥本身） */
export type LocalAgentAuthStatus = "logged_in" | "api_key" | "not_logged_in" | "unknown";

/** 本机 AI 应用/编辑器分类 */
export type LocalAppCategory = "editor" | "cli" | "desktop-app" | "local-service";

/** 本机 AI 应用导入方式 */
export type LocalAppImportMode = "local-cli" | "openai-local" | "detect-only";

/** 根据应用标识与模型名生成稳定的逻辑模型 ID 与通道 ID（供扫描与导入两端共用） */
export function buildLocalModelIds(kind: string, model?: string): {
  logicalModelId: string;
  endpointId: string;
  actualModelName: string;
} {
  const cleanKind = kind.trim().toLowerCase().replace(/[^a-z0-9._-]+/g, "-");
  const trimmedModel = model?.trim();
  const isDefault = !trimmedModel || trimmedModel === "default" || trimmedModel === "auto";
  if (isDefault) {
    return {
      logicalModelId: `local-${cleanKind}`,
      endpointId: `ep-local-${cleanKind}`,
      actualModelName: "default"
    };
  }
  const slug = trimmedModel
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 36);
  const logicalModelId = `local-${cleanKind}-${slug || "model"}`.slice(0, 64);
  return {
    logicalModelId,
    endpointId: `ep-${logicalModelId}`,
    actualModelName: trimmedModel
  };
}

/** 在本机 AI 编辑器 / 应用中发现的单个模型 */
export interface LocalDiscoveredModel {
  /** 模型 ID，如 claude-sonnet-4-6 / gpt-5.4 / qwen2.5-coder:7b */
  id: string;
  /** 友好展示名（缺省用 id） */
  label?: string;
  /** cli 为当前账号的 CLI 清单，service 为本地服务，config 为本机配置。catalog 仅兼容旧引擎。 */
  origin: "config" | "service" | "cli" | "catalog";
  /** 是否为该应用当前的默认模型 */
  isDefault?: boolean;
  /** 是否已导入到平台模型池 */
  imported?: boolean;
  /** 已导入时对应的逻辑模型 ID */
  logicalModelId?: string;
  /** 已导入时对应的物理通道 ID */
  endpointId?: string;
  /** 若走本地 OpenAI 兼容服务（如 Ollama / LM Studio / OpenClaw 网关），附带 baseUrl */
  baseUrl?: string;
  /** 本地服务对应的协议类型 */
  providerType?: ProviderType;
}

/** 扫描到的单个本机 AI 编辑器 / 桌面应用 / CLI（Orca 式本地接入：复用用户电脑上的安装与配置） */
export interface LocalAgentInfo {
  /** 稳定标识：claude-code / codex / trae / doubao / antigravity / openclaw / cursor / windsurf / gemini-cli / opencode / ollama / lm-studio 等 */
  kind: string;
  label: string;
  /** 应用分类：AI 编辑器 / CLI / 桌面应用 / 本地服务 */
  category?: LocalAppCategory;
  installed: boolean;
  binPath?: string;
  /** 桌面端 .app 或可执行安装路径 */
  appPath?: string;
  version?: string;
  authStatus: LocalAgentAuthStatus;
  /** 凭据来源提示，如 "ChatGPT 订阅登录（~/.codex/auth.json）" */
  authHint?: string;
  /** 从用户配置文件读到的默认模型（若有） */
  defaultModel?: string;
  /** 命中的配置文件路径（仅展示，不含内容） */
  configPaths: string[];
  /** 是否支持直接导入到模型池执行（false 的仅展示检测结果与模型列表） */
  importable: boolean;
  /** 导入方式：local-cli（无头 CLI）/ openai-local（本地 OpenAI 兼容服务）/ detect-only（仅识别） */
  importMode?: LocalAppImportMode;
  /** 导入方式说明或引导提示 */
  importHint?: string;
  /** 本地 HTTP 服务地址（Ollama / LM Studio / OpenClaw Gateway 等） */
  baseUrl?: string;
  /** 该应用识别到的所有可用模型列表 */
  models?: LocalDiscoveredModel[];
  /** 已接入模型池时对应的默认逻辑模型 ID */
  logicalModelId?: string;
  /** 该应用已导入的通道 ID 列表 */
  importedEndpointIds?: string[];
}

export interface LocalScanResult {
  platform: string;
  homeDir: string;
  scannedAt: number;
  agents: LocalAgentInfo[];
}

/** 一键接入：把扫描到的本机 CLI 或本地模型服务（Ollama / LM Studio / OpenClaw 等）注册为逻辑模型 + 通道 */
export const ImportLocalAgentInputSchema = z
  .object({
    /** 应用标识，如 claude-code / codex / gemini-cli / openclaw / opencode / ollama / lm-studio */
    kind: z.string().min(1).max(64),
    /** 导入模式（缺省自动根据 binPath / baseUrl 推断） */
    importMode: z.enum(["local-cli", "openai-local"]).optional(),
    /** local-cli 模式下的本机可执行文件路径 */
    binPath: z.string().optional(),
    /** openai-local 模式下的本地服务地址（如 http://127.0.0.1:11434/v1） */
    baseUrl: z.string().optional(),
    /** openai-local 可选 API Key（默认 "local"） */
    apiKey: z.string().optional(),
    /** 实际模型名；缺省或 "default" 表示沿用该 CLI 自身配置的默认模型 */
    model: z.string().optional(),
    /** 展示名（选填，缺省自动拼接应用名 + 模型名） */
    displayName: z.string().max(128).optional()
  })
  .superRefine((val, ctx) => {
    const mode = val.importMode ?? (val.baseUrl?.trim() ? "openai-local" : "local-cli");
    if (mode === "local-cli") {
      if (!LocalCliKindSchema.safeParse(val.kind).success) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `暂不支持以 local-cli 模式导入: ${val.kind}`
        });
      }
      if (!val.binPath?.trim()) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: "local-cli 模式必须提供 binPath（本机 CLI 可执行文件路径）"
        });
      }
    } else {
      if (!val.baseUrl?.trim()) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: "openai-local 模式必须提供 baseUrl（本地服务地址）"
        });
      }
      if (!val.model?.trim()) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: "openai-local 模式必须提供 model（模型 ID）"
        });
      }
    }
  });

export type ImportLocalAgentInput = z.input<typeof ImportLocalAgentInputSchema>;

/** 取消导入：从模型池移除已导入的本机应用模型 */
export const UnimportLocalAgentInputSchema = z.object({
  endpointId: z.string().min(1).optional(),
  logicalModelId: z.string().min(1).optional()
}).refine((v) => Boolean(v.endpointId || v.logicalModelId), {
  message: "必须提供 endpointId 或 logicalModelId"
});

export type UnimportLocalAgentInput = z.input<typeof UnimportLocalAgentInputSchema>;
