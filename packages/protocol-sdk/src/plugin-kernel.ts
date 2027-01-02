import { z } from "zod";
export { looksLikeMcpImport, parseNpmImport, parseNpmPackageSpec, reviewedStdioArgs, type NpmImport } from "./npm-import.js";

// 动态工具契约与专家配置共用，避免 Daemon 为了一个类型导入有并发重名的总入口。
export {
  BuiltinSystemToolNameSchema,
  DynamicToolIdSchema,
  SystemToolNameSchema,
  type SystemToolName,
  type BuiltinSystemToolName
} from "./plugin-tool-ids.js";

/** 插件清单/IPC 的主版本；不兼容变更必须提升版本并提供迁移。 */
export const PLUGIN_MANIFEST_SCHEMA_VERSION = 1;
export const PLUGIN_IPC_PROTOCOL_VERSION = 1;
export const PLUGIN_EXTENSION_API_VERSION = "1.0.0";

export const PluginKindSchema = z.enum([
  "skill",
  "expert-pack",
  "mcp-server",
  "model-provider",
  "tool",
  "dsh-plugin",
  "ui-panel",
  "kernel-extension"
]);
export type PluginKind = z.infer<typeof PluginKindSchema>;

export const PluginCapabilitySchema = z.enum([
  "models",
  "tools",
  "skills",
  "experts",
  "sessions",
  "storage",
  "sandbox",
  "approvals",
  "agent-loop",
  "dag",
  "scheduler",
  "queue",
  "transport",
  "remote",
  "ui",
  "panel"
]);
export type PluginCapability = z.infer<typeof PluginCapabilitySchema>;

export const PluginSourceKindSchema = z.enum([
  "builtin",
  "user-agents",
  "user-claude",
  "user-codex",
  "user-myagent",
  "other-agent",
  "project-agents",
  "project-claude",
  "project-mcp",
  "imported-folder",
  "imported-zip",
  "npm-global",
  "npm-registry",
  "dsh-directory",
  "explicit-path"
]);
export type PluginSourceKind = z.infer<typeof PluginSourceKindSchema>;

export const PluginRuntimeSchema = z.enum([
  "declarative",
  "builtin",
  "mcp-stdio",
  "node-child",
  "dsh-child"
]);
export type PluginRuntime = z.infer<typeof PluginRuntimeSchema>;

export const PluginLifecycleStatusSchema = z.enum([
  "discovered",
  "incompatible",
  "installed",
  "disabled",
  "awaiting-approval",
  "enabled",
  "running",
  "error",
  "uninstalled"
]);
export type PluginLifecycleStatus = z.infer<typeof PluginLifecycleStatusSchema>;

export const PluginPermissionSchema = z.enum([
  "file.read",
  "file.write",
  "network",
  "process.spawn",
  "env.read",
  "model.invoke",
  "session.read",
  "session.write",
  "memory.read",
  "memory.write",
  "task.read",
  "task.write",
  "worktree.write",
  "remote.invoke",
  "notification.send",
  "computer.use",
  "ui.panel"
]);
export type PluginPermission = z.infer<typeof PluginPermissionSchema>;

export const PermissionDecisionSchema = z.enum(["allow", "ask", "deny"]);
export type PermissionDecision = z.infer<typeof PermissionDecisionSchema>;

export const PermissionGrantScopeSchema = z.enum(["once", "session", "plugin-version", "permanent"]);
export type PermissionGrantScope = z.infer<typeof PermissionGrantScopeSchema>;

/** 清单中的权限请求只描述意图；真正的 allow/ask/deny 由用户授权记录决定。 */
export const PluginPermissionRequestSchema = z.object({
  permission: PluginPermissionSchema,
  reason: z.string().max(500).optional(),
  /** file.read/write：允许的绝对目录或 ${workspace}、${plugin} 前缀。 */
  paths: z.array(z.string().min(1)).max(100).optional(),
  /** network：精确主机和非默认端口；空数组不代表全网。 */
  hosts: z.array(z.string().min(1)).max(100).optional(),
  /** process.spawn：允许的程序名或可执行文件绝对路径。 */
  commands: z.array(z.string().min(1)).max(100).optional(),
  /** env.read：允许读取的环境变量名；不得使用 "*"。 */
  envKeys: z.array(z.string().min(1)).max(100).optional()
});
export type PluginPermissionRequest = z.infer<typeof PluginPermissionRequestSchema>;

