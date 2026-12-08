import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { LocalAgentInfo, LocalAgentAuthStatus, LocalScanResult } from "@myagent/protocol-sdk";

/**
 * Orca 式本机 Agent 检测：扫描用户电脑上已安装的 AI CLI（Claude Code / Codex / Gemini CLI 等），
 * 读取其版本、登录态与默认模型配置，供用户选择「平台模型池」或「本机自有模型」。
 *
 * 安全边界：只读取配置文件中的非敏感字段（模型名、登录方式、账号类型），
 * 绝不读取 / 回传 API Key、OAuth Token 等凭据内容本身。
 */

interface AgentSpec {
  kind: string;
  label: string;
  binName: string;
  /** 支持 headless 接入模型池执行 */
  importable: boolean;
  /** PATH 之外的常见安装位置（含 `*` 通配段，取版本号最大的命中） */
  extraLocations: string[];
}

const HOME = os.homedir();
const IS_MAC = process.platform === "darwin";
const IS_WIN = process.platform === "win32";

function appSupport(...segments: string[]): string {
  if (IS_MAC) return path.join(HOME, "Library", "Application Support", ...segments);
  if (IS_WIN) return path.join(process.env.APPDATA || path.join(HOME, "AppData", "Roaming"), ...segments);
  return path.join(HOME, ".config", ...segments);
}

