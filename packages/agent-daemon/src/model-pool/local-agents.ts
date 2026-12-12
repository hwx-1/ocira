import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { buildLocalModelIds } from "@myagent/protocol-sdk";
import type {
  LocalAgentAuthStatus,
  LocalAgentInfo,
  LocalAppCategory,
  LocalAppImportMode,
  LocalDiscoveredModel,
  LocalScanResult
} from "@myagent/protocol-sdk";

export { buildLocalModelIds };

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

interface CatalogModel {
  id: string;
  label?: string;
}

interface AgentSpec {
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
  /** 应用常见内置模型目录（当已安装但配置文件未显式列出全部模型时补充） */
  catalogModels?: CatalogModel[];
}

const HOME = os.homedir();
const IS_MAC = process.platform === "darwin";
const IS_WIN = process.platform === "win32";

function appSupport(...segments: string[]): string {
  if (IS_MAC) return path.join(HOME, "Library", "Application Support", ...segments);
  if (IS_WIN) return path.join(process.env.APPDATA || path.join(HOME, "AppData", "Roaming"), ...segments);
  return path.join(HOME, ".config", ...segments);
}

function macAppPaths(...appNames: string[]): string[] {
  if (!IS_MAC) return [];
  const res: string[] = [];
  for (const name of appNames) {
    res.push(path.join("/Applications", name));
    res.push(path.join(HOME, "Applications", name));
  }
  return res;
}

function winLocalAppPaths(...relPaths: string[]): string[] {
  if (!IS_WIN) return [];
  const localAppData = process.env.LOCALAPPDATA || path.join(HOME, "AppData", "Local");
  const programFiles = process.env.ProgramFiles || "C:\\Program Files";
  const res: string[] = [];
  for (const rel of relPaths) {
    res.push(path.join(localAppData, rel));
    res.push(path.join(programFiles, rel));
  }
  return res;
}

// 桌面应用和第三方托管的 Codex 可能共用 ~/.codex，但账号可用的模型列表不同。
const desktopCodexPaths = [
  ...macAppPaths("ChatGPT.app").map((app) =>
    path.join(app, "Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex")),
  ...macAppPaths("Codex.app").map((app) => path.join(app, "Contents/Resources/codex"))
];
const orcaCodexRoot = appSupport("orca", "agent-runtimes", "codex");

/** 兼容旧扫描器自动导入的 Orca 运行时。用户手动配置的其它路径保持不变。 */
export function resolveImportedCodexPath(saved: string): string {
  const relative = path.relative(orcaCodexRoot, saved);
  if (!/^\d[^/\\]*[/\\]bin[/\\]codex$/.test(relative)) return saved;
  return desktopCodexPaths.find(isExecutableFile) ?? saved;
}

