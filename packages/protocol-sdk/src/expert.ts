import { z } from "zod";
import { ModelCapabilitySchema } from "./model-pool.js";
import { BROWSER_TOOL_NAMES, COMPUTER_TOOL_NAMES, BUILTIN_SYSTEM_TOOL_NAMES, SystemToolNameSchema, type BuiltinSystemToolName, type SystemToolName } from "./plugin-tool-ids.js";

export {
  BROWSER_TOOL_NAMES,
  type BrowserToolName,
  COMPUTER_TOOL_NAMES,
  type ComputerActionType,
  BUILTIN_SYSTEM_TOOL_NAMES,
  BuiltinSystemToolNameSchema,
  DynamicToolIdSchema,
  SystemToolNameSchema,
  type BuiltinSystemToolName,
  type DynamicToolId,
  type SystemToolName
} from "./plugin-tool-ids.js";

export const EXPERT_DOMAINS = ["engineering", "ai-data", "product-design", "business", "general"] as const;
export const ExpertDomainSchema = z.enum(EXPERT_DOMAINS);
export type ExpertDomain = z.infer<typeof ExpertDomainSchema>;

export const EXPERT_INVOCATION_MODES = ["manual", "auto"] as const;
export const ExpertInvocationModeSchema = z.enum(EXPERT_INVOCATION_MODES);
export type ExpertInvocationMode = z.infer<typeof ExpertInvocationModeSchema>;

/** 未选择专家时的默认通用执行身份，不注入任何专家库提示词。 */
export const DEFAULT_GENERAL_EXPERT_ID = "general-assistant";

export const EXPERT_CAPABILITIES = ["read", "code", "terminal", "git", "delegate", "computer", "browser", "all"] as const;
export const ExpertCapabilitySchema = z.enum(EXPERT_CAPABILITIES);
export type ExpertCapability = z.infer<typeof ExpertCapabilitySchema>;

export const EXPERT_DOMAIN_META: Record<ExpertDomain, { label: string; description: string }> = {
  engineering: { label: "研发工程", description: "前后端、移动端、架构、数据库、测试、安全与运维" },
  "ai-data": { label: "AI 与数据", description: "LLM、RAG、评测、数据分析与数据工程" },
  "product-design": { label: "产品与设计", description: "需求、交互、视觉、研究与技术写作" },
  business: { label: "经营通用", description: "项目、商业、市场、运营、调研与合规" },
  general: { label: "通用", description: "跨领域任务与通用协作" }
};

export const EXPERT_CAPABILITY_META: Record<ExpertCapability, { label: string; description: string }> = {
  read: { label: "读取与搜索", description: "读取文件、搜索代码、查看工作区目录" },
  code: { label: "读写代码", description: "在读取能力之上新增和修改文件" },
  terminal: { label: "终端与任务", description: "执行命令、运行测试、管理后台任务" },
  git: { label: "Git 差异", description: "查看状态与代码差异，不执行提交或推送" },
  delegate: { label: "协作派发", description: "派发子任务、查询进度、使用 worker 邮箱" },
  computer: { label: "电脑操控", description: "按当前执行权限查看授权应用、切换窗口、截屏和操作键鼠" },
  browser: { label: "浏览器", description: "按需打开内置浏览器、搜索公开资料和读取网页，遵守网站权限" },
  all: { label: "全部工具", description: "放行全部系统工具，仅建议用于可信的自定义专家" }
};

const READ_TOOLS: BuiltinSystemToolName[] = ["fs.readFile", "fs.readFiles", "fs.listDir", "fs.searchCode", "fs.listRoots"];
const CODE_TOOLS: BuiltinSystemToolName[] = [...READ_TOOLS, "fs.editFile", "fs.writeFile", "fs.writeAsset"];
const TERMINAL_TOOLS: BuiltinSystemToolName[] = ["pty.execCommand", "job.status", "job.output", "job.kill"];
const GIT_TOOLS: BuiltinSystemToolName[] = ["git.diff", "git.status"];
const DELEGATE_TOOLS: BuiltinSystemToolName[] = [
  "task.spawn",
  "task.query",
  "worker.ask",
  "worker.message",
  "worker.inbox",
  "worker.wait",
  "agent.create",
  "agent.publishTask",
  "agent.reportProgress",
  "agent.boardStatus",
  "agent.waitTasks",
  "agent.destroy"
];
const COMPUTER_TOOLS: BuiltinSystemToolName[] = [...COMPUTER_TOOL_NAMES];
const BROWSER_TOOLS: BuiltinSystemToolName[] = [...BROWSER_TOOL_NAMES];