const AGENT_SPECS: AgentSpec[] = [
  {
    kind: "claude-code",
    label: "Claude Code（Anthropic）",
    binName: "claude",
    importable: true,
    extraLocations: [
      path.join(HOME, ".claude", "local", "claude"),
      path.join(HOME, ".local", "bin", "claude"),
      // Orca 托管运行时
      path.join(appSupport("orca", "agent-runtimes"), "claude", "*", "claude"),
      // Claude 桌面端内置运行时
      path.join(appSupport("Claude", "claude-code-vm"), "*", "claude"),
      path.join(appSupport("Claude-3p", "claude-code-vm"), "*", "claude")
    ]
  },
  {
    kind: "codex",
    label: "Codex CLI（OpenAI）",
    binName: "codex",
    importable: true,
    extraLocations: [
      path.join(appSupport("orca", "agent-runtimes"), "codex", "*", "bin", "codex"),
      // VS Code ChatGPT / Codex 扩展内置二进制
      path.join(HOME, ".vscode", "extensions", "openai.chatgpt-*", "bin", "*", "codex"),
      path.join(HOME, ".vscode-insiders", "extensions", "openai.chatgpt-*", "bin", "*", "codex")
    ]
  },
  {
    kind: "gemini-cli",
    label: "Gemini CLI（Google）",
    binName: "gemini",
    importable: true,
    extraLocations: [path.join(HOME, ".gemini", "bin", "gemini")]
  },
  {
    kind: "kimi-cli",
    label: "Kimi CLI（Moonshot）",
    binName: "kimi",
    importable: false,
    extraLocations: [path.join(appSupport("orca", "agent-runtimes"), "kimi", "*", "kimi")]
  },
  {
    kind: "qwen-code",
    label: "Qwen Code（阿里通义）",
    binName: "qwen",
    importable: false,
    extraLocations: []
  },
  {
    kind: "aider",
    label: "Aider",
    binName: "aider",
    importable: false,
    extraLocations: []
  },
  {
    kind: "opencode",
    label: "OpenCode",
    binName: "opencode",
    importable: false,
    extraLocations: []
  },
  {
    kind: "ollama",
    label: "Ollama（本地离线模型）",
    binName: "ollama",
    importable: false,
    extraLocations: []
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
  // nvm：每个已安装 node 版本的全局 bin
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
  const { ok, stdout } = await execCapture(binPath, ["--version"], 8000);
  if (!ok || !stdout) return undefined;
  return stdout.split("\n")[0].trim().slice(0, 80);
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

interface AuthProbe {
  authStatus: LocalAgentAuthStatus;
  authHint?: string;
  defaultModel?: string;
  configPaths: string[];
}

async function probeClaudeAuth(): Promise<AuthProbe> {
  const configPaths: string[] = [];
  let defaultModel: string | undefined;

  const settingsPath = path.join(HOME, ".claude", "settings.json");
  const settings = readJsonSafe(settingsPath);
  if (settings) {
    configPaths.push(settingsPath);
    if (typeof settings.model === "string") defaultModel = settings.model;
  }

  const claudeJsonPath = path.join(HOME, ".claude.json");
  const claudeJson = readJsonSafe(claudeJsonPath);
  if (claudeJson) configPaths.push(claudeJsonPath);

  if (process.env.ANTHROPIC_API_KEY) {
    return { authStatus: "api_key", authHint: "环境变量 ANTHROPIC_API_KEY", defaultModel, configPaths };
  }
  if (claudeJson?.oauthAccount) {
    const sub = claudeJson.oauthAccount.subscriptionType || claudeJson.oauthAccount.accountType;
    return {
      authStatus: "logged_in",
      authHint: sub ? `Claude 订阅登录（${sub}）` : "Claude 账号 OAuth 登录",
      defaultModel,
      configPaths
    };
  }
  const credPath = path.join(HOME, ".claude", ".credentials.json");
  if (fs.existsSync(credPath)) {
    configPaths.push(credPath);
    return { authStatus: "logged_in", authHint: "本机凭据文件（~/.claude/.credentials.json）", defaultModel, configPaths };
  }
  if (IS_MAC) {
    // 只探测 Keychain 条目是否存在，不读取密码内容（无 -w/-g，不会弹窗）
    const { ok } = await execCapture("security", ["find-generic-password", "-s", "Claude Code-credentials"], 4000);
    if (ok) {
      return { authStatus: "logged_in", authHint: "macOS 钥匙串（Claude Code-credentials）", defaultModel, configPaths };
    }
  }
  if (settings?.apiKeyHelper) {
    return { authStatus: "api_key", authHint: "settings.json apiKeyHelper 脚本供 Key", defaultModel, configPaths };
  }
  return {
    authStatus: configPaths.length > 0 ? "not_logged_in" : "unknown",
    authHint: configPaths.length > 0 ? "发现配置但未见登录凭据，请先运行 claude 登录" : undefined,
    defaultModel,
    configPaths
  };
}

function probeCodexAuth(): AuthProbe {
  const configPaths: string[] = [];
  let defaultModel: string | undefined;

  const configPath = path.join(HOME, ".codex", "config.toml");
  const toml = readTextSafe(configPath);
  if (toml) {
    configPaths.push(configPath);
    const m = toml.match(/^\s*model\s*=\s*"([^"]+)"/m);
    if (m) defaultModel = m[1];
  }

  if (process.env.OPENAI_API_KEY) {
    return { authStatus: "api_key", authHint: "环境变量 OPENAI_API_KEY", defaultModel, configPaths };
  }
  const authPath = path.join(HOME, ".codex", "auth.json");
  const auth = readJsonSafe(authPath);
  if (auth) {
    configPaths.push(authPath);
    // 只判断字段是否存在，绝不读取值
    if (auth.tokens?.access_token || auth.auth_mode === "chatgpt" || auth.auth_mode === "ChatGPT") {
      return { authStatus: "logged_in", authHint: "ChatGPT 订阅登录（~/.codex/auth.json）", defaultModel, configPaths };
    }
    if (typeof auth.OPENAI_API_KEY === "string" && auth.OPENAI_API_KEY.length > 0) {
      return { authStatus: "api_key", authHint: "API Key（~/.codex/auth.json）", defaultModel, configPaths };
    }
  }
  return {
    authStatus: configPaths.length > 0 ? "not_logged_in" : "unknown",
    authHint: configPaths.length > 0 ? "发现配置但未见登录凭据，请先运行 codex login" : undefined,
    defaultModel,
    configPaths
  };
}

function probeGeminiAuth(): AuthProbe {
  const configPaths: string[] = [];
  let defaultModel: string | undefined;

  const settingsPath = path.join(HOME, ".gemini", "settings.json");
  const settings = readJsonSafe(settingsPath);
  if (settings) {
    configPaths.push(settingsPath);
    if (typeof settings.model === "string") defaultModel = settings.model;
    else if (typeof settings.model?.name === "string") defaultModel = settings.model.name;
  }

  if (process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY) {
    return { authStatus: "api_key", authHint: "环境变量 GEMINI_API_KEY / GOOGLE_API_KEY", defaultModel, configPaths };
  }
  const oauthPath = path.join(HOME, ".gemini", "oauth_creds.json");
  if (fs.existsSync(oauthPath)) {
    configPaths.push(oauthPath);
    return { authStatus: "logged_in", authHint: "Google 账号 OAuth 登录", defaultModel, configPaths };
  }
  const selectedType = settings?.security?.auth?.selectedType || settings?.selectedAuthType;
  if (selectedType === "oauth-personal") {
    return { authStatus: "logged_in", authHint: "Google 账号 OAuth 登录", defaultModel, configPaths };
  }
  if (selectedType === "gemini-api-key" || selectedType === "vertex-ai") {
    return { authStatus: "api_key", authHint: `认证方式：${selectedType}`, defaultModel, configPaths };
  }
  return {
    authStatus: configPaths.length > 0 ? "not_logged_in" : "unknown",
    authHint: configPaths.length > 0 ? "发现配置但未见登录凭据，请先运行 gemini 完成认证" : undefined,
    defaultModel,
    configPaths
  };
}

function probeGenericAuth(spec: AgentSpec): AuthProbe {
  const configPaths: string[] = [];
  const candidates: Record<string, string[]> = {
    "kimi-cli": [path.join(HOME, ".kimi", "config.json"), path.join(HOME, ".kimi", "settings.json")],
    "qwen-code": [path.join(HOME, ".qwen", "settings.json"), path.join(HOME, ".qwen", "oauth_creds.json")],
    aider: [path.join(HOME, ".aider.conf.yml")],
    opencode: [path.join(HOME, ".local", "share", "opencode", "auth.json"), path.join(HOME, ".config", "opencode", "opencode.json")]
  };
  for (const p of candidates[spec.kind] || []) {
    if (fs.existsSync(p)) configPaths.push(p);
  }
  if (spec.kind === "qwen-code" && fs.existsSync(path.join(HOME, ".qwen", "oauth_creds.json"))) {
    return { authStatus: "logged_in", authHint: "Qwen 账号 OAuth 登录", configPaths };
  }
  if (spec.kind === "opencode" && fs.existsSync(path.join(HOME, ".local", "share", "opencode", "auth.json"))) {
    return { authStatus: "logged_in", authHint: "OpenCode 已保存服务商凭据", configPaths };
  }
  if (process.env.ANTHROPIC_API_KEY || process.env.OPENAI_API_KEY) {
    return { authStatus: "api_key", authHint: "环境变量 API Key", configPaths };
  }
  return { authStatus: configPaths.length > 0 ? "unknown" : "unknown", configPaths };
}

async function probeOllama(): Promise<AuthProbe & { serviceModels?: string[] }> {
  try {
    const res = await fetch("http://127.0.0.1:11434/api/tags", { signal: AbortSignal.timeout(1500) });
    if (res.ok) {
      const data = (await res.json()) as { models?: { name: string }[] };
      const models = (data.models || []).map((m) => m.name);
      return {
        authStatus: "logged_in",
        authHint: `本地服务运行中（${models.length} 个模型）`,
        defaultModel: models[0],
        configPaths: [],
        serviceModels: models
      };
    }
  } catch {
    /* 服务未启动 */
  }
  return { authStatus: "unknown", configPaths: [] };
}

async function detectAgent(spec: AgentSpec, knownLogicalIds: Set<string>): Promise<LocalAgentInfo> {
  const binPath = findBinary(spec);
  const base: LocalAgentInfo = {
    kind: spec.kind,
    label: spec.label,
    installed: Boolean(binPath),
    binPath,
    authStatus: "unknown",
    configPaths: [],
    importable: spec.importable
  };

  const logicalId = `local-${spec.kind}`;
  if (knownLogicalIds.has(logicalId)) base.logicalModelId = logicalId;

  const [version, auth] = await Promise.all([
    binPath ? readVersion(binPath) : Promise.resolve(undefined),
    spec.kind === "claude-code"
      ? probeClaudeAuth()
      : spec.kind === "codex"
        ? Promise.resolve(probeCodexAuth())
        : spec.kind === "gemini-cli"
          ? Promise.resolve(probeGeminiAuth())
          : spec.kind === "ollama"
            ? probeOllama()
            : Promise.resolve(probeGenericAuth(spec))
  ]);

  if (version) base.version = version;
  base.authStatus = auth.authStatus;
  base.authHint = auth.authHint;
  base.defaultModel = auth.defaultModel;
  base.configPaths = auth.configPaths;

  // Ollama 服务在线即视为「已安装」（可能以服务方式运行，无 PATH 二进制）
  if (spec.kind === "ollama" && auth.authStatus === "logged_in") base.installed = true;
  if (spec.kind === "ollama" && binPath && auth.authStatus !== "logged_in") {
    base.authHint = "已安装但本地服务未启动（ollama serve）";
  }
  // 有配置/凭据但找不到二进制：保留 installed=false，前端提示「发现配置，未找到可执行文件」
  return base;
}

/** 全量扫描本机 Agent CLI；knownLogicalIds 用于标记已接入模型池的条目 */
export async function scanLocalAgents(knownLogicalIds: Iterable<string> = []): Promise<LocalScanResult> {
  const known = new Set(knownLogicalIds);
  const agents = await Promise.all(AGENT_SPECS.map((spec) => detectAgent(spec, known)));
  return {
    platform: process.platform,
    homeDir: HOME,
    scannedAt: Date.now(),
    agents
  };
}