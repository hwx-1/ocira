import path from "node:path";
import type { AgentSpec } from "./types.js";
import { HOME, appSupport, macAppPaths, winLocalAppPaths, desktopCodexPaths, orcaCodexRoot } from "./platform.js";

export const AGENT_SPECS: AgentSpec[] = [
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
    ]
  },
  {
    kind: "antigravity",
    label: "Antigravity（Google AI 编辑器）",
    category: "editor",
    // agy models 与实际对话共用同一个 CLI 和登录态。只装了桌面端时可沿用 agentapi 默认模型。
    binName: "agy",
    probeBinVersion: false,
    importMode: "local-cli",
    importHint: "通过 Antigravity CLI 读取当前账号模型，实际调用受账号额度限制",
    extraLocations: [
      path.join(HOME, ".gemini", "antigravity", "bin", "agy"),
      path.join(HOME, ".gemini", "bin", "agy"),
      ...macAppPaths("Antigravity.app").map((app) => path.join(app, "Contents", "Resources", "bin", "agy"))
    ],
    appLocations: [
      ...macAppPaths("Antigravity.app"),
      ...winLocalAppPaths("Programs\\Antigravity\\Antigravity.exe")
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
    extraLocations: [path.join(HOME, ".gemini", "bin", "gemini")]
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
    extraLocations: []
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
