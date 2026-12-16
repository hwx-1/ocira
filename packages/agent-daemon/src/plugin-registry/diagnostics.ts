import type { PluginRecordView } from "@myagent/protocol-sdk/plugin-kernel";
import { redactPluginMetadata, redactPluginText } from "../plugin-runtime/broker.js";

export interface DiagnosticsAuditRow {
  id: number;
  at: number;
  pluginId?: string;
  action: string;
  decision?: string;
  summary: string;
  metadata?: Record<string, unknown>;
}

export interface PluginFailureSummary {
  pluginId: string;
  stage: "scan" | "trust" | "permission" | "compatibility" | "ipc" | "mcp" | "provider" | "runtime";
  code: string;
  summary: string;
  suggestion: string;
  canRestart: boolean;
  canDisable: boolean;
}

export interface PluginDiagnosticsExport {
  schemaVersion: 1;
  exportedAt: number;
  /** 当前任务执行链与内核扩展就绪状态；用于切换/回退演练与支持排查。 */
  kernel?: {
    /** 用户显式配置（v2 默认，legacy 紧急回退）。 */
    taskExecution: "v2" | "legacy";
    /** 实际可用的任务执行路径；dag 扩展不可用时为 unavailable，不伪报 v2。 */
    effective: "v2" | "legacy" | "unavailable";
    dagExtension: boolean;
    /** 经内核 dag 扩展实际分派的任务数；legacy 模式应保持为 0。 */
    dispatchedTasks: number;
    loopExtension?: boolean;
    dispatchedNodes?: number;
    error?: string;
    /** DeepSeek Harness「万物皆可插件」运行时拓扑摘要。 */
    harness?: {
      activePlugins: number;
      pendingPlugins: number;
      errorPlugins: number;
      services: string[];
      plugins: Array<{ name: string; status: string; provides: string[]; inject: string[] }>;
    };
  };
  plugins: unknown[];
  failures: PluginFailureSummary[];
  audits: unknown[];
  truncated: boolean;
}

const MAX_PLUGINS = 500;
const MAX_AUDITS = 500;

function sanitizeRecord(record: PluginRecordView): Record<string, unknown> {
  return {
    id: record.id,
    manifestId: record.manifestId,
    name: record.name,
    version: record.version,
    kinds: record.kinds,
    provides: record.provides,
    runtime: record.runtime,
    source: {
      kind: record.source.kind,
      root: record.source.root,
      manifestPath: record.source.manifestPath,
      projectPath: record.source.projectPath,
      packageName: record.source.packageName,
      registry: record.source.registry
    },
    enabled: record.enabled,
    trusted: record.trusted,
    status: record.status,
    fingerprint: record.fingerprint,
    compatibility: record.compatibility,
    diagnostics: redactPluginMetadata(record.diagnostics),
    runtimeState: redactPluginMetadata(record.runtimeState),
    permissions: record.permissions.map((permission) => ({
      permission: permission.permission,
      decision: permission.decision,
      scope: permission.scope,
      paths: permission.paths,
      hosts: permission.hosts,
      commands: permission.commands,
      envKeys: permission.envKeys,
      grantedAt: permission.grantedAt,
      manifestFingerprint: permission.manifestFingerprint
      // 不导出任何可能包含值的扩展字段；当前 schema 只有声明与授权元数据。
    })),
    installedAt: record.installedAt,
    updatedAt: record.updatedAt
  };
}

function failureFor(record: PluginRecordView): PluginFailureSummary | undefined {
  const diagnostic = record.diagnostics.find((item) => item.severity === "error")
    ?? record.diagnostics.find((item) => item.severity === "warning");
  const runtimeError = record.runtimeState?.lastError;
  const incompatible = record.compatibility.status === "incompatible" || record.compatibility.status === "partial";
  const untrusted = Boolean(record.projectPath) && !record.trusted;
  const permissionChanged = record.diagnostics.some((item) => item.code === "PERMISSIONS_CHANGED");
  if (!diagnostic && !runtimeError && !incompatible && !untrusted && !permissionChanged) return undefined;

  let stage: PluginFailureSummary["stage"] = "runtime";
  let code = diagnostic?.code ?? (runtimeError ? "RUNTIME_ERROR" : incompatible ? "DSH_INCOMPATIBLE" : "PROJECT_UNTRUSTED");
  let summary = runtimeError ?? diagnostic?.message ?? record.compatibility.reason ?? "项目来源尚未受信任";
  let suggestion = "查看错误详情；若配置已变更，请重新扫描并确认权限。";
  if (untrusted) {
    stage = "trust";
    code = "PROJECT_UNTRUSTED";
    summary = "项目或插件来源尚未受信任，扫描只登记、不执行。";
    suggestion = "确认项目路径与配置变更后信任来源；不需要时保持停用。";
  } else if (permissionChanged) {
    stage = "permission";
    code = "PERMISSIONS_CHANGED";
    suggestion = "核对新增或变化的路径、命令、主机与环境变量，重新授权后再启用。";
  } else if (incompatible) {
    stage = "compatibility";
    code = "DSH_INCOMPATIBLE";
    suggestion = "查看缺失服务/API；改用受支持版本，不要尝试强制启用。";
  } else if (/SCAN|PATH_NOT_FOUND|SOURCE_/.test(code)) {
    stage = "scan";
    suggestion = "检查来源路径、JSON 格式和目录读取权限，然后重新扫描。";
  } else if (record.kinds.includes("mcp-server")) {
    stage = "mcp";
    suggestion = "核对 command/args/cwd、Server 日志与授权；修复后可单独重启或停用。";
  } else if (record.kinds.includes("model-provider")) {
    stage = "provider";
    suggestion = "检查 Provider 入口、网络/端点配置与限流；稍后重启，或改选其他模型。";
  } else if (/IPC|TIMEOUT|协议|UNAUTHORIZED/.test(summary)) {
    stage = "ipc";
    suggestion = "检查插件协议版本、能力授权和响应；可单独重启，持续失败请停用。";
  }
  return {
    pluginId: record.id,
    stage,
    code,
    summary: redactPluginText(summary).slice(0, 2000),
    suggestion,
    canRestart: record.enabled && record.runtime !== "declarative",
    canDisable: record.enabled
  };
}

/** 诊断包默认不含完整 manifest、环境值、工具参数/结果或文件正文。 */
export function buildPluginDiagnosticsExport(options: {
  plugins: PluginRecordView[];
  audits: DiagnosticsAuditRow[];
  now?: number;
  kernel?: PluginDiagnosticsExport["kernel"];
}): PluginDiagnosticsExport {
  const plugins = options.plugins.slice(0, MAX_PLUGINS).map(sanitizeRecord);
  const failures = options.plugins.slice(0, MAX_PLUGINS).flatMap((record) => {
    const failure = failureFor(record);
    return failure ? [failure] : [];
  });
  const audits = options.audits.slice(0, MAX_AUDITS).map((entry) => ({
    id: entry.id,
    at: entry.at,
    pluginId: entry.pluginId,
    action: entry.action,
    decision: entry.decision,
    summary: redactPluginText(String(entry.summary ?? "")).slice(0, 2000),
    metadata: redactPluginMetadata(entry.metadata ?? {})
  }));
  return {
    schemaVersion: 1,
    ...(options.kernel ? { kernel: options.kernel } : {}),
    exportedAt: options.now ?? Date.now(),
    plugins,
    failures,
    audits,
    truncated: options.plugins.length > MAX_PLUGINS || options.audits.length > MAX_AUDITS
  };
}
