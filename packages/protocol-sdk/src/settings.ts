import { z } from "zod";

/**
 * 本机引擎设置（设置页「构成 / 编码 / 集成」等分区落到引擎侧的项）。
 * 桌面端与引擎共享同一份 schema：桌面端读默认值做 UI，引擎按 overrides 覆盖环境变量默认值。
 * 落盘只存「用户改过的键」（~/.myagent/settings.json），有效值 = 环境变量默认 + overrides 深合并。
 */

export const SandboxModeSchema = z.enum(["read-only", "workspace-write", "full-access"]);
/** 沙箱网络访问模式（对标 Codex）：full 放行；restricted 仅经托管域名过滤代理；off 完全断网 */
export const SandboxNetworkModeSchema = z.enum(["full", "restricted", "off"]);
/** Windows 沙箱实现后端：auto（自动优先受限令牌/断网优先 WSL2）、restricted-token（受限 Token + Job Object）、wsl2（WSL2 + bwrap） */
export const WindowsSandboxBackendSchema = z.enum(["auto", "restricted-token", "wsl2"]);
/** Automatic presets apply only to trusted built-in local tools at their matching boundary. */
export const ApprovalPolicySchema = z.enum(["always", "by-risk", "workspace-auto", "local-auto", "never"]);
/** Independent MCP tool execution approval mode; enabled MCP server connection handshakes always connect without prompting. */
export const McpApprovalModeSchema = z.enum(["ask", "read-only", "auto"]);
/** 生成产物交付方式：workspace = 直接写入项目目录（Cursor 同步可见）；session = 仅保存在本机会话 */
export const ArtifactDeliveryModeSchema = z.enum(["workspace", "session"]);
/** 执行节奏预设：只决定并发与节点上限，与模型选择/推理强度无关 */
export const SpeedSchema = z.enum(["slow", "standard", "fast"]);
export const OutputVerbositySchema = z.enum(["concise", "default", "detailed"]);
export const PersonalityToneSchema = z.enum(["pragmatic", "friendly", "concise"]);
export const BrowserSearchEngineSchema = z.enum(["bing", "google", "duckduckgo", "baidu"]);
export const BrowserLinkTargetSchema = z.enum(["external", "in-app"]);
export const BrowserAnnotationScreenshotSchema = z.enum(["always", "ask", "never"]);
export const MergeStrategySchema = z.enum(["squash", "merge", "rebase"]);
export const HookEventSchema = z.enum(["pre-task", "post-task", "pre-tool", "post-tool"]);

export const HookRuleSchema = z.object({
  event: HookEventSchema,
  /** 在任务工作目录执行的 shell 命令 */
  command: z.string().min(1),
  timeoutMs: z.number().int().min(1000).max(600_000).default(60_000)
});

export const ProjectEnvSchema = z.object({
  /** 任务启动前在工作目录执行的初始化命令（留空表示不执行） */
  setup: z.string().default(""),
  timeoutMs: z.number().int().min(1000).max(600_000).default(120_000)
});