export const EXPERT_CAPABILITY_TOOLS: Record<ExpertCapability, BuiltinSystemToolName[]> = {
  read: READ_TOOLS,
  code: CODE_TOOLS,
  terminal: TERMINAL_TOOLS,
  git: GIT_TOOLS,
  delegate: DELEGATE_TOOLS,
  computer: COMPUTER_TOOLS,
  browser: BROWSER_TOOLS,
  all: [...BUILTIN_SYSTEM_TOOL_NAMES]
};

export function expandExpertCapabilities(capabilities: ExpertCapability[]): BuiltinSystemToolName[] {
  if (capabilities.includes("all")) return [...BUILTIN_SYSTEM_TOOL_NAMES];
  const tools = new Set<BuiltinSystemToolName>();
  for (const capability of new Set(capabilities)) {
    for (const tool of EXPERT_CAPABILITY_TOOLS[capability]) tools.add(tool);
  }
  return BUILTIN_SYSTEM_TOOL_NAMES.filter((tool) => tools.has(tool));
}

/** 旧版逐项工具白名单反推能力包，仅用于展示；旧配置执行时仍保留原始精确白名单。 */
export function inferExpertCapabilities(allowedTools: SystemToolName[]): ExpertCapability[] {
  const tools = new Set(allowedTools);
  if (BUILTIN_SYSTEM_TOOL_NAMES.every((tool) => tools.has(tool))) {
    return ["all"];
  }
  const capabilities = new Set<ExpertCapability>();
  if (tools.has("fs.writeFile") || tools.has("fs.editFile") || tools.has("fs.writeAsset")) capabilities.add("code");
  if (READ_TOOLS.some((tool) => tools.has(tool))) capabilities.add("read");
  if (TERMINAL_TOOLS.some((tool) => tools.has(tool))) capabilities.add("terminal");
  if (GIT_TOOLS.some((tool) => tools.has(tool))) capabilities.add("git");
  if (DELEGATE_TOOLS.some((tool) => tools.has(tool))) capabilities.add("delegate");
  if (COMPUTER_TOOLS.some((tool) => tools.has(tool))) capabilities.add("computer");
  if (BROWSER_TOOLS.some((tool) => tools.has(tool))) capabilities.add("browser");
  return EXPERT_CAPABILITIES.filter((capability) => capabilities.has(capability));
}

export const ExpertModelPreferenceSchema = z.object({
  tier: ModelCapabilitySchema.default("coding"),
  preferredModelId: z.string().optional(),
  temperature: z.number().min(0).max(2).default(0.2)
});
export type ExpertModelPreference = z.infer<typeof ExpertModelPreferenceSchema>;

/**
 * 磁盘 / RPC 输入。兼容旧版 routingTriggers、allowedTools 与 modelPreference；
 * 新文件只需 domain / skills / capabilities / verification。
 */