const AGENT_SPECS: AgentSpec[] = [
  {
    kind: "claude-code",
    label: "Claude / Claude Code（Anthropic）",
    category: "cli",
    binName: "claude",
    probeBinVersion: true,
    importMode: "local-cli",
    importHint: "复用本机 Claude Code 订阅登录，无需填写 API Key",
    extraLocations: [
      path.join(HOME, ".claude", "local", "claude"),
      path.join(HOME, ".local", "bin", "claude"),
      // Orca 托管运行时
      path.join(appSupport("orca", "agent-runtimes"), "claude", "*", "claude"),
      // Claude 桌面端内置运行时
      path.join(appSupport("Claude", "claude-code-vm"), "*", "claude"),
      path.join(appSupport("Claude-3p", "claude-code-vm"), "*", "claude")
    ],
    appLocations: [
      ...macAppPaths("Claude.app"),
      ...winLocalAppPaths("AnthropicClaude\\Claude.exe")
    ],
    catalogModels: [
      { id: "claude-opus-4-6", label: "Claude Opus 4.6" },
      { id: "claude-sonnet-4-6", label: "Claude Sonnet 4.6" },
      { id: "claude-haiku-4-5", label: "Claude Haiku 4.5" }
    ]
  },
  {
    kind: "codex",
    label: "Codex（OpenAI）",
    category: "cli",
    binName: "codex",
    probeBinVersion: true,
    importMode: "local-cli",
    importHint: "复用本机 Codex CLI / ChatGPT 订阅登录，无需填写 API Key",
    extraLocations: [
      ...desktopCodexPaths,
      path.join(orcaCodexRoot, "*", "bin", "codex"),
      // VS Code ChatGPT / Codex 扩展内置二进制
      path.join(HOME, ".vscode", "extensions", "openai.chatgpt-*", "bin", "*", "codex"),
      path.join(HOME, ".vscode-insiders", "extensions", "openai.chatgpt-*", "bin", "*", "codex")
    ],
    appLocations: [
      ...macAppPaths("ChatGPT.app", "Codex.app"),
      ...winLocalAppPaths("Programs\\Codex\\Codex.exe")
    ],
    catalogModels: [
      { id: "gpt-5.4", label: "GPT-5.4" },
      { id: "gpt-5.3-codex", label: "GPT-5.3 Codex" },
      { id: "o3", label: "o3" },
      { id: "o4-mini", label: "o4-mini" }
    ]
  },
  {
    kind: "trae",
    label: "Trae（字节跳动 AI 编辑器）",
    category: "editor",
    binName: "trae",
    probeBinVersion: false,
    importMode: "detect-only",
    importHint: "Trae 桌面端内置云模型不提供无头 CLI 通道；可查看其模型并按需通过 API Key 接入",
    extraLocations: [
      "/Applications/Trae.app/Contents/Resources/app/bin/trae",
      "/Applications/Trae CN.app/Contents/Resources/app/bin/trae",
      "/Applications/Trae CN.app/Contents/Resources/app/bin/trae-cn",
      "/Applications/Trae CN.app/Contents/Resources/app/bin/marscode"
    ],
    appLocations: [
      ...macAppPaths("Trae.app", "Trae CN.app"),
      ...winLocalAppPaths("Programs\\Trae\\Trae.exe", "Programs\\Trae CN\\Trae CN.exe")
    ],
    catalogModels: [
      { id: "claude-3-7-sonnet", label: "Claude 3.7 Sonnet" },
      { id: "gpt-4o", label: "GPT-4o" },
      { id: "deepseek-r1", label: "DeepSeek-R1" },
      { id: "gemini-2.5-pro", label: "Gemini 2.5 Pro" }
    ]
  },
  {
    kind: "doubao",
    label: "豆包（Doubao 桌面端）",
    category: "desktop-app",
    importMode: "detect-only",
    importHint: "豆包桌面端不提供无头 CLI 通道；如需在平台内调用豆包模型，可使用火山方舟 API Key 接入",
    extraLocations: [],
    appLocations: [
      ...macAppPaths("Doubao.app", "豆包.app"),
      ...winLocalAppPaths("Doubao\\Doubao.exe", "Programs\\Doubao\\Doubao.exe")
    ],
    catalogModels: [
      { id: "doubao-1-5-pro-32k", label: "Doubao 1.5 Pro" },
      { id: "doubao-1-5-thinking-pro", label: "Doubao 1.5 Thinking Pro" },
      { id: "deepseek-r1", label: "DeepSeek-R1（豆包内置）" }
    ]
  },
  {
    kind: "antigravity",
    label: "Antigravity（Google AI 编辑器）",
    category: "editor",
    // agentapi 是 language server 的子命令：优先用 agentapi 入口（PATH shim / 用户 wrapper），
    // 其次是应用内置 language_server（执行器会自动补 agentapi 子命令），agy 仅作最后兜底。
    binName: "agentapi",
    probeBinVersion: false,
    importMode: "local-cli",
    importHint: "复用本机 Antigravity 登录态与额度（agentapi 通道），直接支持对话",
    extraLocations: [
      path.join(HOME, ".gemini", "antigravity", "bin", "agentapi"),
      path.join(HOME, ".gemini", "bin", "agentapi"),
      ...macAppPaths("Antigravity.app").map((app) => path.join(app, "Contents", "Resources", "bin", "language_server")),
      path.join(HOME, ".gemini", "antigravity", "bin", "agy"),
      path.join(HOME, ".local", "bin", "agy")
    ],
    appLocations: [
      ...macAppPaths("Antigravity.app"),
      ...winLocalAppPaths("Programs\\Antigravity\\Antigravity.exe")
    ],
    // agentapi --model 只接受三档别名或具体 model_id；具体型号由 transcript 真实发现
    catalogModels: [
      { id: "pro", label: "Antigravity Pro" },
      { id: "flash", label: "Antigravity Flash" },
      { id: "flash_lite", label: "Antigravity Flash Lite" }
    ]
  },
  {
    kind: "openclaw",
    label: "OpenClaw",
    category: "cli",
    binName: "openclaw",
    probeBinVersion: true,
    importMode: "local-cli",
    importHint: "复用本机 OpenClaw CLI 或本地 Gateway，直接导入已配置模型",
    extraLocations: [
      path.join(HOME, ".openclaw", "bin", "openclaw"),
      path.join(HOME, ".local", "bin", "openclaw")
    ],
    appLocations: [
      ...macAppPaths("OpenClaw.app"),
      ...winLocalAppPaths("Programs\\OpenClaw\\OpenClaw.exe")
    ]
  },
  {
    kind: "cursor",
    label: "Cursor（AI 编辑器）",
    category: "editor",
    binName: "cursor",
    probeBinVersion: false,
    importMode: "detect-only",
    importHint: "Cursor 编辑器内置模型不提供无头 CLI 通道；可在设置 → 导入中导入历史会话",
    extraLocations: [
      path.join(HOME, ".local", "bin", "cursor-agent"),
      path.join(HOME, ".cursor", "bin", "agent"),
      "/Applications/Cursor.app/Contents/Resources/app/bin/cursor"
    ],
    appLocations: [
      ...macAppPaths("Cursor.app"),
      ...winLocalAppPaths("Programs\\cursor\\Cursor.exe")
    ],
    catalogModels: [
      { id: "claude-sonnet-4-6", label: "Claude Sonnet 4.6" },
      { id: "gpt-4o", label: "GPT-4o" },
      { id: "o3-mini", label: "o3-mini" },
      { id: "cursor-small", label: "Cursor Small" }
    ]
  },
  {
    kind: "windsurf",
    label: "Windsurf（Codeium AI 编辑器）",
    category: "editor",
    binName: "windsurf",
    probeBinVersion: false,
    importMode: "detect-only",
    importHint: "Windsurf 桌面端内置 Cascade 模型暂不支持无头 CLI 通道",
    extraLocations: [
      "/Applications/Windsurf.app/Contents/Resources/app/bin/windsurf"
    ],
    appLocations: [
      ...macAppPaths("Windsurf.app"),
      ...winLocalAppPaths("Programs\\Windsurf\\Windsurf.exe")
    ],
    catalogModels: [
      { id: "swe-1", label: "SWE-1" },
      { id: "claude-sonnet-4-6", label: "Claude Sonnet 4.6" },
      { id: "gpt-4o", label: "GPT-4o" },
      { id: "gemini-2.5-pro", label: "Gemini 2.5 Pro" }
    ]
  },
  {
    kind: "gemini-cli",
    label: "Gemini CLI（Google）",
    category: "cli",
    binName: "gemini",
    probeBinVersion: true,
    importMode: "local-cli",
    importHint: "复用本机 Gemini CLI 的 Google 登录态，无需填写 API Key",
    extraLocations: [path.join(HOME, ".gemini", "bin", "gemini")],
    catalogModels: [
      { id: "gemini-2.5-pro", label: "Gemini 2.5 Pro" },
      { id: "gemini-2.5-flash", label: "Gemini 2.5 Flash" }
    ]
  },
  {
    kind: "opencode",
    label: "OpenCode",
    category: "cli",
    binName: "opencode",
    probeBinVersion: true,
    importMode: "local-cli",
    importHint: "复用本机 OpenCode CLI 与已配置服务商，支持直接导入",
    extraLocations: [
      path.join(HOME, ".opencode", "bin", "opencode")
    ]
  },
  {
    kind: "kimi-cli",
    label: "Kimi CLI（Moonshot）",
    category: "cli",
    binName: "kimi",
    probeBinVersion: true,
    importMode: "local-cli",
    importHint: "复用本机 Kimi CLI 凭据与配置，无需填写 API Key",
    extraLocations: [
      path.join(HOME, ".kimi", "bin", "kimi"),
      path.join(HOME, ".local", "bin", "kimi"),
      path.join(appSupport("orca", "agent-runtimes"), "kimi", "*", "kimi")
    ],
    catalogModels: [
      { id: "kimi-k2-0905-preview", label: "Kimi K2" }
    ]
  },
  {
    kind: "qwen-code",
    label: "Qwen Code（阿里通义）",
    category: "cli",
    binName: "qwen",
    probeBinVersion: true,
    importMode: "detect-only",
    importHint: "已检测到 Qwen Code；如需在平台内调用可使用通义千问 API Key 接入",
    extraLocations: [],
    catalogModels: [
      { id: "qwen3-coder-plus", label: "Qwen3 Coder Plus" }
    ]
  },
  {
    kind: "aider",
    label: "Aider",
    category: "cli",
    binName: "aider",
    probeBinVersion: true,
    importMode: "detect-only",
    importHint: "已检测到 Aider 命令行工具",
    extraLocations: []
  },
  {
    kind: "ollama",
    label: "Ollama（本地离线模型）",
    category: "local-service",
    binName: "ollama",
    probeBinVersion: true,
    importMode: "openai-local",
    importHint: "本地 HTTP 服务免密直连（http://127.0.0.1:11434/v1），可按单个模型一键导入",
    extraLocations: [],
    appLocations: [...macAppPaths("Ollama.app")]
  },
  {
    kind: "lm-studio",
    label: "LM Studio（本地模型服务）",
    category: "local-service",
    binName: "lms",
    probeBinVersion: true,
    importMode: "openai-local",
    importHint: "本地 OpenAI 兼容服务（http://127.0.0.1:1234/v1），启动服务后可一键导入已加载模型",
    extraLocations: [path.join(HOME, ".lmstudio", "bin", "lms")],
    appLocations: [
      ...macAppPaths("LM Studio.app"),
      ...winLocalAppPaths("Programs\\LM Studio\\LM Studio.exe")
    ]
  }
];

/** PATH 之外补充扫描的通用 bin 目录（npm/nvm/volta/bun/pnpm/homebrew 等安装形态） */
function commonBinDirs(): string[] {
  const dirs = [
    "/opt/homebrew/bin",
    "/usr/local/bin",
    path.join(HOME, ".local", "bin"),
    path.join(HOME, ".bun", "bin"),
    path.join(HOME, ".volta", "bin"),
    path.join(HOME, ".npm-global", "bin"),
    path.join(HOME, "Library", "pnpm"),
    path.join(HOME, ".local", "share", "pnpm")
  ];
  if (IS_WIN) {
    dirs.push(path.join(process.env.APPDATA || "", "npm"));
    dirs.push(path.join(process.env.LOCALAPPDATA || "", "Programs"));
  }
  const nvmRoot = path.join(HOME, ".nvm", "versions", "node");
  if (fs.existsSync(nvmRoot)) {
    for (const ver of safeReaddir(nvmRoot)) {
      dirs.push(path.join(nvmRoot, ver, "bin"));
    }
  }
  return dirs;
}