export const EngineSettingsSchema = z.object({
  sandbox: z.object({
    mode: SandboxModeSchema.default("workspace-write"),
    allowNetwork: z.boolean().default(true),
    /** 精细网络模式（对标 Codex Managed Network Proxy）；未显式指定时跟随 allowNetwork */
    networkMode: SandboxNetworkModeSchema.optional(),
    /** networkMode="restricted" 时允许访问的域名白名单（支持 *.example.com） */
    allowedDomains: z.array(z.string()).default([]),
    /** networkMode="restricted" 时强制拦截的域名黑名单（优先于白名单） */
    blockedDomains: z.array(z.string()).default([]),
    /** 允许项目对话和群聊将内联素材写到原项目。只读模式始终禁止。 */
    autoSaveChatAssets: z.boolean().default(false),
    /** Windows OS 沙箱后端选择（对标 Codex：受限 Token + Job Object 或 WSL2 + bwrap） */
    windowsBackend: WindowsSandboxBackendSchema.default("auto"),
    /** 工作区可写模式下将 .git / .myagent / .ocira 挂载/标记为只读保护（对标 Codex） */
    protectGitDir: z.boolean().default(true),
    /** 禁止沙箱子进程读取本机敏感凭据目录（~/.ssh / ~/.aws / ~/.gnupg / ~/.kube / 引擎凭据） */
    denySensitiveReads: z.boolean().default(true),
    /** 附加可写根目录（对标 Codex writable_roots，如包管理器缓存目录） */
    extraWritableRoots: z.array(z.string()).default([]),
    /** 是否将 $TMPDIR 排除出工作区可写范围（对标 Codex exclude_tmpdir_env_var） */
    excludeTmpdirEnvVar: z.boolean().default(false),
    /** 是否将 /tmp 排除出工作区可写范围（对标 Codex exclude_slash_tmp） */
    excludeSlashTmp: z.boolean().default(false)
  }).default({}),

  approval: z.object({
    policy: ApprovalPolicySchema.default("workspace-auto"),
    /** 已启用 MCP 服务的工具调用审批模式（独立于通用审批策略；连接握手默认自动放行） */
    mcpApproval: McpApprovalModeSchema.default("ask"),
    reviewer: z.enum(["human", "local-rules", "codex-guardian"]).default("human"),
    /** 中风险审批挂起超时（0 = 不超时）；高风险始终等待人工 */
    timeoutMs: z.number().int().min(0).max(2_147_483_647).default(30 * 60_000),
    /** by-risk 档下免审的命令前缀（只读白名单之外的补充） */
    allowedCommandPrefixes: z.array(z.string()).default([]),
    /** 免审可写路径（相对工作目录） */
    allowedWritePaths: z.array(z.string()).default([])
  }).default({}),

  artifacts: z.object({
    /** 生成产物（文档、原型、图表等）的交付方式：workspace = 直接写入项目目录（外部编辑器同步可见）；session = 仅保存在本机会话附件 */
    deliveryMode: ArtifactDeliveryModeSchema.default("workspace"),
    /** 未显式指定路径时，写入项目内的相对子目录（默认 artifacts；留空写入项目根目录） */
    workspaceDir: z.string().max(120).default("artifacts"),
    /** Agent 修改文件或生成可预览产物后，桌面端自动在右侧面板展露变更与预览 */
    autoReveal: z.boolean().default(true)
  }).default({}),

  execution: z.object({
    speed: SpeedSchema.default("standard"),
    maxConcurrentTasks: z.number().int().min(1).max(16).default(3),
    maxNodesPerTask: z.number().int().min(1).max(16).default(4),
    queueAutoDispatch: z.boolean().default(true),
    /** 群聊讨论回合结束并形成可执行结论时，自动把结论派给空闲成员开工；关闭后仍需手动派活 */
    groupChatAutoDispatch: z.boolean().default(true),
    /** 是否加入云端跨多台开发机分布式共享任务队列（带租约认领与故障转移） */
    distributedQueueEnabled: z.boolean().default(false),
    /** 分布式队列任务租约时长（毫秒，默认 30s，每 1/3 周期自动续租） */
    distributedLeaseTtlMs: z.number().int().min(10_000).max(300_000).default(30_000)
  }).default({}),

  followUp: z.object({
    /** steer 会优先执行本次追问。interrupt 保留旧版的仅空闲发送设置。 */
    mode: z.enum(["queue", "steer", "interrupt"]).default("queue")
  }).default({}),

  personalization: z.object({
    /** 沟通风格：pragmatic = 务实直接；friendly = 友好细致；concise = 极简精炼 */
    tone: PersonalityToneSchema.default("pragmatic"),
    customInstructions: z.string().default(""),
    outputVerbosity: OutputVerbositySchema.default("default"),
    memoryEnabled: z.boolean().default(true),
    /** 允许本机已完成的对话和任务识别明确的长期记忆指令（不额外调用模型） */
    memoryAutoGenerate: z.boolean().default(false),
    /** 本地记忆语义检索。仅使用内置模型，不影响文件检索或外部模型授权。 */
    memorySemanticSearch: z.boolean().default(false)
  }).default({}),

  notifications: z.object({
    onTaskComplete: z.boolean().default(true),
    onApprovalNeeded: z.boolean().default(true),
    onlyWhenUnfocused: z.boolean().default(true),
    promptForPermission: z.boolean().default(false)
  }).default({}),

  terminal: z.object({
    /** 集成终端 shell（留空 = 跟随 $SHELL） */
    shell: z.string().default("")
  }).default({}),

  worktrees: z.object({
    /** 工作树根目录（留空 = <git 公共目录>/myagent-worktrees） */
    root: z.string().default(""),
    /** 自动清理时保留的最近工作树数量（0 = 不限） */
    keep: z.number().int().min(0).max(200).default(15),
    autoCleanup: z.boolean().default(true),
    /** 归档任务时删除工作树目录（分支保留，可恢复） */
    deleteOnArchive: z.boolean().default(true)
  }).default({}),

  git: z.object({
    /** 分支命名模板，支持 {taskId} 占位符 */
    branchTemplate: z.string().min(1).default("myagent/{taskId}"),
    mergeStrategy: MergeStrategySchema.default("squash"),
    /** 创建 PR 后尝试开启自动合并（需要 gh 且仓库允许） */
    prAutoMerge: z.boolean().default(false),
    /** 受保护分支：合并/推送计划需二次确认（§4.6） */
    protectedBranches: z.array(z.string().min(1)).default(["main", "master"]),
    /** 额外隔离前缀（位于这些前缀下的仓库只读）；os.tmpdir() 始终隔离 */
    isolatedPrefixes: z.array(z.string()).default([])
  }).default({}),

  plugins: z.object({
    /** 全局插件许可：关闭后所有插件专家不参与路由 */
    allowAll: z.boolean().default(true)
  }).default({}),

  hooks: z.object({
    enabled: z.boolean().default(false),
    events: z.array(HookRuleSchema).default([])
  }).default({}),

  environment: z.object({
    /** 项目路径 -> 初始化脚本 */
    projects: z.record(z.string(), ProjectEnvSchema).default({})
  }).default({}),

  models: z.object({
    /** 任务模型池里隐藏的模型 id */
    hiddenIds: z.array(z.string()).default([])
  }).default({}),

  voice: z.object({
    /** 语音识别用的 openai-compatible 端点 id（model_endpoints），留空 = 自动挑一个 */
    endpointId: z.string().default(""),
    /** 本机 whisper 可执行文件（优先于端点） */
    whisperPath: z.string().default(""),
    /** 识别语言提示（如 zh / en），留空自动 */
    language: z.string().default("")
  }).default({}),

  computerUse: z.object({
    enabled: z.boolean().default(false),
    /** 控制前台应用范围。关闭时仅允许 allowedApps 白名单，审批由执行权限单独决定。 */
    allowAnyApp: z.boolean().default(false),
    /** 允许被操控的应用 bundle id 白名单（如 com.google.Chrome） */
    allowedApps: z.array(z.string()).default([]),
    /** 传给模型的截图长边分辨率 */
    screenshotMaxEdge: z.number().int().min(640).max(2560).default(1280)
  }).default({}),

  browser: z.object({
    enabled: z.boolean().default(true),
    /** 普通网页 URL 和链接默认打开位置：external = 系统默认浏览器，in-app = 应用内置浏览器 */
    webLinkTarget: BrowserLinkTargetSchema.default("external"),
    /** 本地开发 URL（localhost / 127.0.0.1 / *.local）默认打开位置 */
    localLinkTarget: BrowserLinkTargetSchema.default("in-app"),
    /** 地址栏是否始终显示完整 URL（路径、查询参数和片段） */
    showFullUrl: z.boolean().default(false),
    /** 浏览器批注发给 Agent 时是否附带截图 */
    annotationScreenshot: BrowserAnnotationScreenshotSchema.default("always"),
    homepage: z.string().default("https://www.bing.com"),
    searchEngine: BrowserSearchEngineSchema.default("bing"),
    /** 下载目录（留空 = ~/Downloads/Ocira） */
    downloadDir: z.string().default(""),
    allowDownloads: z.boolean().default(false),
    allowPopups: z.boolean().default(false),
    enableJavaScript: z.boolean().default(true),
    /** 域名白名单（留空 = 不限制）；命中黑名单优先拦截 */
    allowedDomains: z.array(z.string()).default([]),
    blockedDomains: z.array(z.string()).default([])
  }).default({}),

  connection: z.object({
    keepAwakeWhileRunning: z.boolean().default(true),
    /** 始终阻止系统空闲休眠（否则仅任务/后台 job 运行期间阻止） */
    keepAwakeAlways: z.boolean().default(false)
  }).default({}),

  remote: z.object({
    /** 远程操作总开关：关闭时宿主不连中继，已配对设备全部失效 */
    enabled: z.boolean().default(false),
    /** 允许远端下发新任务 / 追问（关闭后远端只能看） */
    allowDispatch: z.boolean().default(true),
    /** 允许远端处理审批（关闭后审批只能在桌面端处理） */
    allowApprovals: z.boolean().default(true),
    /** 只允许确认或退回一份 Bot 结果。下发任务、审批和应用改动仍各自受控。 */
    allowBotReview: z.boolean().default(false),
    /** 群聊必须单独授权，已有配对升级时不自动扩权。 */
    allowGroupRead: z.boolean().default(false),
    allowGroupDispatch: z.boolean().default(false),
    allowGroupDecisions: z.boolean().default(false),
    allowGroupManagement: z.boolean().default(false),
    /** 项目数据的读写范围。留空不按目录过滤。 */
    allowedProjects: z.array(z.string()).default([]),
    /** 允许远端镜像交互终端并（凭输入租约）写入 */
    allowTerminal: z.boolean().default(true),
    /** 允许远端 Git 写操作（提交/合并/推送；默认关闭，开启后仍需 allowDispatch + 每次审批） */
    allowGitWrite: z.boolean().default(false),
    /**
     * 端到端加密模式：off = 配对只发 v1 静态密钥；on = 新配对走 v2 握手（已配对的 v1 设备仍可用）；
     * only = 锁定 v2，拒绝一切 v1 帧（需在两个客户端都发版后再打开）
     */
    e2eeV2: z.enum(["off", "on", "only"]).default("off")
  }).default({})
});