export const PluginPermissionGrantSchema = PluginPermissionRequestSchema.extend({
  decision: PermissionDecisionSchema,
  scope: PermissionGrantScopeSchema.default("once"),
  grantedAt: z.number().int().nonnegative().optional(),
  /** 授权对应的清单指纹；权限变化后旧授权不再自动适用。 */
  manifestFingerprint: z.string().optional()
});
export type PluginPermissionGrant = z.infer<typeof PluginPermissionGrantSchema>;

export const PluginDependencySchema = z.object({
  id: z.string().min(1),
  version: z.string().min(1).optional(),
  optional: z.boolean().default(false).optional()
});
export type PluginDependency = z.infer<typeof PluginDependencySchema>;

export const PluginPanelManifestSchema = z.object({
  entry: z.string().min(1),
  title: z.string().min(1).max(100).optional(),
  /** 受控插槽名称；首期只允许插件中心面板，不解释为完整 DSH slots。 */
  slot: z.enum(["plugin.detail", "plugin.sidebar", "settings.plugin"]).default("plugin.detail"),
  width: z.number().int().min(280).max(1600).optional(),
  height: z.number().int().min(200).max(1200).optional()
});
export type PluginPanelManifest = z.infer<typeof PluginPanelManifestSchema>;

/** Declarative configuration field rendered automatically by Plugin Center (0600 vault-backed). */
export const PluginConfigFieldSchema = z.object({
  key: z.string().min(1).max(96),
  label: z.string().min(1).max(160),
  labelZh: z.string().max(160).optional(),
  type: z.enum(["string", "secret", "boolean", "select", "directory", "file"]).default("string"),
  required: z.boolean().default(false).optional(),
  defaultValue: z.union([z.string(), z.boolean()]).optional(),
  placeholder: z.string().max(240).optional(),
  options: z.array(z.object({ value: z.string(), label: z.string(), labelZh: z.string().optional() })).max(64).optional(),
  envKey: z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,63}$/).optional(),
  argFlag: z.string().max(80).optional(),
  headerName: z.string().max(120).optional()
});
export type PluginConfigField = z.infer<typeof PluginConfigFieldSchema>;

/** Declarative Auth Provider for Antigravity-style zero-parameter plugin sign-in. */
export const PluginAuthProviderSchema = z.object({
  id: z.string().min(1).max(80),
  label: z.string().min(1).max(120),
  labelZh: z.string().max(120).optional(),
  kind: z.enum(["oauth2-pkce", "oauth2-device", "mcp-oauth", "api-key"]),
  authorizationUrl: z.string().url().optional(),
  tokenUrl: z.string().url().optional(),
  deviceAuthorizationUrl: z.string().url().optional(),
  clientId: z.string().max(240).optional(),
  scopes: z.array(z.string()).max(64).optional(),
  headerName: z.string().max(120).optional(),
  envKey: z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,63}$/).optional()
});
export type PluginAuthProvider = z.infer<typeof PluginAuthProviderSchema>;

export const PluginManifestSchema = z.object({
  schemaVersion: z.literal(PLUGIN_MANIFEST_SCHEMA_VERSION),
  id: z.string().min(1).max(128).regex(/^[a-zA-Z0-9][a-zA-Z0-9._@/-]*$/),
  name: z.string().min(1).max(200),
  version: z.string().min(1).max(80),
  description: z.string().max(4000).default(""),
  kinds: z.array(PluginKindSchema).min(1),
  provides: z.array(PluginCapabilitySchema).default([]),
  runtime: PluginRuntimeSchema.default("declarative"),
  entry: z.string().min(1).max(1000).optional(),
  /** DSH/Cordis 风格服务依赖；普通 MyAgent 插件同样用它做启动排序。 */
  inject: z.array(z.string().min(1)).default([]),
  depends: z.array(PluginDependencySchema).default([]),
  apiVersion: z.string().default(PLUGIN_EXTENSION_API_VERSION),
  permissions: z.array(PluginPermissionRequestSchema).default([]),
  configSchema: z.array(PluginConfigFieldSchema).default([]).optional(),
  authProviders: z.array(PluginAuthProviderSchema).default([]).optional(),
  platforms: z.array(z.enum(["darwin", "linux", "win32"])).default([]),
  panel: PluginPanelManifestSchema.optional(),
  homepage: z.string().url().optional(),
  /** 无原生 plugin.json 的 Skill/MCP 等由检测器生成，界面据此区分推断清单。 */
  inferred: z.boolean().default(false),
  metadata: z.record(z.string(), z.unknown()).default({})
});
export type PluginManifest = z.infer<typeof PluginManifestSchema>;