function safeReaddir(dir: string): string[] {
  try {
    return fs.readdirSync(dir);
  } catch {
    return [];
  }
}

function isExecutableFile(p: string): boolean {
  try {
    if (!fs.statSync(p).isFile()) return false;
    if (IS_WIN) return /\.(exe|cmd|bat|ps1)$/i.test(p) || !path.extname(p);
    fs.accessSync(p, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function pathExists(p: string): boolean {
  try {
    fs.statSync(p);
    return true;
  } catch {
    return false;
  }
}

/** 展开路径中的 `*` 通配段（仅单层目录名匹配，结果按版本号降序） */
function expandGlob(pattern: string): string[] {
  if (!pattern.includes("*")) return isExecutableFile(pattern) ? [pattern] : [];
  const segments = pattern.split(path.sep);
  let candidates = [segments[0] || path.sep];
  for (let i = 1; i < segments.length; i++) {
    const seg = segments[i];
    const next: string[] = [];
    for (const base of candidates) {
      if (seg.includes("*")) {
        const re = new RegExp(`^${seg.split("*").map(escapeRegExp).join(".*")}$`);
        for (const entry of safeReaddir(base)) {
          if (re.test(entry)) next.push(path.join(base, entry));
        }
      } else {
        next.push(path.join(base, seg));
      }
    }
    candidates = next;
    if (candidates.length === 0) return [];
  }
  return candidates
    .filter(isExecutableFile)
    .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function findBinary(spec: AgentSpec): string | undefined {
  if (!spec.binName) return undefined;
  const exeSuffixes = IS_WIN ? [".exe", ".cmd", ".bat", ""] : [""];
  // 1) PATH 优先（用户当前 shell 的默认选择）
  const pathDirs = (process.env.PATH || "").split(path.delimiter).filter(Boolean);
  for (const dir of pathDirs) {
    for (const suf of exeSuffixes) {
      const p = path.join(dir, spec.binName + suf);
      if (isExecutableFile(p)) return p;
    }
  }
  // 2) 通用 bin 目录
  for (const dir of commonBinDirs()) {
    for (const suf of exeSuffixes) {
      const p = path.join(dir, spec.binName + suf);
      if (isExecutableFile(p)) return p;
    }
  }
  // 3) 专属安装位置（Orca 运行时 / 桌面端内置 / IDE 扩展），取版本最新
  for (const pattern of spec.extraLocations) {
    const hits = expandGlob(IS_WIN ? `${pattern}.exe` : pattern);
    if (hits.length > 0) return hits[0];
    if (IS_WIN) {
      const plain = expandGlob(pattern);
      if (plain.length > 0) return plain[0];
    }
  }
  return undefined;
}

function findAppBundle(spec: AgentSpec): string | undefined {
  for (const loc of spec.appLocations || []) {
    if (pathExists(loc)) return loc;
  }
  return undefined;
}

function execCapture(cmd: string, args: string[], timeoutMs: number): Promise<{ ok: boolean; stdout: string }> {
  return new Promise((resolve) => {
    try {
      execFile(cmd, args, { timeout: timeoutMs, windowsHide: true, maxBuffer: 1024 * 256 }, (err, stdout) => {
        resolve({ ok: !err, stdout: String(stdout || "").trim() });
      });
    } catch {
      resolve({ ok: false, stdout: "" });
    }
  });
}

async function readVersion(binPath: string): Promise<string | undefined> {
  const { ok, stdout } = await execCapture(binPath, ["--version"], 6000);
  if (!ok || !stdout) return undefined;
  return stdout.split("\n")[0].trim().slice(0, 80);
}

/** 安全读取 macOS .app 包版本号（仅读 Info.plist，不启动桌面应用） */
async function readMacAppVersion(appPath: string): Promise<string | undefined> {
  if (!IS_MAC || !appPath.endsWith(".app")) return undefined;
  const plistPath = path.join(appPath, "Contents", "Info.plist");
  if (!pathExists(plistPath)) return undefined;
  const raw = readTextSafe(plistPath);
  if (raw && raw.includes("CFBundleShortVersionString")) {
    const match = raw.match(/<key>CFBundleShortVersionString<\/key>\s*<string>([^<]+)<\/string>/);
    if (match?.[1]) return match[1].trim().slice(0, 64);
  }
  const { ok, stdout } = await execCapture("plutil", ["-convert", "json", "-o", "-", plistPath], 3000);
  if (!ok || !stdout) return undefined;
  try {
    const parsed = JSON.parse(stdout) as { CFBundleShortVersionString?: string; CFBundleVersion?: string };
    return (parsed.CFBundleShortVersionString || parsed.CFBundleVersion)?.trim().slice(0, 64);
  } catch {
    return undefined;
  }
}

function readJsonSafe(filePath: string): Record<string, any> | undefined {
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch {
    return undefined;
  }
}

function readTextSafe(filePath: string): string | undefined {
  try {
    return fs.readFileSync(filePath, "utf8");
  } catch {
    return undefined;
  }
}

/** transcript 体积上限：只解析会话日志里的模型字段，超大文件直接跳过 */
const ANTIGRAVITY_TRANSCRIPT_MAX_BYTES = 8 * 1024 * 1024;

/** 纯函数：从 Antigravity transcript.jsonl 文本中提取真实使用过的模型 ID（latest = 最后一条事件的模型） */
export function parseAntigravityTranscriptModels(text: string): { models: string[]; latest?: string } {
  const seen = new Set<string>();
  const models: string[] = [];
  let latest: string | undefined;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || !line.includes('"model"')) continue;
    try {
      const evt = JSON.parse(line) as { model?: unknown };
      const id = typeof evt.model === "string" ? evt.model.trim() : "";
      if (!id) continue;
      latest = id;
      if (seen.has(id)) continue;
      seen.add(id);
      models.push(id);
    } catch {
      /* 忽略未写完的最后一行 */
    }
  }
  return { models, latest };
}

/** 最近的会话 transcript（按会话目录修改时间降序，最多 limit 个） */
function recentAntigravityTranscripts(brainDir: string, limit: number): string[] {
  const dirs = safeReaddir(brainDir)
    .map((name) => path.join(brainDir, name))
    .map((dir) => {
      try {
        const stat = fs.statSync(dir);
        return stat.isDirectory() ? { dir, mtime: stat.mtimeMs } : null;
      } catch {
        return null;
      }
    })
    .filter((item): item is { dir: string; mtime: number } => item !== null)
    .sort((a, b) => b.mtime - a.mtime)
    .slice(0, limit);
  return dirs.map(({ dir }) => path.join(dir, ".system_generated", "logs", "transcript.jsonl")).filter(pathExists);
}

/** 纯函数：解析 Codex config.toml 中的模型配置（默认模型 + profiles） */
export function parseCodexConfigModels(tomlText: string): { defaultModel?: string; models: string[] } {
  const models: string[] = [];
  let defaultModel: string | undefined;
  const seen = new Set<string>();
  const add = (id: string | undefined) => {
    const clean = id?.trim();
    if (!clean || seen.has(clean)) return;
    seen.add(clean);
    models.push(clean);
  };

  let inSection = false;
  for (const rawLine of tomlText.split(/\r?\n/)) {
    const line = rawLine.replace(/#.*$/, "").trim();
    if (!line) continue;
    if (/^\[/.test(line)) {
      inSection = true;
      continue;
    }
    const m = line.match(/^model\s*=\s*"([^"]+)"/);
    if (m?.[1]) {
      if (!inSection && !defaultModel) defaultModel = m[1].trim();
      add(m[1]);
    }
  }
  return { defaultModel, models };
}

/** 纯函数：解析 Claude settings.json 中的非敏感模型配置 */
export function parseClaudeSettingsModels(settings: Record<string, any>): { defaultModel?: string; models: string[] } {
  const models: string[] = [];
  const seen = new Set<string>();
  const add = (val: unknown) => {
    if (typeof val !== "string") return;
    const clean = val.trim();
    if (!clean || seen.has(clean)) return;
    seen.add(clean);
    models.push(clean);
  };

  const defaultModel = typeof settings.model === "string" && settings.model.trim() ? settings.model.trim() : undefined;
  add(defaultModel);

  if (Array.isArray(settings.availableModels)) {
    for (const item of settings.availableModels) add(item);
  }
  if (settings.env && typeof settings.env === "object") {
    // 只读取模型名称环境变量，绝不读取任何 KEY / TOKEN 字段
    for (const key of [
      "ANTHROPIC_MODEL",
      "ANTHROPIC_DEFAULT_OPUS_MODEL",
      "ANTHROPIC_DEFAULT_SONNET_MODEL",
      "ANTHROPIC_DEFAULT_HAIKU_MODEL",
      "ANTHROPIC_SMALL_FAST_MODEL"
    ]) {
      add(settings.env[key]);
    }
  }
  return { defaultModel, models };
}

/** 纯函数：解析 OpenClaw 配置文件中的模型与本地网关端口（绝不读取任何 apiKey / token 字段） */
export function parseOpenClawConfig(config: Record<string, any>): {
  defaultModel?: string;
  models: Array<{ id: string; label?: string; baseUrl?: string }>;
  gatewayPort?: number;
  hasProviderAuth: boolean;
} {
  const models: Array<{ id: string; label?: string; baseUrl?: string }> = [];
  const seen = new Set<string>();
  const add = (id: string | undefined, label?: string, baseUrl?: string) => {
    const clean = id?.trim();
    if (!clean || seen.has(clean)) return;
    seen.add(clean);
    models.push({ id: clean, label: label?.trim() || undefined, baseUrl });
  };

  let defaultModel: string | undefined;
  const agentModel = config?.agents?.defaults?.model;
  if (typeof agentModel === "string" && agentModel.trim()) {
    defaultModel = agentModel.trim();
    add(defaultModel);
  } else if (agentModel && typeof agentModel === "object") {
    if (typeof agentModel.primary === "string" && agentModel.primary.trim()) {
      defaultModel = agentModel.primary.trim();
      add(defaultModel);
    }
    if (Array.isArray(agentModel.fallbacks)) {
      for (const fb of agentModel.fallbacks) {
        if (typeof fb === "string") add(fb);
      }
    }
  }
  if (typeof config?.model === "string" && config.model.trim()) {
    if (!defaultModel) defaultModel = config.model.trim();
    add(config.model);
  }

  let hasProviderAuth = false;
  const providers = config?.models?.providers;
  if (providers && typeof providers === "object") {
    for (const [providerName, providerCfg] of Object.entries<any>(providers)) {
      if (!providerCfg || typeof providerCfg !== "object") continue;
      if (providerCfg.apiKey || providerCfg.auth || providerCfg.oauth) hasProviderAuth = true;
      const baseUrl =
        typeof providerCfg.baseUrl === "string" && /^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?/i.test(providerCfg.baseUrl)
          ? providerCfg.baseUrl
          : undefined;
      if (Array.isArray(providerCfg.models)) {
        for (const m of providerCfg.models) {
          if (typeof m === "string") {
            add(`${providerName}/${m}`, m, baseUrl);
          } else if (m && typeof m === "object" && typeof m.id === "string") {
            const fullId = m.id.includes("/") ? m.id : `${providerName}/${m.id}`;
            add(fullId, typeof m.name === "string" ? m.name : m.id, baseUrl);
          }
        }
      }
    }
  }

  const rawPort = config?.gateway?.port;
  const gatewayPort = typeof rawPort === "number" && rawPort > 0 && rawPort < 65536 ? rawPort : undefined;

  return { defaultModel, models, gatewayPort, hasProviderAuth };
}

/** 合并配置/服务/内置目录模型，去重并保留最高优先级来源 */
export function mergeDiscoveredModels(
  discovered: LocalDiscoveredModel[],
  catalog: CatalogModel[] | undefined,
  defaultModel?: string
): LocalDiscoveredModel[] {
  const byId = new Map<string, LocalDiscoveredModel>();
  for (const item of discovered) {
    const id = item.id.trim();
    if (!id) continue;
    const prev = byId.get(id);
    if (!prev) {
      byId.set(id, { ...item, id, isDefault: item.isDefault || id === defaultModel });
    } else {
      byId.set(id, {
        ...prev,
        label: prev.label || item.label,
        isDefault: Boolean(prev.isDefault || item.isDefault || id === defaultModel),
        baseUrl: prev.baseUrl || item.baseUrl,
        providerType: prev.providerType || item.providerType
      });
    }
  }
  for (const c of catalog || []) {
    if (!byId.has(c.id)) {
      byId.set(c.id, {
        id: c.id,
        label: c.label,
        origin: "catalog",
        isDefault: c.id === defaultModel
      });
    } else {
      const existing = byId.get(c.id)!;
      if (!existing.label && c.label) existing.label = c.label;
    }
  }
  return Array.from(byId.values()).sort((a, b) => {
    if (a.isDefault !== b.isDefault) return a.isDefault ? -1 : 1;
    const rank = { service: 0, config: 1, catalog: 2 };
    return rank[a.origin] - rank[b.origin];
  });
}

interface ProbeResult {
  authStatus: LocalAgentAuthStatus;
  authHint?: string;
  defaultModel?: string;
  configPaths: string[];
  discoveredModels: LocalDiscoveredModel[];
  baseUrl?: string;
  overrideImportMode?: LocalAppImportMode;
  overrideImportHint?: string;
  overrideCatalog?: CatalogModel[];
}

async function probeClaudeAuth(): Promise<ProbeResult> {
  const configPaths: string[] = [];
  const discoveredModels: LocalDiscoveredModel[] = [];
  let defaultModel: string | undefined;

  const settingsPath = path.join(HOME, ".claude", "settings.json");
  const settings = readJsonSafe(settingsPath);
  if (settings) {
    configPaths.push(settingsPath);
    const parsed = parseClaudeSettingsModels(settings);
    defaultModel = parsed.defaultModel;
    for (const id of parsed.models) {
      discoveredModels.push({ id, origin: "config", isDefault: id === defaultModel });
    }
  }

  const claudeJsonPath = path.join(HOME, ".claude.json");
  const claudeJson = readJsonSafe(claudeJsonPath);
  if (claudeJson) configPaths.push(claudeJsonPath);

  const desktopCfgPath = path.join(appSupport("Claude"), "config.json");
  if (pathExists(desktopCfgPath)) configPaths.push(desktopCfgPath);

  if (process.env.ANTHROPIC_API_KEY || process.env.ANTHROPIC_AUTH_TOKEN) {
    return {
      authStatus: "api_key",
      authHint: process.env.ANTHROPIC_API_KEY ? "环境变量 ANTHROPIC_API_KEY" : "环境变量 ANTHROPIC_AUTH_TOKEN",
      defaultModel,
      configPaths,
      discoveredModels
    };
  }
  const settingsEnv = settings?.env && typeof settings.env === "object" ? (settings.env as Record<string, unknown>) : undefined;
  if (
    (typeof settingsEnv?.ANTHROPIC_AUTH_TOKEN === "string" && settingsEnv.ANTHROPIC_AUTH_TOKEN.trim()) ||
    (typeof settingsEnv?.ANTHROPIC_API_KEY === "string" && settingsEnv.API_KEY !== "" && String(settingsEnv.ANTHROPIC_API_KEY).trim())
  ) {
    return {
      authStatus: "api_key",
      authHint: "~/.claude/settings.json env 凭据配置",
      defaultModel,
      configPaths,
      discoveredModels
    };
  }
  if (claudeJson?.oauthAccount) {
    const sub = claudeJson.oauthAccount.subscriptionType || claudeJson.oauthAccount.accountType;
    return {
      authStatus: "logged_in",
      authHint: sub ? `Claude 订阅登录（${sub}）` : "Claude 账号 OAuth 登录",
      defaultModel,
      configPaths,
      discoveredModels
    };
  }
  const credPath = path.join(HOME, ".claude", ".credentials.json");
  if (pathExists(credPath)) {
    configPaths.push(credPath);
    return {
      authStatus: "logged_in",
      authHint: "本机凭据文件（~/.claude/.credentials.json）",
      defaultModel,
      configPaths,
      discoveredModels
    };
  }
  if (IS_MAC) {
    // 只探测 Keychain 条目是否存在，不读取密码内容（无 -w/-g，不会弹窗）
    const { ok } = await execCapture("security", ["find-generic-password", "-s", "Claude Code-credentials"], 4000);
    if (ok) {
      return {
        authStatus: "logged_in",
        authHint: "macOS 钥匙串（Claude Code-credentials）",
        defaultModel,
        configPaths,
        discoveredModels
      };
    }
  }
  if (settings?.apiKeyHelper) {
    return {
      authStatus: "api_key",
      authHint: "settings.json apiKeyHelper 脚本供 Key",
      defaultModel,
      configPaths,
      discoveredModels
    };
  }
  return {
    authStatus: configPaths.length > 0 ? "not_logged_in" : "unknown",
    authHint: configPaths.length > 0 ? "发现配置但未见登录凭据，请先运行 claude 登录" : undefined,
    defaultModel,
    configPaths,
    discoveredModels
  };
}

function probeCodexAuth(): ProbeResult {
  const configPaths: string[] = [];
  const discoveredModels: LocalDiscoveredModel[] = [];
  let defaultModel: string | undefined;

  const configPath = path.join(HOME, ".codex", "config.toml");
  const toml = readTextSafe(configPath);
  if (toml) {
    configPaths.push(configPath);
    const parsed = parseCodexConfigModels(toml);
    defaultModel = parsed.defaultModel;
    for (const id of parsed.models) {
      discoveredModels.push({ id, origin: "config", isDefault: id === defaultModel });
    }
  }

  // Codex 本地模型缓存（非敏感，仅模型 slug/display_name）
  const modelsCachePath = path.join(HOME, ".codex", "models_cache.json");
  const cache = readJsonSafe(modelsCachePath);
  if (cache && Array.isArray(cache.models)) {
    configPaths.push(modelsCachePath);
    for (const m of cache.models) {
      if (m?.visibility === "hide") continue;
      const id = typeof m === "string" ? m : m?.slug || m?.id;
      if (typeof id === "string" && id.trim()) {
        discoveredModels.push({
          id: id.trim(),
          label: typeof m?.display_name === "string" ? m.display_name : undefined,
          origin: "config",
          isDefault: id.trim() === defaultModel
        });
      }
    }
  }

  if (process.env.OPENAI_API_KEY) {
    return {
      authStatus: "api_key",
      authHint: "环境变量 OPENAI_API_KEY",
      defaultModel,
      configPaths,
      discoveredModels
    };
  }
  const authPath = path.join(HOME, ".codex", "auth.json");
  const auth = readJsonSafe(authPath);
  if (auth) {
    configPaths.push(authPath);
    // 只判断字段是否存在，绝不读取值
    if (auth.tokens?.access_token || auth.auth_mode === "chatgpt" || auth.auth_mode === "ChatGPT") {
      return {
        authStatus: "logged_in",
        authHint: "ChatGPT 订阅登录（~/.codex/auth.json）",
        defaultModel,
        configPaths,
        discoveredModels
      };
    }
    if (typeof auth.OPENAI_API_KEY === "string" && auth.OPENAI_API_KEY.length > 0) {
      return {
        authStatus: "api_key",
        authHint: "API Key（~/.codex/auth.json）",
        defaultModel,
        configPaths,
        discoveredModels
      };
    }
  }
  return {
    authStatus: configPaths.length > 0 ? "not_logged_in" : "unknown",
    authHint: configPaths.length > 0 ? "发现配置但未见登录凭据，请先运行 codex login" : undefined,
    defaultModel,
    configPaths,
    discoveredModels
  };
}

function probeGeminiAuth(): ProbeResult {
  const configPaths: string[] = [];
  const discoveredModels: LocalDiscoveredModel[] = [];
  let defaultModel: string | undefined;

  const settingsPath = path.join(HOME, ".gemini", "settings.json");
  const settings = readJsonSafe(settingsPath);
  if (settings) {
    configPaths.push(settingsPath);
    if (typeof settings.model === "string") defaultModel = settings.model;
    else if (typeof settings.model?.name === "string") defaultModel = settings.model.name;
    if (defaultModel) {
      discoveredModels.push({ id: defaultModel, origin: "config", isDefault: true });
    }
  }

  if (process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY) {
    return {
      authStatus: "api_key",
      authHint: "环境变量 GEMINI_API_KEY / GOOGLE_API_KEY",
      defaultModel,
      configPaths,
      discoveredModels
    };
  }
  const oauthPath = path.join(HOME, ".gemini", "oauth_creds.json");
  if (pathExists(oauthPath)) {
    configPaths.push(oauthPath);
    return {
      authStatus: "logged_in",
      authHint: "Google 账号 OAuth 登录",
      defaultModel,
      configPaths,
      discoveredModels
    };
  }
  const selectedType = settings?.security?.auth?.selectedType || settings?.selectedAuthType;
  if (selectedType === "oauth-personal") {
    return {
      authStatus: "logged_in",
      authHint: "Google 账号 OAuth 登录",
      defaultModel,
      configPaths,
      discoveredModels
    };
  }
  if (selectedType === "gemini-api-key" || selectedType === "vertex-ai") {
    return {
      authStatus: "api_key",
      authHint: `认证方式：${selectedType}`,
      defaultModel,
      configPaths,
      discoveredModels
    };
  }
  return {
    authStatus: configPaths.length > 0 ? "not_logged_in" : "unknown",
    authHint: configPaths.length > 0 ? "发现配置但未见登录凭据，请先运行 gemini 完成认证" : undefined,
    defaultModel,
    configPaths,
    discoveredModels
  };
}

/** 从编辑器通用 User/settings.json 中提取非敏感模型名称字段 */
function extractEditorSettingsModels(settings: Record<string, any> | undefined): string[] {
  if (!settings || typeof settings !== "object") return [];
  const found: string[] = [];
  const seen = new Set<string>();
  const add = (v: unknown) => {
    if (typeof v !== "string") return;
    const clean = v.trim();
    if (!clean || clean.length > 100 || seen.has(clean)) return;
    seen.add(clean);
    found.push(clean);
  };
  for (const [key, value] of Object.entries(settings)) {
    const lower = key.toLowerCase();
    // 严格跳过任何含 key / token / secret / password 的字段
    if (/key|token|secret|password|auth|cred/.test(lower)) continue;
    if (/(^|\.)(model|defaultmodel|chatmodel|aimodel)$/.test(lower)) {
      add(value);
    } else if (/(^|\.)(models|custommodels)$/.test(lower) && Array.isArray(value)) {
      for (const item of value) {
        if (typeof item === "string") add(item);
        else if (item && typeof item === "object") add(item.model || item.id || item.name);
      }
    }
  }
  return found;
}

function probeTrae(appPath?: string): ProbeResult {
  const configPaths: string[] = [];
  const discoveredModels: LocalDiscoveredModel[] = [];
  const isCn = Boolean(appPath?.includes("Trae CN")) || pathExists(appSupport("Trae CN"));
  const roots = [appSupport("Trae"), appSupport("Trae CN"), path.join(HOME, ".trae")];
  let hasStorage = false;

  for (const root of roots) {
    const settingsPath = path.join(root, "User", "settings.json");
    const settings = readJsonSafe(settingsPath);
    if (settings) {
      configPaths.push(settingsPath);
      for (const id of extractEditorSettingsModels(settings)) {
        discoveredModels.push({ id, origin: "config" });
      }
    }
    const storagePath = path.join(root, "User", "globalStorage", "storage.json");
    if (pathExists(storagePath)) {
      configPaths.push(storagePath);
      hasStorage = true;
    }
  }

  const cnCatalog: CatalogModel[] = [
    { id: "doubao-1-5-pro-32k", label: "Doubao 1.5 Pro" },
    { id: "deepseek-r1", label: "DeepSeek-R1" },
    { id: "deepseek-v3", label: "DeepSeek-V3" },
    { id: "qwen-2.5-max", label: "Qwen 2.5 Max" }
  ];

  return {
    authStatus: hasStorage ? "logged_in" : "unknown",
    authHint: hasStorage
      ? isCn
        ? "检测到 Trae 国内版用户配置"
        : "检测到 Trae 国际版用户配置"
      : undefined,
    defaultModel: discoveredModels[0]?.id,
    configPaths,
    discoveredModels,
    overrideCatalog: isCn ? cnCatalog : undefined
  };
}

function probeDoubao(): ProbeResult {
  const configPaths: string[] = [];
  let hasData = false;
  for (const dir of [appSupport("Doubao"), appSupport("豆包")]) {
    if (pathExists(dir)) {
      configPaths.push(dir);
      hasData = true;
    }
  }
  return {
    authStatus: hasData ? "logged_in" : "unknown",
    authHint: hasData ? "检测到豆包本地应用数据" : undefined,
    configPaths,
    discoveredModels: []
  };
}

function probeAntigravity(): ProbeResult {
  const configPaths: string[] = [];
  const discoveredModels: LocalDiscoveredModel[] = [];
  let hasState = false;
  let defaultModel: string | undefined;

  const agyDir = path.join(HOME, ".gemini", "antigravity");
  if (pathExists(agyDir)) {
    configPaths.push(agyDir);
    hasState = true;
  }

  // 真实模型发现：Antigravity 把每次会话实际使用的 model_id 写在 transcript 事件里，
  // 这是本机唯一能拿到「当前版本到底能用哪些模型」的来源（agentapi 没有 models 接口）。
  const brainDir = path.join(agyDir, "brain");
  if (pathExists(brainDir)) {
    configPaths.push(brainDir);
    const seen = new Set<string>();
    for (const transcript of recentAntigravityTranscripts(brainDir, 20)) {
      try {
        if (fs.statSync(transcript).size > ANTIGRAVITY_TRANSCRIPT_MAX_BYTES) continue;
      } catch {
        continue;
      }
      const text = readTextSafe(transcript);
      if (!text) continue;
      const { models, latest } = parseAntigravityTranscriptModels(text);
      // 最新会话里最后一条事件的模型即当前实际在用的模型
      if (latest && !defaultModel) defaultModel = latest;
      for (const id of models) {
        if (seen.has(id)) continue;
        seen.add(id);
        discoveredModels.push({ id, origin: "config", isDefault: id === defaultModel });
      }
    }
  }

  const userSettingsPath = path.join(appSupport("Antigravity"), "User", "settings.json");
  const userSettings = readJsonSafe(userSettingsPath);
  if (userSettings) {
    configPaths.push(userSettingsPath);
    hasState = true;
    for (const id of extractEditorSettingsModels(userSettings)) {
      discoveredModels.push({ id, origin: "config" });
    }
  }
  const geminiOauth = path.join(HOME, ".gemini", "oauth_creds.json");
  if (pathExists(geminiOauth)) {
    configPaths.push(geminiOauth);
    hasState = true;
  }

  return {
    authStatus: hasState ? "logged_in" : "unknown",
    authHint: hasState ? "检测到 Antigravity 本机配置与登录环境" : undefined,
    defaultModel: defaultModel ?? discoveredModels[0]?.id,
    configPaths,
    discoveredModels
  };
}

async function probeOpenClaw(): Promise<ProbeResult> {
  const configPaths: string[] = [];
  const discoveredModels: LocalDiscoveredModel[] = [];
  let defaultModel: string | undefined;
  let gatewayPort = 18789;
  let hasProviderAuth = false;

  const candidates = [
    path.join(HOME, ".openclaw", "openclaw.json"),
    path.join(HOME, ".openclaw", "config.json"),
    path.join(HOME, ".config", "openclaw", "config.json")
  ];
  for (const p of candidates) {
    const cfg = readJsonSafe(p);
    if (!cfg) continue;
    configPaths.push(p);
    const parsed = parseOpenClawConfig(cfg);
    if (parsed.defaultModel && !defaultModel) defaultModel = parsed.defaultModel;
    if (parsed.gatewayPort) gatewayPort = parsed.gatewayPort;
    if (parsed.hasProviderAuth) hasProviderAuth = true;
    for (const m of parsed.models) {
      discoveredModels.push({
        id: m.id,
        label: m.label,
        origin: "config",
        isDefault: m.id === defaultModel,
        baseUrl: m.baseUrl,
        providerType: m.baseUrl ? "openai-compatible" : undefined
      });
    }
  }

  // 探测 OpenClaw 本地 Gateway（若已开启 OpenAI 兼容接口）
  let gatewayBaseUrl: string | undefined;
  try {
    const res = await fetch(`http://127.0.0.1:${gatewayPort}/v1/models`, { signal: AbortSignal.timeout(900) });
    if (res.ok) {
      const data = (await res.json()) as { data?: Array<{ id?: string }> };
      gatewayBaseUrl = `http://127.0.0.1:${gatewayPort}/v1`;
      for (const item of data.data || []) {
        if (typeof item?.id === "string" && item.id.trim()) {
          discoveredModels.push({
            id: item.id.trim(),
            origin: "service",
            baseUrl: gatewayBaseUrl,
            providerType: "openai-compatible"
          });
        }
      }
    }
  } catch {
    /* Gateway 未启动或未开启 HTTP 接口 */
  }

  return {
    authStatus: gatewayBaseUrl || hasProviderAuth ? "logged_in" : configPaths.length > 0 ? "api_key" : "unknown",
    authHint: gatewayBaseUrl
      ? `OpenClaw 本地网关运行中（:${gatewayPort}）`
      : hasProviderAuth
        ? "OpenClaw 已配置模型服务商（~/.openclaw/openclaw.json）"
        : configPaths.length > 0
          ? "检测到 OpenClaw 配置文件"
          : undefined,
    defaultModel,
    configPaths,
    discoveredModels,
    baseUrl: gatewayBaseUrl
  };
}

function probeCursor(): ProbeResult {
  const configPaths: string[] = [];
  const discoveredModels: LocalDiscoveredModel[] = [];
  let hasStorage = false;

  const settingsPath = path.join(appSupport("Cursor"), "User", "settings.json");
  const settings = readJsonSafe(settingsPath);
  if (settings) {
    configPaths.push(settingsPath);
    for (const id of extractEditorSettingsModels(settings)) {
      discoveredModels.push({ id, origin: "config" });
    }
  }
  const cliCfgPath = path.join(HOME, ".cursor", "cli-config.json");
  const cliCfg = readJsonSafe(cliCfgPath);
  if (cliCfg) {
    configPaths.push(cliCfgPath);
    if (typeof cliCfg.model === "string") discoveredModels.push({ id: cliCfg.model, origin: "config", isDefault: true });
  }
  const dbPath = path.join(appSupport("Cursor"), "User", "globalStorage", "state.vscdb");
  if (pathExists(dbPath)) {
    configPaths.push(dbPath);
    hasStorage = true;
  }

  return {
    authStatus: hasStorage ? "logged_in" : "unknown",
    authHint: hasStorage ? "检测到 Cursor 本机工作区与用户状态" : undefined,
    defaultModel: discoveredModels[0]?.id,
    configPaths,
    discoveredModels
  };
}

function probeWindsurf(): ProbeResult {
  const configPaths: string[] = [];
  const discoveredModels: LocalDiscoveredModel[] = [];
  let hasState = false;

  const settingsPath = path.join(appSupport("Windsurf"), "User", "settings.json");
  const settings = readJsonSafe(settingsPath);
  if (settings) {
    configPaths.push(settingsPath);
    hasState = true;
    for (const id of extractEditorSettingsModels(settings)) {
      discoveredModels.push({ id, origin: "config" });
    }
  }
  const codeiumDir = path.join(HOME, ".codeium", "windsurf");
  if (pathExists(codeiumDir)) {
    configPaths.push(codeiumDir);
    hasState = true;
  }

  return {
    authStatus: hasState ? "logged_in" : "unknown",
    authHint: hasState ? "检测到 Windsurf 本机配置" : undefined,
    defaultModel: discoveredModels[0]?.id,
    configPaths,
    discoveredModels
  };
}

function probeOpenCode(): ProbeResult {
  const configPaths: string[] = [];
  const discoveredModels: LocalDiscoveredModel[] = [];
  let defaultModel: string | undefined;

  const cfgPath = path.join(HOME, ".config", "opencode", "opencode.json");
  const cfg = readJsonSafe(cfgPath);
  if (cfg) {
    configPaths.push(cfgPath);
    if (typeof cfg.model === "string" && cfg.model.trim()) {
      defaultModel = cfg.model.trim();
      discoveredModels.push({ id: defaultModel, origin: "config", isDefault: true });
    }
    if (cfg.provider && typeof cfg.provider === "object") {
      for (const [providerName, prov] of Object.entries<any>(cfg.provider)) {
        if (!prov?.models || typeof prov.models !== "object") continue;
        for (const [modelId, modelCfg] of Object.entries<any>(prov.models)) {
          const fullId = modelId.includes("/") ? modelId : `${providerName}/${modelId}`;
          discoveredModels.push({
            id: fullId,
            label: typeof modelCfg?.name === "string" ? modelCfg.name : modelId,
            origin: "config",
            isDefault: fullId === defaultModel
          });
        }
      }
    }
  }
  const authPath = path.join(HOME, ".local", "share", "opencode", "auth.json");
  if (pathExists(authPath)) {
    configPaths.push(authPath);
    return {
      authStatus: "logged_in",
      authHint: "OpenCode 已保存服务商凭据",
      defaultModel,
      configPaths,
      discoveredModels
    };
  }
  return {
    authStatus: configPaths.length > 0 ? "unknown" : "unknown",
    defaultModel,
    configPaths,
    discoveredModels
  };
}

function probeGenericAuth(spec: AgentSpec): ProbeResult {
  const configPaths: string[] = [];
  const discoveredModels: LocalDiscoveredModel[] = [];
  let defaultModel: string | undefined;

  const candidates: Record<string, string[]> = {
    "kimi-cli": [
      path.join(HOME, ".kimi", "config.json"),
      path.join(HOME, ".kimi", "settings.json"),
      path.join(HOME, ".kimi", "config.toml"),
      path.join(HOME, ".kimi", "credentials.json")
    ],
    "qwen-code": [path.join(HOME, ".qwen", "settings.json"), path.join(HOME, ".qwen", "oauth_creds.json")],
    aider: [path.join(HOME, ".aider.conf.yml")]
  };
  for (const p of candidates[spec.kind] || []) {
    if (!pathExists(p)) continue;
    configPaths.push(p);
    if (p.endsWith(".json")) {
      const data = readJsonSafe(p);
      if (typeof data?.model === "string" && data.model.trim()) {
        defaultModel = data.model.trim();
        discoveredModels.push({ id: defaultModel, origin: "config", isDefault: true });
      }
    } else if (p.endsWith(".toml")) {
      const text = readTextSafe(p);
      const m = text?.match(/^\s*default_model\s*=\s*["']([^"']+)["']/m);
      if (m?.[1]) {
        defaultModel = m[1].trim();
        discoveredModels.push({ id: defaultModel, origin: "config", isDefault: true });
      }
    } else if (p.endsWith(".yml")) {
      const text = readTextSafe(p);
      const m = text?.match(/^\s*model:\s*([^\s#]+)/m);
      if (m?.[1]) {
        defaultModel = m[1].trim();
        discoveredModels.push({ id: defaultModel, origin: "config", isDefault: true });
      }
    }
  }
  if (spec.kind === "kimi-cli" && pathExists(path.join(HOME, ".kimi", "credentials.json"))) {
    return { authStatus: "logged_in", authHint: "Kimi CLI 登录凭据", defaultModel, configPaths, discoveredModels };
  }
  if (spec.kind === "kimi-cli" && (process.env.MOONSHOT_API_KEY || process.env.KIMI_API_KEY)) {
    return { authStatus: "api_key", authHint: "环境变量 MOONSHOT_API_KEY / KIMI_API_KEY", defaultModel, configPaths, discoveredModels };
  }
  if (spec.kind === "qwen-code" && pathExists(path.join(HOME, ".qwen", "oauth_creds.json"))) {
    return { authStatus: "logged_in", authHint: "Qwen 账号 OAuth 登录", defaultModel, configPaths, discoveredModels };
  }
  if (process.env.ANTHROPIC_API_KEY || process.env.OPENAI_API_KEY) {
    return { authStatus: "api_key", authHint: "环境变量 API Key", defaultModel, configPaths, discoveredModels };
  }
  return { authStatus: "unknown", defaultModel, configPaths, discoveredModels };
}

async function probeOllama(): Promise<ProbeResult> {
  const baseUrl = (process.env.OLLAMA_BASE_URL || "http://127.0.0.1:11434").replace(/\/+$/, "");
  const openaiBaseUrl = baseUrl.endsWith("/v1") ? baseUrl : `${baseUrl}/v1`;
  const tagsUrl = baseUrl.endsWith("/v1") ? `${baseUrl.slice(0, -3)}/api/tags` : `${baseUrl}/api/tags`;
  try {
    const res = await fetch(tagsUrl, { signal: AbortSignal.timeout(1500) });
    if (res.ok) {
      const data = (await res.json()) as { models?: { name: string }[] };
      const models = (data.models || []).map((m) => m.name).filter(Boolean);
      return {
        authStatus: "logged_in",
        authHint: `本地服务运行中（${models.length} 个模型）`,
        defaultModel: models[0],
        configPaths: [],
        baseUrl: openaiBaseUrl,
        discoveredModels: models.map((id, idx) => ({
          id,
          origin: "service" as const,
          isDefault: idx === 0,
          baseUrl: openaiBaseUrl,
          providerType: "openai-compatible" as const
        }))
      };
    }
  } catch {
    /* 服务未启动 */
  }
  return { authStatus: "unknown", configPaths: [], baseUrl: openaiBaseUrl, discoveredModels: [] };
}

async function probeLmStudio(): Promise<ProbeResult> {
  const baseUrl = "http://127.0.0.1:1234/v1";
  try {
    const res = await fetch(`${baseUrl}/models`, { signal: AbortSignal.timeout(1200) });
    if (res.ok) {
      const data = (await res.json()) as { data?: Array<{ id?: string }> };
      const models = (data.data || []).map((m) => m.id).filter((id): id is string => Boolean(id));
      return {
        authStatus: "logged_in",
        authHint: `本地服务运行中（${models.length} 个已加载模型）`,
        defaultModel: models[0],
        configPaths: [],
        baseUrl,
        discoveredModels: models.map((id, idx) => ({
          id,
          origin: "service" as const,
          isDefault: idx === 0,
          baseUrl,
          providerType: "openai-compatible" as const
        }))
      };
    }
  } catch {
    /* LM Studio 本地服务未启动 */
  }
  return { authStatus: "unknown", configPaths: [], baseUrl, discoveredModels: [] };
}

function matchImportedEndpoints(
  spec: AgentSpec,
  models: LocalDiscoveredModel[],
  importedEndpoints: ImportedEndpointRef[]
): { logicalModelId?: string; importedEndpointIds: string[] } {
  const appEndpoints = importedEndpoints.filter(
    (ep) =>
      ep.localAppKind === spec.kind ||
      ep.cliKind === spec.kind ||
      ep.logicalModelId === `local-${spec.kind}` ||
      ep.logicalModelId.startsWith(`local-${spec.kind}-`)
  );
  const importedEndpointIds = appEndpoints.map((ep) => ep.endpointId);
  const defaultLogicalId = `local-${spec.kind}`;
  // 默认通道和具体型号分别导入。只有逻辑模型、没有通道时仍需重新接入。
  const logicalModelId = appEndpoints.find((ep) => ep.logicalModelId === defaultLogicalId)?.logicalModelId;

  for (const model of models) {
    const expected = buildLocalModelIds(spec.kind, model.id);
    const matched = appEndpoints.find(
      (ep) =>
        ep.logicalModelId === expected.logicalModelId ||
        ep.endpointId === expected.endpointId ||
        ep.actualModelName === model.id
    );
    if (matched) {
      model.imported = true;
      model.logicalModelId = matched.logicalModelId;
      model.endpointId = matched.endpointId;
    }
  }

  return { logicalModelId, importedEndpointIds };
}

async function detectAgent(
  spec: AgentSpec,
  importedEndpoints: ImportedEndpointRef[]
): Promise<LocalAgentInfo> {
  const binPath = findBinary(spec);
  const appPath = findAppBundle(spec);

  const probePromise: Promise<ProbeResult> =
    spec.kind === "claude-code"
      ? probeClaudeAuth()
      : spec.kind === "codex"
        ? Promise.resolve(probeCodexAuth())
        : spec.kind === "gemini-cli"
          ? Promise.resolve(probeGeminiAuth())
          : spec.kind === "trae"
            ? Promise.resolve(probeTrae(appPath))
            : spec.kind === "doubao"
              ? Promise.resolve(probeDoubao())
              : spec.kind === "antigravity"
                ? Promise.resolve(probeAntigravity())
                : spec.kind === "openclaw"
                  ? probeOpenClaw()
                  : spec.kind === "cursor"
                    ? Promise.resolve(probeCursor())
                    : spec.kind === "windsurf"
                      ? Promise.resolve(probeWindsurf())
                      : spec.kind === "opencode"
                        ? Promise.resolve(probeOpenCode())
                        : spec.kind === "ollama"
                          ? probeOllama()
                          : spec.kind === "lm-studio"
                            ? probeLmStudio()
                            : Promise.resolve(probeGenericAuth(spec));

  const [binVersion, appVersion, probe] = await Promise.all([
    binPath && spec.probeBinVersion ? readVersion(binPath) : Promise.resolve(undefined),
    appPath ? readMacAppVersion(appPath) : Promise.resolve(undefined),
    probePromise
  ]);

  let installed = Boolean(binPath || appPath);
  if ((spec.kind === "ollama" || spec.kind === "lm-studio") && probe.authStatus === "logged_in") {
    installed = true;
  }
  if (spec.kind === "openclaw" && probe.baseUrl) {
    installed = true;
  }

  // 决定最终 importMode 与 importable
  let importMode: LocalAppImportMode = probe.overrideImportMode ?? spec.importMode;
  let importable = false;
  if (importMode === "local-cli") {
    if (binPath) {
      importable = true;
    } else if (probe.baseUrl && probe.discoveredModels.some((m) => m.origin === "service")) {
      importMode = "openai-local";
      importable = true;
    } else {
      importable = false;
    }
  } else if (importMode === "openai-local") {
    importable = Boolean(probe.baseUrl && probe.discoveredModels.length > 0);
  }

  let authHint = probe.authHint;
  if (spec.kind === "ollama" && installed && probe.authStatus !== "logged_in") {
    authHint = "已安装但本地服务未启动（请先运行 ollama serve）";
  } else if (spec.kind === "lm-studio" && installed && probe.authStatus !== "logged_in") {
    authHint = "已安装但本地服务未开启（请在 LM Studio 开启 Local Server）";
  }

  const catalog = installed ? probe.overrideCatalog ?? spec.catalogModels : undefined;
  const models = installed ? mergeDiscoveredModels(probe.discoveredModels, catalog, probe.defaultModel) : [];

  const { logicalModelId, importedEndpointIds } = matchImportedEndpoints(spec, models, importedEndpoints);

  const info: LocalAgentInfo = {
    kind: spec.kind,
    label: spec.label,
    category: spec.category,
    installed,
    binPath,
    appPath,
    version: binVersion || appVersion,
    authStatus: probe.authStatus,
    authHint,
    defaultModel: probe.defaultModel || models.find((m) => m.isDefault)?.id || models[0]?.id,
    configPaths: probe.configPaths,
    importable,
    importMode,
    importHint: probe.overrideImportHint ?? spec.importHint,
    baseUrl: probe.baseUrl,
    models,
    logicalModelId,
    importedEndpointIds: importedEndpointIds.length > 0 ? importedEndpointIds : undefined
  };

  return info;
}

/** 全量扫描本机 AI 编辑器 / 桌面应用 / CLI / 本地模型服务 */
export async function scanLocalAgents(
  importedEndpoints: ImportedEndpointRef[] = []
): Promise<LocalScanResult> {
  const agents = await Promise.all(AGENT_SPECS.map((spec) => detectAgent(spec, importedEndpoints)));
  // 已安装且可导入优先排序，方便用户第一时间看到可导入应用
  agents.sort((a, b) => {
    if (a.installed !== b.installed) return a.installed ? -1 : 1;
    if (a.importable !== b.importable) return a.importable ? -1 : 1;
    return 0;
  });
  return {
    platform: process.platform,
    homeDir: HOME,
    scannedAt: Date.now(),
    agents
  };
}