export type EngineSettings = z.infer<typeof EngineSettingsSchema>;
export type SandboxMode = z.infer<typeof SandboxModeSchema>;

const SANDBOX_MODE_RANK: Record<SandboxMode, number> = {
  "read-only": 0,
  "workspace-write": 1,
  "full-access": 2
};

/** 取更严格的一档：单任务/远端只能在此基础上收紧，绝不能提升全局权限。 */
export function stricterSandboxMode(base: SandboxMode, requested?: SandboxMode): SandboxMode {
  return requested && SANDBOX_MODE_RANK[requested] < SANDBOX_MODE_RANK[base] ? requested : base;
}
export type SandboxNetworkMode = z.infer<typeof SandboxNetworkModeSchema>;
export type WindowsSandboxBackend = z.infer<typeof WindowsSandboxBackendSchema>;
export type ApprovalPolicy = z.infer<typeof ApprovalPolicySchema>;
export type McpApprovalMode = z.infer<typeof McpApprovalModeSchema>;
export type ArtifactDeliveryMode = z.infer<typeof ArtifactDeliveryModeSchema>;

/** Full access is the trusted-local preset, not a blanket approval of guarded
 * capabilities. Keep persisted legacy values intact; resolve once per use. */
export type Speed = z.infer<typeof SpeedSchema>;
export type PersonalityTone = z.infer<typeof PersonalityToneSchema>;
export type BrowserSearchEngine = z.infer<typeof BrowserSearchEngineSchema>;
export type BrowserLinkTarget = z.infer<typeof BrowserLinkTargetSchema>;
export type BrowserAnnotationScreenshot = z.infer<typeof BrowserAnnotationScreenshotSchema>;
export type MergeStrategy = z.infer<typeof MergeStrategySchema>;
export type HookRule = z.infer<typeof HookRuleSchema>;
export type HookEvent = z.infer<typeof HookEventSchema>;