const ROOT_PATH_VALUES = new Set(["/", "\\", "~", "~/*", "*", "**", "/**"]);

/** 拒绝明显无边界的文件/网络/环境申请；确需全盘能力也不能用通配符静默获得。 */
export function validatePermissionRequests(permissions: PluginPermissionRequest[]): string[] {
  const issues: string[] = [];
  permissions.forEach((request, index) => {
    const label = `permissions[${index}](${request.permission})`;
    if (request.permission === "file.read" || request.permission === "file.write") {
      if (!request.paths?.length) issues.push(`${label} 必须声明至少一个具体 paths 范围`);
      if (request.paths?.some((p) => ROOT_PATH_VALUES.has(p.trim()))) {
        issues.push(`${label} 不允许使用根目录或全盘通配符`);
      }
    }
    if (request.permission === "network" && !request.hosts?.length) {
      issues.push(`${label} 必须声明 hosts；不支持隐式全网访问`);
    }
    if (request.permission === "process.spawn" && !request.commands?.length) {
      issues.push(`${label} 必须声明 commands`);
    }
    if (request.permission === "env.read") {
      if (!request.envKeys?.length) issues.push(`${label} 必须声明 envKeys`);
      if (request.envKeys?.includes("*")) issues.push(`${label} 不允许读取全部环境变量`);
    }
  });
  return issues;
}

export const PluginCompatibilityStatusSchema = z.enum(["supported", "partial", "incompatible", "not-checked"]);
export type PluginCompatibilityStatus = z.infer<typeof PluginCompatibilityStatusSchema>;

export const PluginCompatibilityReportSchema = z.object({
  status: PluginCompatibilityStatusSchema,
  supportedServices: z.array(z.string()).default([]),
  missingServices: z.array(z.string()).default([]),
  unsupportedApis: z.array(z.string()).default([]),
  reason: z.string().optional()
});
export type PluginCompatibilityReport = z.infer<typeof PluginCompatibilityReportSchema>;

/** Host-generated acquisition receipt. The package cannot supply its own origin. */
const packageReceipt = {
  packageName: z.string().min(1),
  integrity: z.string().regex(/^sha(?:256|384|512)-[A-Za-z0-9+/]+={0,2}$/)
};
export const PluginPackageOriginSchema = z.discriminatedUnion("kind", [
  z.object({ ...packageReceipt, kind: z.literal("github"), owner: z.string().min(1), repo: z.string().min(1),
    ref: z.string().min(1), subpath: z.string().optional(), version: z.string().min(1).optional() }),
  z.object({ ...packageReceipt, kind: z.literal("npm"), registry: z.string().url(), version: z.string().min(1) }),
  z.object({ ...packageReceipt, kind: z.literal("zip"), version: z.string().min(1) })
]);
export type PluginPackageOrigin = z.infer<typeof PluginPackageOriginSchema>;

export const PluginSourceRefSchema = z.object({
  origin: PluginPackageOriginSchema.optional(),
  kind: PluginSourceKindSchema,
  /** 扫描根或包根的绝对路径；npm registry 条目可只有 packageName/url。 */
  root: z.string().optional(),
  manifestPath: z.string().optional(),
  projectPath: z.string().optional(),
  packageName: z.string().optional(),
  registry: z.string().optional(),
  url: z.string().optional(),
  /** 同一来源根内的稳定区分键，例如 MCP server 名或 Skill 目录。 */
  sourceKey: z.string().min(1)
});
export type PluginSourceRef = z.infer<typeof PluginSourceRefSchema>;

export const PluginDiagnosticSeveritySchema = z.enum(["info", "warning", "error"]);
export type PluginDiagnosticSeverity = z.infer<typeof PluginDiagnosticSeveritySchema>;

export const PluginDiagnosticSchema = z.object({
  id: z.string().min(1),
  pluginId: z.string().optional(),
  code: z.string().min(1),
  severity: PluginDiagnosticSeveritySchema,
  message: z.string().max(2000),
  path: z.string().optional(),
  hint: z.string().max(2000).optional(),
  at: z.number().int().nonnegative()
});
export type PluginDiagnostic = z.infer<typeof PluginDiagnosticSchema>;

