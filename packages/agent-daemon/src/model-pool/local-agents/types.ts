import type { LocalAgentAuthStatus, LocalAppCategory, LocalAppImportMode, LocalDiscoveredModel } from "@myagent/protocol-sdk";

/**
 * Orca 式本机 AI 编辑器 / 桌面应用 / CLI 检测：
 * 扫描用户电脑上已安装的 AI 编辑器与工具（Codex / Claude / Trae / 豆包 / Antigravity / OpenClaw /
 * Cursor / Windsurf / Gemini CLI / OpenCode / Kimi CLI / Qwen Code / Aider / Ollama / LM Studio 等），
 * 识别其安装路径、版本、登录态与可用模型列表，供用户按应用或按单个模型决定是否导入。
 *
 * 安全边界：只读取配置文件中的非敏感字段（模型名、登录方式、账号类型、本地服务地址），
 * 绝不读取 / 回传 API Key、OAuth Token 等凭据内容本身。
 */

export interface ImportedEndpointRef {
  endpointId: string;
  logicalModelId: string;
  providerType: string;
  actualModelName: string;
  baseUrl?: string;
  cliKind?: string;
  localAppKind?: string;
}

export interface AgentSpec {
  kind: string;
  label: string;
  category: LocalAppCategory;
  binName?: string;
  /** 仅当可执行文件为 CLI（非 GUI 桌面端）时允许执行 --version */
  probeBinVersion?: boolean;
  /** 支持 headless 接入模型池执行的默认模式 */
  importMode: LocalAppImportMode;
  importHint?: string;
  /** PATH 之外的常见 CLI 安装位置（含 `*` 通配段，取版本号最大的命中） */
  extraLocations: string[];
  /** 桌面端应用安装路径（macOS .app / Windows .exe / Linux 可执行路径） */
  appLocations?: string[];
}

export interface ProbeResult {
  authStatus: LocalAgentAuthStatus;
  authHint?: string;
  defaultModel?: string;
  configPaths: string[];
  discoveredModels: LocalDiscoveredModel[];
  baseUrl?: string;
  overrideImportMode?: LocalAppImportMode;
  overrideImportHint?: string;
}