/** 用户改过的键（深部分）；未出现的键沿用默认值 */
export type EngineSettingsOverrides = {
  [K in keyof EngineSettings]?: Partial<EngineSettings[K]>;
};

export const DEFAULT_ENGINE_SETTINGS: EngineSettings = EngineSettingsSchema.parse({});

/** 速度预设 → 并发上限（UI 选档时同时写入这三个字段） */
export const SPEED_PRESETS: Record<Speed, { maxConcurrentTasks: number; maxNodesPerTask: number }> = {
  slow: { maxConcurrentTasks: 1, maxNodesPerTask: 2 },
  standard: { maxConcurrentTasks: 3, maxNodesPerTask: 4 },
  fast: { maxConcurrentTasks: 6, maxNodesPerTask: 8 }
};

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** 深合并：对象递归合并，数组与标量整体覆盖 */
export function deepMerge<T>(base: T, overrides: unknown): T {
  if (!isPlainObject(overrides)) return (overrides === undefined ? base : (overrides as T));
  const target: Record<string, unknown> = isPlainObject(base) ? { ...(base as Record<string, unknown>) } : {};
  for (const [key, value] of Object.entries(overrides)) {
    if (value === undefined || key === "__proto__" || key === "constructor" || key === "prototype") continue;
    const current = Object.prototype.hasOwnProperty.call(target, key) ? target[key] : undefined;
    target[key] = isPlainObject(value) && isPlainObject(current) ? deepMerge(current, value) : value;
  }
  return target as T;
}

/** 旧版可能只写入沙箱档位，或保留上一个档位的审批策略。只转换生效值，保留磁盘原值。 */
export function effectiveApprovalPolicy(settings: Pick<EngineSettings, "sandbox" | "approval">): ApprovalPolicy;
export function effectiveApprovalPolicy(mode: SandboxMode, configured: ApprovalPolicy): ApprovalPolicy;
export function effectiveApprovalPolicy(
  first: Pick<EngineSettings, "sandbox" | "approval"> | SandboxMode,
  second?: ApprovalPolicy
): ApprovalPolicy {
  const mode = typeof first === "string" ? first : first.sandbox.mode;
  const configured = typeof first === "string" ? second! : first.approval.policy;
  if (mode === "full-access" && (configured === "by-risk" || configured === "workspace-auto")) {
    return "local-auto";
  }
  if (mode === "read-only" && (configured === "workspace-auto" || configured === "local-auto")) {
    return "by-risk";
  }
  return configured;
}

/** 有效设置 = 默认值 + overrides，校验后统一解析权限预设。 */
export function resolveEngineSettings(
  overrides: unknown,
  defaults: EngineSettings = DEFAULT_ENGINE_SETTINGS
): EngineSettings {
  const settings = EngineSettingsSchema.parse(deepMerge(defaults, overrides ?? {}));
  settings.approval.policy = effectiveApprovalPolicy(settings);
  return settings;
}