export const PluginRuntimeStateSchema = z.object({
  status: PluginLifecycleStatusSchema,
  pid: z.number().int().positive().optional(),
  startedAt: z.number().int().nonnegative().optional(),
  loadMs: z.number().nonnegative().optional(),
  /** Number of tools actually committed to the host catalog. */
  toolCount: z.number().int().nonnegative().default(0),
  toolIds: z.array(z.string()).optional(),
  declaredToolCount: z.number().int().nonnegative().optional(),
  lastError: z.string().max(2000).optional(),
  lastExitCode: z.number().int().nullable().optional(),
  restartCount: z.number().int().nonnegative().default(0)
});
export type PluginRuntimeState = z.infer<typeof PluginRuntimeStateSchema>;

/** 统一插件中心的读模型；id 是来源限定身份，manifest.id 是包内逻辑 ID。 */
export const PluginRecordViewSchema = z.object({
  id: z.string().min(1),
  manifestId: z.string().min(1),
  name: z.string().min(1),
  version: z.string().min(1),
  description: z.string(),
  kinds: z.array(PluginKindSchema),
  provides: z.array(PluginCapabilitySchema),
  runtime: PluginRuntimeSchema,
  source: PluginSourceRefSchema,
  status: PluginLifecycleStatusSchema,
  enabled: z.boolean(),
  trusted: z.boolean(),
  projectPath: z.string().optional(),
  priority: z.number().int().default(0),
  pinnedSkills: z.array(z.string()).default([]),
  fingerprint: z.string().min(1),
  manifest: PluginManifestSchema,
  compatibility: PluginCompatibilityReportSchema,
  permissions: z.array(PluginPermissionGrantSchema).default([]),
  diagnostics: z.array(PluginDiagnosticSchema).default([]),
  runtimeState: PluginRuntimeStateSchema.optional(),
  installedAt: z.number().int().nonnegative().optional(),
  updatedAt: z.number().int().nonnegative()
});
export type PluginRecordView = z.infer<typeof PluginRecordViewSchema>;

export const PluginConflictSchema = z.object({
  key: z.string().min(1),
  kind: z.enum(["skill", "expert", "tool", "command", "panel", "model"]),
  pluginIds: z.array(z.string()).min(2),
  selectedPluginId: z.string().optional(),
  resolution: z.enum(["priority", "source-qualified", "disabled", "unresolved"]),
  message: z.string()
});
export type PluginConflict = z.infer<typeof PluginConflictSchema>;

export const PluginScanResultSchema = z.object({
  scanId: z.string().min(1),
  startedAt: z.number().int().nonnegative(),
  finishedAt: z.number().int().nonnegative(),
  durationMs: z.number().nonnegative(),
  canceled: z.boolean().default(false),
  plugins: z.array(PluginRecordViewSchema),
  diagnostics: z.array(PluginDiagnosticSchema),
  conflicts: z.array(PluginConflictSchema).default([]),
  scannedPaths: z.array(z.string()).default([])
});
export type PluginScanResult = z.infer<typeof PluginScanResultSchema>;

export const WorkspaceTrustRecordSchema = z.object({
  projectPath: z.string().min(1),
  trusted: z.boolean(),
  /** 信任确认时的项目扩展配置指纹；变化后需重新确认受影响来源。 */
  fingerprint: z.string().optional(),
  trustedAt: z.number().int().nonnegative().optional(),
  updatedAt: z.number().int().nonnegative()
});
export type WorkspaceTrustRecord = z.infer<typeof WorkspaceTrustRecordSchema>;

export const PluginAuditActionSchema = z.enum([
  "scan",
  "installed",
  "upgraded",
  "uninstalled",
  "enabled",
  "disabled",
  "trust_changed",
  "permission_changed",
  "priority_changed",
  "skill_pinned",
  "process_started",
  "process_exited",
  "tool_called",
  "approval_resolved",
  "ipc_denied",
  "runtime_error",
  "panel_rpc"
]);
export type PluginAuditAction = z.infer<typeof PluginAuditActionSchema>;

export const PluginAuditEntrySchema = z.object({
  id: z.number().int().positive(),
  at: z.number().int().nonnegative(),
  pluginId: z.string().optional(),
  projectPath: z.string().optional(),
  action: PluginAuditActionSchema,
  decision: z.enum(["allowed", "denied", "approved", "rejected", "recorded"]).default("recorded"),
  permission: PluginPermissionSchema.optional(),
  summary: z.string().max(2000),
  /** 只允许存脱敏后的结构化元数据，禁止存放密钥或完整敏感文件内容。 */
  metadata: z.record(z.string(), z.unknown()).default({})
});
export type PluginAuditEntry = z.infer<typeof PluginAuditEntrySchema>;

