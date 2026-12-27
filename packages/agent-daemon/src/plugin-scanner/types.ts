import type {
  PluginDiagnostic,
  PluginRecordView,
  PluginScanResult,
  PluginSourceKind
} from "@myagent/protocol-sdk/plugin-kernel";

export interface PluginFileReadEvent {
  path: string;
  /** prefix 仅用于 Markdown frontmatter；whole 用于小型 JSON/清单。 */
  mode: "prefix" | "whole";
  bytesRequested: number;
  bytesRead: number;
  fileSize: number;
}

export interface PluginScannerOptions {
  /** 用户 HOME；默认 os.homedir()。不会主动读取真实 MYAGENT_HOME。 */
  home?: string;
  /** 默认 home/.myagent；Daemon 可显式传入隔离后的 daemonConfig.homeDir。 */
  myagentHome?: string;
  projectPaths?: string[];
  explicitPaths?: string[];
  /** 注入时间，便于测试和稳定快照；默认 Date.now。 */
  now?: () => number;
  /** 显式指定后覆盖默认已知 npm 全局目录；不会执行 npm。 */
  npmGlobalRoots?: string[];
  dshDirectories?: string[];
  /** 额外的已知 MCP 配置文件，按 other-agent 来源处理。 */
  otherMcpConfigPaths?: string[];
  includeSystemNpmRoots?: boolean;
  maxFileBytes?: number;
  frontmatterBytes?: number;
  /** 每处理多少个文件让出一次事件循环；默认 20。 */
  yieldEvery?: number;
  onFileRead?: (event: PluginFileReadEvent) => void;
}

export interface PluginScanOptions {
  explicitOnly?: boolean;
  scanId?: string;
  signal?: AbortSignal;
  /** 提供时覆盖构造函数中的对应列表。 */
  projectPaths?: string[];
  explicitPaths?: string[];
  npmGlobalRoots?: string[];
  dshDirectories?: string[];
  onPlugin?: (plugin: PluginRecordView) => void;
  onDiagnostic?: (diagnostic: PluginDiagnostic) => void;
}

export interface PluginScanProgress {
  scannedPaths: string[];
  pluginCount: number;
  diagnosticCount: number;
}

export interface InternalScanRoot {
  original: string;
  real: string;
  isDirectory: boolean;
}

export interface ScanRootTarget {
  role: string;
  path: string;
  kind: PluginSourceKind;
  projectPath?: string;
}

export interface ParsedMarkdown {
  data: Record<string, unknown>;
  body: string;
  frontmatter: string;
}

export interface McpServerConfig {
  name: string;
  description?: string;
  command?: string;
  args?: string[];
  cwd?: string;
  env?: Record<string, string>;
  url?: string;
  transport?: string;
  headers?: Record<string, string>;
  [key: string]: unknown;
}

export interface McpConfigDocument {
  servers: McpServerConfig[];
  /** 配置中存在无法安全解释的 MCP 形状。 */
  unsupported?: string;
}

export type { PluginDiagnostic, PluginRecordView, PluginScanResult };