export const ExpertDefinitionSchema = z
  .object({
    id: z.string().min(1),
    name: z.string().min(1),
    description: z.string().default(""),
    domain: ExpertDomainSchema.optional(),
    skills: z.array(z.string()).optional(),
    /** @deprecated 旧字段，读取时合并进 skills，不再单独写出 */
    routingTriggers: z.array(z.string()).optional(),
    capabilities: z.array(ExpertCapabilitySchema).optional(),
    /** @deprecated 旧字段；未提供 capabilities 时沿用这份精确工具列表 */
    allowedTools: z.array(SystemToolNameSchema).optional(),
    verification: z.array(z.string()).optional(),
    modelPreference: ExpertModelPreferenceSchema.optional(),
    /** 调用策略：manual = 仅用户显式选择或 @ / 召唤时生效（默认）；auto = 允许主控在未选专家时自动路由 */
    invocationMode: ExpertInvocationModeSchema.optional(),
    systemPrompt: z.string().min(1),
    version: z.number().int().positive().optional(),
    builtIn: z.boolean().optional(),
    source: z.enum(["builtin", "custom", "plugin"]).optional(),
    enabled: z.boolean().optional(),
    disabledBy: z.array(z.enum(["user", "plugin"])).optional(),
    readOnly: z.boolean().optional(),
    modified: z.boolean().optional(),
    filePath: z.string().optional(),
    pluginId: z.string().optional(),
    updatedAt: z.number().optional()
  })
  .passthrough();

export const ExpertConfigSchema = ExpertDefinitionSchema.transform((raw) => {
  const skills = [...new Set([...(raw.skills ?? []), ...(raw.routingTriggers ?? [])].map((item) => item.trim()).filter(Boolean))];
  const capabilities = raw.capabilities
    ? [...new Set(raw.capabilities)]
    : inferExpertCapabilities(raw.allowedTools ?? []);
  const allowedTools = raw.capabilities
    ? expandExpertCapabilities(raw.capabilities)
    : [...new Set(raw.allowedTools ?? [])];
  const source = raw.source ?? (raw.builtIn ? "builtin" : "custom");
  const disabledBy = raw.disabledBy ?? [];
  return {
    id: raw.id,
    name: raw.name,
    description: raw.description,
    domain: raw.domain ?? "general",
    skills,
    routingTriggers: skills,
    capabilities,
    allowedTools,
    verification: (raw.verification ?? []).map((item) => item.trim()).filter(Boolean),
    modelPreference: ExpertModelPreferenceSchema.parse(raw.modelPreference ?? {}),
    invocationMode: raw.invocationMode ?? "manual",
    systemPrompt: raw.systemPrompt,
    version: raw.version,
    builtIn: raw.builtIn ?? source === "builtin",
    source,
    enabled: raw.enabled ?? disabledBy.length === 0,
    disabledBy,
    readOnly: raw.readOnly ?? source === "plugin",
    modified: raw.modified ?? false,
    filePath: raw.filePath,
    pluginId: raw.pluginId,
    updatedAt: raw.updatedAt
  };
});
export type ExpertConfig = z.infer<typeof ExpertConfigSchema>;

export const ExpertSaveParamsSchema = z.object({
  /** Creation must not replace an existing or reserved expert ID. */
  createOnly: z.boolean().optional(),
  id: z.string().min(1).max(80),
  name: z.string().min(1).max(80),
  description: z.string().max(1000).default(""),
  domain: ExpertDomainSchema.default("general"),
  skills: z.array(z.string().max(80)).max(40).default([]),
  capabilities: z.array(ExpertCapabilitySchema).max(10).optional(),
  verification: z.array(z.string().max(300)).max(30).default([]),
  systemPrompt: z.string().min(1).max(50_000),
  invocationMode: ExpertInvocationModeSchema.default("manual"),
  modelPreference: ExpertModelPreferenceSchema.optional(),
  /** 旧客户端字段：仅当未传 capabilities 时用于兼容 */
  allowedTools: z.array(SystemToolNameSchema).optional(),
  routingTriggers: z.array(z.string()).optional()
});
export type ExpertSaveParams = z.infer<typeof ExpertSaveParamsSchema>;

export const ExpertRouteMatchSchema = z.object({
  expert: ExpertConfigSchema,
  score: z.number(),
  reasons: z.array(z.string())
});
export type ExpertRouteMatch = z.infer<typeof ExpertRouteMatchSchema>;

export interface ExpertExportFile {
  fileName: string;
  content: string;
}

export interface ExpertImportResult {
  imported: string[];
  skipped: Array<{ fileName: string; reason: string }>;
}