export const PluginIpcErrorCodeSchema = z.enum([
  "UNAUTHORIZED",
  "UNKNOWN_METHOD",
  "INVALID_PARAMS",
  "PROTOCOL_MISMATCH",
  "TIMEOUT",
  "CANCELLED",
  "UNAVAILABLE",
  "INCOMPATIBLE",
  "PATH_ESCAPE",
  "APPROVAL_REQUIRED",
  "RATE_LIMITED",
  "INTERNAL_ERROR"
]);
export type PluginIpcErrorCode = z.infer<typeof PluginIpcErrorCodeSchema>;

/** Host calls are bound to the enclosing plugin.tool.call by the IPC envelope.
 * Selectors for another task, project, model, account or plugin are never inputs. */
const pluginValueKey = z.string().regex(/^[a-zA-Z0-9_.-]{1,96}$/);
const pluginReadValue = z.object({ key: pluginValueKey }).strict();
const pluginWriteValue = pluginReadValue.extend({ value: z.string().max(16384) });
const delegatedTool = z.object({
  tool: z.string().min(1).max(160),
  args: z.record(z.unknown()).default({})
}).strict();

export const PluginTaskCapabilities = {
  "task.read": z.object({}).strict(),
  "task.write": z.object({ note: z.string().trim().min(1).max(2000) }).strict(),
  "session.read": pluginReadValue,
  "session.write": pluginWriteValue,
  "memory.read": pluginReadValue,
  "memory.write": pluginWriteValue,
  "model.invoke": z.object({ prompt: z.string().trim().min(1).max(16384) }).strict(),
  "worktree.write": z.object({ path: z.string().min(1).max(1024), content: z.string().max(256 * 1024) }).strict(),
  "remote.invoke": delegatedTool,
  "computer.use": delegatedTool,
  "notification.send": z.object({ message: z.string().trim().min(1).max(300) }).strict(),
  "panel.rpc": z.object({ method: z.enum(["plugin.getInfo", "plugin.getSettings", "plugin.ping"]) }).strict()
} as const;
export type PluginTaskCapability = keyof typeof PluginTaskCapabilities;

export const PluginIpcRequestSchema = z.object({
  protocol: z.literal(PLUGIN_IPC_PROTOCOL_VERSION),
  id: z.union([z.string(), z.number()]),
  method: z.string().min(1).max(200),
  params: z.unknown().optional(),
  /** 取消/审批等关联请求 ID。 */
  correlationId: z.string().optional()
});
export type PluginIpcRequest = z.infer<typeof PluginIpcRequestSchema>;

export const PluginIpcResponseSchema = z.object({
  protocol: z.literal(PLUGIN_IPC_PROTOCOL_VERSION),
  id: z.union([z.string(), z.number()]),
  result: z.unknown().optional(),
  error: z.object({
    code: PluginIpcErrorCodeSchema,
    message: z.string().max(2000),
    data: z.record(z.string(), z.unknown()).optional()
  }).optional()
});
export type PluginIpcResponse = z.infer<typeof PluginIpcResponseSchema>;

export const PluginPanelMessageSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("hello"),
    protocol: z.literal(PLUGIN_IPC_PROTOCOL_VERSION),
    nonce: z.string().min(16),
    pluginId: z.string().min(1)
  }),
  z.object({
    type: z.literal("request"),
    protocol: z.literal(PLUGIN_IPC_PROTOCOL_VERSION),
    nonce: z.string().min(16),
    pluginId: z.string().min(1),
    requestId: z.number().int().nonnegative(),
    method: z.string().min(1).max(200),
    params: z.unknown().optional()
  }),
  z.object({
    type: z.literal("response"),
    protocol: z.literal(PLUGIN_IPC_PROTOCOL_VERSION),
    nonce: z.string().min(16),
    pluginId: z.string().min(1),
    requestId: z.number().int().nonnegative(),
    result: z.unknown().optional(),
    error: z.string().max(2000).optional()
  }),
  z.object({
    type: z.literal("event"),
    protocol: z.literal(PLUGIN_IPC_PROTOCOL_VERSION),
    nonce: z.string().min(16),
    pluginId: z.string().min(1),
    event: z.string().min(1).max(200),
    payload: z.unknown().optional()
  })
]);
export type PluginPanelMessage = z.infer<typeof PluginPanelMessageSchema>;

/** 纯字符串稳定哈希；只用于来源 ID，不用于安全边界或密码学用途。 */
export function stablePluginHash(input: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, "0");
}

export function slugifyPluginPart(raw: string): string {
  const slug = raw.trim().toLowerCase().replace(/[^a-z0-9._@-]+/g, "-").replace(/^[-.]+|[-.]+$/g, "");
  return (/^[a-z0-9]/.test(slug) ? slug : "pkg-" + (slug || "plugin")).slice(0, 80);
}

/**
 * 来源限定身份：同一逻辑包在全局、项目、zip 中拥有不同 id。
 * sourceKey 必须是规范化后的绝对路径/包名等稳定值，不能包含随机扫描 ID。
 */
export function qualifyPluginId(source: Pick<PluginSourceRef, "kind" | "sourceKey">, manifestId: string): string {
  const logical = slugifyPluginPart(manifestId);
  const sourceKey = source.sourceKey.replaceAll("\\", "/").replace(/\/+$/, "");
  return `${slugifyPluginPart(source.kind)}:${logical}:${stablePluginHash(sourceKey).slice(0, 10)}`;
}

function normalizePathForComparison(input: string): string {
  const isWindowsDrive = /^[a-zA-Z]:/.test(input);
  const unified = input.replaceAll("\\", "/");
  const prefix = unified.startsWith("//") ? "//" : "";
  const absolute = unified.startsWith("/") || isWindowsDrive;
  const parts: string[] = [];
  for (const part of unified.split("/")) {
    if (!part || part === ".") continue;
    if (part === "..") {
      if (parts.length && parts[parts.length - 1] !== "..") parts.pop();
      else if (!absolute) parts.push("..");
      continue;
    }
    parts.push(part);
  }
  const joined = parts.join("/");
  if (isWindowsDrive) return joined.toLowerCase();
  return `${prefix}${absolute ? "/" : ""}${joined}`.replace(/\/$/, "") || (absolute ? "/" : ".");
}

/** 词法包含检查；真实文件访问仍需 Daemon 侧 realpath 检查以防符号链接逃逸。 */
export function isLexicalPathWithinRoot(root: string, candidate: string): boolean {
  if (root.includes("\0") || candidate.includes("\0")) return false;
  const normalizedRoot = normalizePathForComparison(root);
  const normalizedCandidate = normalizePathForComparison(candidate);
  if (normalizedRoot === "/") return normalizedCandidate.startsWith("/");
  return normalizedCandidate === normalizedRoot || normalizedCandidate.startsWith(`${normalizedRoot}/`);
}

export const HIGH_RISK_PLUGIN_PERMISSIONS: ReadonlySet<PluginPermission> = new Set([
  "file.write",
  "process.spawn",
  "worktree.write",
  "computer.use",
  "remote.invoke"
]);

/** Permissions that must be approved before launching this backend. */
export function needsPluginLaunchGrant(permission: PluginPermission, kinds: PluginKind[]): boolean {
  return HIGH_RISK_PLUGIN_PERMISSIONS.has(permission) || permission === "env.read" ||
    (permission === "network" && (kinds.includes("mcp-server") || kinds.includes("model-provider")));
}

export function summarizePluginRisk(permissions: PluginPermissionRequest[]): "low" | "medium" | "high" {
  if (permissions.some((p) => HIGH_RISK_PLUGIN_PERMISSIONS.has(p.permission))) return "high";
  if (permissions.some((p) => p.permission !== "ui.panel")) return "medium";
  return "low";
}

export interface LegacyPluginInfoLike {
  id: string;
  name: string;
  version: string;
  description: string;
  expertIds: string[];
  source: string;
  enabled: boolean;
  createdAt: number;
}

/**
 * 旧专家包 → 新清单的无损映射。旧 source/enabled/createdAt 属于安装记录，
 * 由 Daemon 合并到 PluginRecordView，不塞进 manifest 后再丢弃。
 */
export function manifestFromLegacyPlugin(plugin: LegacyPluginInfoLike): PluginManifest {
  return PluginManifestSchema.parse({
    schemaVersion: PLUGIN_MANIFEST_SCHEMA_VERSION,
    id: plugin.id,
    name: plugin.name,
    version: plugin.version,
    description: plugin.description,
    kinds: ["expert-pack"],
    provides: ["experts"],
    runtime: "declarative",
    permissions: [],
    inferred: true,
    metadata: { expertIds: plugin.expertIds, legacySource: plugin.source }
  });
}
