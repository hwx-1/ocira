import type { BotMcpServerConfig, SaveBotMcpServerInput } from "./bots.js";

export const MCP_CATALOG_CATEGORIES = [
  "design",
  "engineering",
  "productivity",
  "cloud-data",
  "browser-search",
  "business-ai"
] as const;

export type McpCatalogCategory = (typeof MCP_CATALOG_CATEGORIES)[number];

export type McpCatalogAuthMode = "oauth" | "none" | "local" | "credentials";

/** Sandbox or network restrictions that block MCP connections at the engine level. */
export type McpBlocker = "read-only" | "offline";

/** Effective MCP blocker reported for a Bot, including role and model limits. */
export type BotMcpBlocker = McpBlocker | "expert" | "model";

export interface McpCredentialField {
  readonly key: string;
  readonly label: string;
  readonly labelZh: string;
  readonly placeholder?: string;
  readonly secret?: boolean;
}

export interface ExtensionConfigField {
  readonly key: string;
  readonly label: string;
  readonly labelZh: string;
  readonly type: "string" | "secret" | "boolean" | "select" | "directory" | "file";
  readonly required?: boolean;
  readonly defaultValue?: string | boolean;
  readonly placeholder?: string;
  readonly options?: readonly { value: string; label: string; labelZh?: string }[];
  /** Inject as an environment variable (stdio MCP / plugin). */
  readonly envKey?: string;
  /** Inject as a CLI flag (`--flag <value>`) when spawning stdio MCP. */
  readonly argFlag?: string;
  /** Append as a positional argument when spawning stdio MCP (e.g. filesystem allowed directory). */
  readonly argPosition?: "append";
  /** Inject as an HTTP header (remote HTTP MCP). */
  readonly headerName?: string;
}

export interface McpOAuthDeviceFlowConfig {
  readonly deviceAuthorizationEndpoint: string;
  readonly tokenEndpoint: string;
  readonly scope?: string;
  readonly clientIdEnvVar?: string;
  readonly defaultClientId?: string;
  readonly docsUrl?: string;
}

export interface McpAccountSummary {
  readonly id: string;
  readonly label: string;
  readonly identity?: string;
  readonly kind: "oauth" | "bearer";
  readonly expired?: boolean;
  readonly updatedAt: number;
}

export interface McpEndpointProbeResult {
  readonly url: string;
  readonly reachable: boolean;
  readonly transport: "streamable-http" | "sse" | "unknown";
  readonly authMode: "none" | "oauth-cimd" | "oauth-dcr" | "oauth-device" | "credentials";
  readonly authorizationServer?: string;
  readonly scopes?: readonly string[];
  readonly protocolVersion?: string;
  readonly toolCount?: number;
  readonly detail?: string;
}

export type McpOAuthBrokerProvider = "github" | "slack" | "asana" | "feishu" | "figma";
export type McpLocalAutoAuthSource =
  | "gh-cli"
  | "git-credential"
  | "env"
  | "dotenv"
  | "external-editor"
  | "workspace-default";

export interface MainstreamMcpEntry {
  readonly id: string;
  readonly brand: string;
  readonly name: string;
  readonly nameZh: string;
  readonly vendor: string;
  readonly category: McpCatalogCategory;
  readonly transport: "stdio" | "http";
  readonly command?: string;
  readonly args?: readonly string[];
  readonly url?: string;
  readonly authMode: McpCatalogAuthMode;
  /** Whether the server supports zero-config Dynamic Client Registration OAuth 2.1. */
  readonly oauthDcr?: boolean;
  /** Whether the server supports MCP 2025-11 Client ID Metadata Document (CIMD). */
  readonly cimdSupported?: boolean;
  /** Optional Ocira Cloud-Relay OAuth Broker provider for 1-click browser sign-in without manual tokens. */
  readonly oauthBrokerProvider?: McpOAuthBrokerProvider;
  /** Optional OAuth 2.0 Device Authorization Grant (RFC 8628) configuration. */
  readonly oauthDeviceFlow?: McpOAuthDeviceFlowConfig;
  /** Ambient local auto-auth sources checked automatically before prompting the user. */
  readonly localAutoAuth?: readonly McpLocalAutoAuthSource[];
  /** Environment variable names (and aliases) harvested automatically from shell/workspace .env on user connect. */
  readonly envAliases?: readonly string[];
  /** Auto-bind active Ocira workspace directory for directory-scoped presets (e.g. filesystem / git). */
  readonly autoDefaultWorkspace?: boolean;
  /** Whether the HTTP server accepts a Bearer Token / PAT in Ocira's local credential vault (fallback). */
  readonly supportsBearerToken?: boolean;
  /** Label hint for the Bearer Token input when supportsBearerToken is true. */
  readonly bearerHint?: string;
  readonly bearerHintZh?: string;
  /** Required or optional environment variables stored securely in Ocira's 0o600 vault. */
  readonly envFields?: readonly McpCredentialField[];
  /** Declarative structured parameters (directories, flags, secrets) rendered automatically by UI. */
  readonly configFields?: readonly ExtensionConfigField[];
  readonly autoGrantable: boolean;
  readonly featured?: boolean;
  readonly npmPackage?: string;
  readonly docsUrl: string;
  readonly description: string;
  readonly descriptionZh: string;
  readonly grantSummary: string;
  readonly setupHint: string;
  readonly setupHintZh: string;
  readonly keywords: readonly string[];
  readonly matchHosts?: readonly string[];
  readonly matchPatterns?: readonly string[];
}

export interface McpAuthStatusView {
  readonly hasOAuthToken: boolean;
  readonly oauthExpired: boolean;
  readonly hasBearerToken: boolean;
  readonly bearerHint: string | null;
  readonly hasClientId: boolean;
  readonly envKeys: readonly string[];
  readonly headerKeys?: readonly string[];
  readonly configKeys?: readonly string[];
  readonly accounts?: readonly McpAccountSummary[];
  readonly activeAccountId?: string | null;
  readonly updatedAt?: number;
}

export interface UserMcpRuntimeStatus {
  readonly state: "connected" | "connecting" | "error" | "idle";
  readonly toolCount?: number;
  readonly tools?: readonly string[];
  readonly lastError?: string;
  readonly updatedAt: number;
}

export interface UserMcpConnectResult {
  readonly server: BotMcpServerConfig;
  readonly connected: boolean;
  readonly needsCredentials?: boolean;
  readonly needsConfig?: boolean;
  readonly autoAuthSource?: string;
  readonly autoAuthLabel?: string;
  readonly presetId?: string;
  readonly count?: number;
  readonly tools?: readonly string[];
  readonly status?: UserMcpRuntimeStatus;
  readonly auth?: McpAuthStatusView;
}

function nativeOAuthHttp(
  entry: Omit<
    MainstreamMcpEntry,
    "transport" | "authMode" | "oauthDcr" | "autoGrantable" | "setupHint" | "setupHintZh"
  > & {
    readonly url: string;
    readonly setupHint?: string;
    readonly setupHintZh?: string;
  }
): MainstreamMcpEntry {
  const { setupHint, setupHintZh, ...rest } = entry;
  return {
    ...rest,
    transport: "http",
    authMode: "oauth",
    oauthDcr: true,
    supportsBearerToken: true,
    autoGrantable: true,
    setupHint:
      setupHint ??
      "Native Ocira Streamable HTTP + OAuth 2.1 (PKCE). Click Authorize / Test to sign in via your browser — zero npx required; tokens are stored locally with 0600 permissions and refresh automatically.",
    setupHintZh:
      setupHintZh ??
      "采用 Ocira 原生 Streamable HTTP + OAuth 2.1（PKCE）直连，无需本机安装 npx。点击「授权并测试」将自动唤起系统浏览器登录，Token 仅存本机 0600 凭证库并自动续期。"
  };
}

export const MAINSTREAM_MCP_CATALOG: readonly MainstreamMcpEntry[] = [
  // ─── Design & Creative ────────────────────────────────────────────────────
  nativeOAuthHttp({
    id: "figma-remote",
    brand: "figma",
    name: "Figma",
    nameZh: "Figma",
    vendor: "Figma",
    category: "design",
    url: "https://mcp.figma.com/mcp",
    oauthBrokerProvider: "figma",
    localAutoAuth: ["env", "dotenv", "external-editor"],
    envAliases: ["FIGMA_ACCESS_TOKEN", "FIGMA_TOKEN", "FIGMA_API_KEY"],
    featured: true,
    docsUrl: "https://developers.figma.com/docs/figma-mcp-server/",
    description: "Read design context, variables, screenshots and write canvas nodes via use_figma.",
    descriptionZh: "读取设计稿、变量与截图，并支持 use_figma 直接写入画布与设计规范。",
    grantSummary: "自动配置并连接 Figma 官方远程 MCP（支持 use_figma 写入画布，首次将自动唤起浏览器完成 Figma OAuth 授权）",
    setupHint:
      "Native OAuth 2.1 Streamable HTTP connection to Figma (auto-reuses FIGMA_ACCESS_TOKEN / external editor credentials or Ocira OAuth Broker when configured; Figma Desktop http://127.0.0.1:3845/mcp is also available for local zero-auth read-only access).",
    setupHintZh:
      "通过 Ocira 原生 OAuth 2.1 / 云端 OAuth Broker 直连 Figma 官方远程 MCP，并自动复用本机 FIGMA_ACCESS_TOKEN 或外部编辑器凭证；仅读取本地画布也可一键切换「Figma 桌面端 (http://127.0.0.1:3845/mcp)」免密连接。",
    keywords: ["figma", "design", "ui", "ux", "canvas", "tokens", "设计稿", "画布"],
    matchHosts: ["mcp.figma.com"]
  }),
  {
    id: "figma-desktop",
    brand: "figma",
    name: "Figma Desktop",
    nameZh: "Figma 桌面端",
    vendor: "Figma",
    category: "design",
    transport: "http",
    url: "http://127.0.0.1:3845/mcp",
    authMode: "local",
    autoGrantable: true,
    docsUrl: "https://developers.figma.com/docs/figma-mcp-server/local-server-installation/",
    description: "Connect to the local Figma desktop MCP server for read-only inspection of selected frames.",
    descriptionZh: "连接本机 Figma 桌面客户端内置 MCP 服务（只读读取当前选区与组件上下文）。",
    grantSummary: "自动配置并连接 Figma 桌面端 MCP（只读，需要本机 Figma 已开启桌面服务）",
    setupHint: "Requires the Figma desktop app running locally with Dev Mode MCP server enabled (read-only).",
    setupHintZh: "使用 Streamable HTTP 直连本机 Figma 桌面端（只读，不支持写入画布，需先在 Figma 桌面端开启 MCP 服务）。",
    keywords: ["figma", "figma-desktop", "design", "local", "桌面端"],
    matchHosts: ["127.0.0.1:3845", "localhost:3845"]
  },
  nativeOAuthHttp({
    id: "canva",
    brand: "canva",
    name: "Canva",
    nameZh: "Canva 可画",
    vendor: "Canva",
    category: "design",
    url: "https://mcp.canva.com/mcp",
    docsUrl: "https://www.canva.dev/docs/connect/",
    description: "Search, create, review, resize and export Canva designs and brand assets.",
    descriptionZh: "检索、创建、审阅、调整尺寸与导出 Canva 设计稿及品牌素材。",
    grantSummary: "自动配置并连接 Canva 官方远程 MCP（首次将自动唤起浏览器完成 Canva OAuth 授权）",
    keywords: ["canva", "design", "poster", "slides", "可画", "海报"],
    matchHosts: ["mcp.canva.com"]
  }),

  // ─── Code & Engineering ───────────────────────────────────────────────────
  {
    id: "github",
    brand: "github",
    name: "GitHub",
    nameZh: "GitHub",
    vendor: "GitHub",
    category: "engineering",
    transport: "http",
    url: "https://api.githubcopilot.com/mcp/",
    authMode: "oauth",
    oauthDcr: false,
    oauthBrokerProvider: "github",
    oauthDeviceFlow: {
      deviceAuthorizationEndpoint: "https://github.com/login/device/code",
      tokenEndpoint: "https://github.com/login/oauth/access_token",
      scope: "repo read:org read:user workflow",
      clientIdEnvVar: "OCIRA_GITHUB_OAUTH_CLIENT_ID",
      docsUrl: "https://github.com/settings/tokens"
    },
    localAutoAuth: ["gh-cli", "git-credential", "env", "dotenv", "external-editor"],
    envAliases: ["GITHUB_PERSONAL_ACCESS_TOKEN", "GITHUB_TOKEN", "GH_TOKEN", "GITHUB_PAT"],
    supportsBearerToken: true,
    bearerHint: "Manual fallback token (optional)",
    bearerHintZh: "高级备选：手动令牌（通常无需填写）",
    autoGrantable: true,
    featured: true,
    docsUrl: "https://github.com/github/github-mcp-server",
    description: "Inspect repositories, pull requests, issues, code search and GitHub Actions workflows.",
    descriptionZh: "原生直连 GitHub 官方远程 MCP，查询仓库代码、Pull Request、Issues 与 GitHub Actions 日志。",
    grantSummary: "自动配置并连接 GitHub 官方远程 MCP（自动复用本机 Git/gh 授权或一键浏览器 OAuth 登录，免手动填 PAT）",
    setupHint:
      "Fully automated auth: Ocira automatically reuses your local Git Keychain / gh CLI / editor credentials, or launches 1-click GitHub browser sign-in — no manual PAT required.",
    setupHintZh:
      "全自动授权：点击连接后自动复用本机系统钥匙串 Git 凭证、gh CLI、环境变量或其他 AI 编辑器授权；若无本地登录态则自动唤起浏览器完成一键 GitHub OAuth 授权，无需手动填写 PAT。",
    keywords: ["github", "git", "pr", "pull request", "issue", "actions", "repo"],
    matchHosts: ["api.githubcopilot.com"]
  },
  nativeOAuthHttp({
    id: "linear",
    brand: "linear",
    name: "Linear",
    nameZh: "Linear",
    vendor: "Linear",
    category: "engineering",
    url: "https://mcp.linear.app/mcp",
    featured: true,
    docsUrl: "https://linear.app/docs/mcp",
    description: "Manage Linear issues, projects, cycles, comments and engineering roadmaps.",
    descriptionZh: "读取与创建 Linear Issue、项目、迭代周期与需求评论。",
    grantSummary: "自动配置并连接 Linear 官方远程 MCP（首次将自动唤起浏览器完成 Linear OAuth 授权）",
    keywords: ["linear", "issue", "ticket", "sprint", "cycle", "roadmap"],
    matchHosts: ["mcp.linear.app"]
  }),
  nativeOAuthHttp({
    id: "atlassian",
    brand: "atlassian",
    name: "Atlassian",
    nameZh: "Atlassian (Jira & Confluence)",
    vendor: "Atlassian",
    category: "engineering",
    url: "https://mcp.atlassian.com/v2/mcp",
    featured: true,
    docsUrl: "https://www.atlassian.com/platform/remote-mcp-server",
    description: "Search and update Jira issues and Confluence pages with official Atlassian OAuth.",
    descriptionZh: "连接 Jira 工单与 Confluence 知识库，支持检索、总结与更新事项。",
    grantSummary: "自动配置并连接 Atlassian 官方远程 MCP（支持 Jira 与 Confluence，首次将唤起浏览器登录）",
    keywords: ["atlassian", "jira", "confluence", "ticket", "wiki", "工单"],
    matchHosts: ["mcp.atlassian.com"]
  }),
  nativeOAuthHttp({
    id: "sentry",
    brand: "sentry",
    name: "Sentry",
    nameZh: "Sentry",
    vendor: "Sentry",
    category: "engineering",
    url: "https://mcp.sentry.dev/mcp",
    docsUrl: "https://docs.sentry.io/product/sentry-mcp/",
    description: "Inspect production exceptions, stack traces, releases and Seer root-cause analysis.",
    descriptionZh: "排查线上异常、调用栈、发布版本与错误聚合上下文。",
    grantSummary: "自动配置并连接 Sentry 官方远程 MCP（首次将自动唤起浏览器完成 Sentry OAuth 授权）",
    keywords: ["sentry", "error", "crash", "trace", "monitoring", "报错", "监控"],
    matchHosts: ["mcp.sentry.dev"]
  }),
  {
    id: "context7",
    brand: "context7",
    name: "Context7",
    nameZh: "Context7 文档检索",
    vendor: "Upstash",
    category: "engineering",
    transport: "http",
    url: "https://mcp.context7.com/mcp",
    authMode: "none",
    autoGrantable: true,
    featured: true,
    npmPackage: "@upstash/context7-mcp",
    docsUrl: "https://context7.com/",
    description: "Fetch up-to-date, version-specific documentation and code examples for libraries and SDKs.",
    descriptionZh: "实时获取最新版本的开源库、框架与 SDK 官方文档及代码示例（免密直连）。",
    grantSummary: "自动配置并连接 Context7 远程 MCP（免登录直连，实时拉取最新技术文档）",
    setupHint: "Direct Streamable HTTP endpoint with zero authentication required. Also available as a managed npm package.",
    setupHintZh: "使用 Streamable HTTP 免密直连，无需 API Key；也可通过受管 npm 安装本地版本。",
    keywords: ["context7", "docs", "documentation", "sdk", "library", "upstash", "文档"],
    matchHosts: ["mcp.context7.com"],
    matchPatterns: ["context7"]
  },
  {
    id: "deepwiki",
    brand: "deepwiki",
    name: "DeepWiki",
    nameZh: "DeepWiki 仓库百科",
    vendor: "Devin / Cognition",
    category: "engineering",
    transport: "http",
    url: "https://mcp.deepwiki.com/mcp",
    authMode: "none",
    autoGrantable: true,
    featured: true,
    docsUrl: "https://docs.devin.ai/work-with-devin/deepwiki-mcp",
    description: "Query architecture diagrams, documentation and deep codebase Q&A for public GitHub repositories.",
    descriptionZh: "查询公开 GitHub 仓库的架构文档、模块说明与代码库问答（免密直连）。",
    grantSummary: "自动配置并连接 DeepWiki 远程 MCP（免登录直连，查询开源仓库架构文档）",
    setupHint: "Public Streamable HTTP MCP server for any indexed GitHub repository — no account needed.",
    setupHintZh: "公共 Streamable HTTP 端点，免登录即可查询主流开源仓库架构与原理。",
    keywords: ["deepwiki", "devin", "repo", "architecture", "wiki", "开源仓库"],
    matchHosts: ["mcp.deepwiki.com"]
  },
  {
    id: "microsoft-learn",
    brand: "microsoft",
    name: "Microsoft Learn",
    nameZh: "Microsoft Learn",
    vendor: "Microsoft",
    category: "engineering",
    transport: "http",
    url: "https://learn.microsoft.com/api/mcp",
    authMode: "none",
    autoGrantable: true,
    docsUrl: "https://learn.microsoft.com/",
    description: "Search official Microsoft, Azure, TypeScript, .NET and Windows technical documentation.",
    descriptionZh: "检索微软官方 Azure、.NET、Windows、VS Code 等技术文档与代码示例（免密直连）。",
    grantSummary: "自动配置并连接 Microsoft Learn 官方远程 MCP（免登录直连微软官方文档）",
    setupHint: "Official Microsoft Streamable HTTP endpoint — no authentication required.",
    setupHintZh: "微软官方 Streamable HTTP 端点，免密直连。",
    keywords: ["microsoft", "azure", "dotnet", "windows", "learn", "微软文档"],
    matchHosts: ["learn.microsoft.com"]
  },
  {
    id: "git",
    brand: "git",
    name: "Git",
    nameZh: "Git 仓库工具",
    vendor: "Anthropic / MCP",
    category: "engineering",
    transport: "stdio",
    command: "uvx",
    args: ["mcp-server-git"],
    authMode: "local",
    autoGrantable: true,
    configFields: [
      {
        key: "repository",
        label: "Git repository path (optional)",
        labelZh: "限定 Git 仓库目录（可选）",
        type: "directory",
        argFlag: "--repository",
        placeholder: "/path/to/repo"
      }
    ],
    docsUrl: "https://github.com/modelcontextprotocol/servers/tree/main/src/git",
    description: "Official MCP reference server to read, search and inspect local Git repositories.",
    descriptionZh: "MCP 官方参考实现，用于读取、检索与分析本机 Git 仓库历史和差异。",
    grantSummary: "自动配置并连接官方 Git MCP（需本机已安装 uv / uvx）",
    setupHint: "Runs locally via uvx mcp-server-git after your approval. Optionally append --repository /path/to/repo.",
    setupHintZh: "经你审批后通过本机 uvx 启动官方 Git MCP，可在参数后追加 --repository <仓库路径> 限定仓库。",
    keywords: ["git", "commit", "diff", "branch", "repository", "仓库"],
    matchPatterns: ["mcp-server-git"]
  },

  // ─── Productivity & Collaboration ─────────────────────────────────────────
  nativeOAuthHttp({
    id: "notion",
    brand: "notion",
    name: "Notion",
    nameZh: "Notion",
    vendor: "Notion",
    category: "productivity",
    url: "https://mcp.notion.com/mcp",
    featured: true,
    docsUrl: "https://developers.notion.com/docs/mcp",
    description: "Search pages, query databases, draft specs and update Notion workspaces.",
    descriptionZh: "检索 Notion 页面与数据库、起草 PRD 规格文档并同步团队知识库。",
    grantSummary: "自动配置并连接 Notion 官方远程 MCP（首次将自动唤起浏览器完成 Notion OAuth 授权）",
    keywords: ["notion", "wiki", "docs", "notes", "database", "prd", "笔记", "知识库"],
    matchHosts: ["mcp.notion.com"]
  }),
  {
    id: "slack",
    brand: "slack",
    name: "Slack",
    nameZh: "Slack",
    vendor: "Slack",
    category: "productivity",
    transport: "http",
    url: "https://mcp.slack.com/mcp",
    authMode: "oauth",
    oauthDcr: false,
    oauthBrokerProvider: "slack",
    localAutoAuth: ["env", "dotenv", "external-editor"],
    envAliases: ["SLACK_USER_TOKEN", "SLACK_BOT_TOKEN", "SLACK_MCP_TOKEN", "SLACK_TOKEN"],
    supportsBearerToken: true,
    bearerHint: "Manual fallback token (optional)",
    bearerHintZh: "高级备选：手动令牌（通常无需填写）",
    autoGrantable: true,
    featured: true,
    docsUrl: "https://docs.slack.dev/ai/mcp-server",
    description: "Search Slack channels, summarize threads, read canvases and post updates.",
    descriptionZh: "原生直连 Slack 官方远程 MCP，检索频道消息线程、整理讨论摘要与同步进展。",
    grantSummary: "自动配置并连接 Slack 官方远程 MCP（自动检测本机凭证或一键浏览器 Slack OAuth 授权）",
    setupHint:
      "Fully automated auth: Ocira auto-detects local Slack credentials or launches 1-click browser Slack OAuth sign-in into your 0600 local vault.",
    setupHintZh:
      "全自动授权：自动复用本机环境/编辑器凭证或自动唤起浏览器完成一键 Slack OAuth 授权，令牌仅存本机 0600 凭证库。",
    keywords: ["slack", "chat", "channel", "message", "workspace", "沟通"],
    matchHosts: ["mcp.slack.com"]
  },
  {
    id: "feishu",
    brand: "feishu",
    name: "Feishu / Lark",
    nameZh: "飞书 / Lark",
    vendor: "飞书开放平台",
    category: "productivity",
    transport: "stdio",
    command: "npx",
    args: ["-y", "@larksuiteoapi/lark-mcp", "mcp"],
    authMode: "credentials",
    oauthBrokerProvider: "feishu",
    localAutoAuth: ["env", "dotenv", "external-editor"],
    envAliases: ["APP_ID", "APP_SECRET", "FEISHU_APP_ID", "FEISHU_APP_SECRET", "LARK_APP_ID", "LARK_APP_SECRET"],
    envFields: [
      { key: "APP_ID", label: "Feishu App ID", labelZh: "飞书 App ID", placeholder: "cli_xxx", secret: false },
      { key: "APP_SECRET", label: "Feishu App Secret", labelZh: "飞书 App Secret", placeholder: "App Secret", secret: true }
    ],
    autoGrantable: false,
    featured: true,
    npmPackage: "@larksuiteoapi/lark-mcp",
    docsUrl: "https://github.com/larksuite/lark-openapi-mcp",
    description: "Official Feishu / Lark MCP for Docs, Bitable, Messages, Calendar and Contacts.",
    descriptionZh: "飞书官方 OpenAPI MCP，支持云文档、多维表格、群消息、日程与通讯录协作。",
    grantSummary: "配置飞书官方 MCP（自动检测本机/工作区 .env 与其他编辑器凭证，或一键授权）",
    setupHint:
      "Ocira automatically detects Feishu/Lark credentials from your environment, workspace .env, other AI editors, or 1-click OAuth before falling back to manual entry.",
    setupHintZh:
      "自动检测本机环境变量、工作区 .env 与其他 AI 编辑器的飞书配置，或一键浏览器授权；凭证仅存本机 0600 凭证库。",
    keywords: ["feishu", "lark", "飞书", "多维表格", "云文档", "bitable"],
    matchPatterns: ["lark-mcp", "larksuiteoapi"]
  },
  {
    id: "asana",
    brand: "asana",
    name: "Asana",
    nameZh: "Asana",
    vendor: "Asana",
    category: "productivity",
    transport: "http",
    url: "https://mcp.asana.com/v2/mcp",
    authMode: "oauth",
    oauthDcr: false,
    oauthBrokerProvider: "asana",
    localAutoAuth: ["env", "dotenv", "external-editor"],
    envAliases: ["ASANA_ACCESS_TOKEN", "ASANA_PAT", "ASANA_TOKEN"],
    supportsBearerToken: true,
    bearerHint: "Manual fallback token (optional)",
    bearerHintZh: "高级备选：手动令牌（通常无需填写）",
    autoGrantable: true,
    docsUrl: "https://developers.asana.com/docs/using-asanas-model-control-protocol-mcp-server",
    description: "Query Asana Work Graph projects, tasks, timelines and status updates.",
    descriptionZh: "连接 Asana 项目与任务视图，查询进度、创建事项与同步里程碑。",
    grantSummary: "自动配置并连接 Asana 官方远程 MCP（自动检测本机凭证或一键浏览器 Asana OAuth 授权）",
    setupHint:
      "Fully automated auth: auto-detects local Asana credentials or launches 1-click Asana OAuth browser sign-in.",
    setupHintZh:
      "全自动授权：自动复用本机/编辑器凭证或一键唤起浏览器完成 Asana OAuth 授权。",
    keywords: ["asana", "project", "task", "milestone", "项目协作"],
    matchHosts: ["mcp.asana.com"]
  },
  nativeOAuthHttp({
    id: "zapier",
    brand: "zapier",
    name: "Zapier",
    nameZh: "Zapier 自动化",
    vendor: "Zapier",
    category: "productivity",
    url: "https://mcp.zapier.com/api/mcp/mcp",
    docsUrl: "https://zapier.com/mcp",
    description: "Trigger automated workflows across 8,000+ SaaS apps directly from Ocira.",
    descriptionZh: "打通 8,000+ SaaS 应用的自动化工作流触发与跨系统同步。",
    grantSummary: "自动配置并连接 Zapier 官方远程 MCP（首次将自动唤起浏览器完成 Zapier OAuth 授权）",
    keywords: ["zapier", "automation", "workflow", "saas", "自动化"],
    matchHosts: ["mcp.zapier.com"]
  }),

  // ─── Cloud & Database ─────────────────────────────────────────────────────
  nativeOAuthHttp({
    id: "supabase",
    brand: "supabase",
    name: "Supabase",
    nameZh: "Supabase",
    vendor: "Supabase",
    category: "cloud-data",
    url: "https://mcp.supabase.com/mcp",
    featured: true,
    docsUrl: "https://supabase.com/docs/guides/getting-started/mcp",
    description: "Manage Supabase Postgres tables, SQL queries, migrations, Edge Functions and logs.",
    descriptionZh: "管理 Supabase 数据库表结构、SQL 查询、迁移脚本、Edge Functions 与日志。",
    grantSummary: "自动配置并连接 Supabase 官方远程 MCP（首次将自动唤起浏览器完成 Supabase OAuth 授权）",
    keywords: ["supabase", "postgres", "database", "auth", "storage", "数据库"],
    matchHosts: ["mcp.supabase.com"]
  }),
  nativeOAuthHttp({
    id: "cloudflare",
    brand: "cloudflare",
    name: "Cloudflare",
    nameZh: "Cloudflare",
    vendor: "Cloudflare",
    category: "cloud-data",
    url: "https://mcp.cloudflare.com/mcp",
    featured: true,
    docsUrl: "https://developers.cloudflare.com/agents/model-context-protocol/mcp-servers-for-cloudflare/",
    description: "Operate Cloudflare Workers, D1 databases, R2 storage, KV, DNS and platform docs.",
    descriptionZh: "管理 Cloudflare Workers、D1 数据库、R2 存储、KV、DNS 与平台诊断。",
    grantSummary: "自动配置并连接 Cloudflare 官方远程 MCP（首次将自动唤起浏览器完成 Cloudflare OAuth 授权）",
    keywords: ["cloudflare", "workers", "r2", "d1", "kv", "dns", "cdn"],
    matchHosts: ["mcp.cloudflare.com", "docs.mcp.cloudflare.com"]
  }),
  nativeOAuthHttp({
    id: "vercel",
    brand: "vercel",
    name: "Vercel",
    nameZh: "Vercel",
    vendor: "Vercel",
    category: "cloud-data",
    url: "https://mcp.vercel.com",
    featured: true,
    docsUrl: "https://vercel.com/docs/mcp/vercel-mcp",
    description: "Inspect Vercel deployments, build logs, projects, domains and Next.js docs.",
    descriptionZh: "查询 Vercel 部署状态、构建日志、项目域名与线上诊断信息。",
    grantSummary: "自动配置并连接 Vercel 官方远程 MCP（首次将自动唤起浏览器完成 Vercel OAuth 授权）",
    keywords: ["vercel", "deploy", "nextjs", "preview", "deployment", "部署"],
    matchHosts: ["mcp.vercel.com"]
  }),
  nativeOAuthHttp({
    id: "neon",
    brand: "neon",
    name: "Neon",
    nameZh: "Neon Postgres",
    vendor: "Neon",
    category: "cloud-data",
    url: "https://mcp.neon.tech/mcp",
    docsUrl: "https://neon.com/docs/ai/neon-mcp-server",
    description: "Manage Neon serverless Postgres databases, branches, schemas and SQL queries.",
    descriptionZh: "管理 Neon Serverless Postgres 数据库、分支环境、表结构与 SQL 调试。",
    grantSummary: "自动配置并连接 Neon 官方远程 MCP（首次将自动唤起浏览器完成 Neon OAuth 授权）",
    keywords: ["neon", "postgres", "postgresql", "serverless", "sql", "database"],
    matchHosts: ["mcp.neon.tech"]
  }),
  {
    id: "postgres",
    brand: "postgres",
    name: "PostgreSQL",
    nameZh: "PostgreSQL 数据库",
    vendor: "Anthropic / MCP",
    category: "cloud-data",
    transport: "stdio",
    command: "npx",
    args: ["-y", "@modelcontextprotocol/server-postgres"],
    authMode: "credentials",
    localAutoAuth: ["env", "dotenv", "external-editor"],
    envAliases: ["POSTGRES_URL", "DATABASE_URL", "POSTGRESQL_URL", "PG_CONNECTION_STRING"],
    envFields: [
      { key: "POSTGRES_URL", label: "PostgreSQL URL (optional)", labelZh: "PostgreSQL 连接串（自动从工作区 .env 检测）", placeholder: "postgresql://localhost:5432/mydb", secret: true }
    ],
    autoGrantable: false,
    npmPackage: "@modelcontextprotocol/server-postgres",
    docsUrl: "https://github.com/modelcontextprotocol/servers-archived/tree/main/src/postgres",
    description: "Inspect database schemas and execute read-only SQL queries against PostgreSQL.",
    descriptionZh: "连接本机或内网 PostgreSQL 数据库，查看表结构并执行只读 SQL 查询。",
    grantSummary: "配置 PostgreSQL MCP（自动检测工作区 .env / DATABASE_URL 与外部编辑器配置）",
    setupHint: "Automatically detects DATABASE_URL / POSTGRES_URL from your environment, active project .env, or other AI editors.",
    setupHintZh: "自动从环境变量、当前项目 .env 或其他 AI 编辑器检测 DATABASE_URL / POSTGRES_URL，无需手动复制粘贴。",
    keywords: ["postgres", "postgresql", "pg", "sql", "database", "数据库"],
    matchPatterns: ["server-postgres", "postgres-mcp"]
  },
  {
    id: "mongodb",
    brand: "mongodb",
    name: "MongoDB",
    nameZh: "MongoDB",
    vendor: "MongoDB",
    category: "cloud-data",
    transport: "stdio",
    command: "npx",
    args: ["-y", "mongodb-mcp-server@latest"],
    authMode: "credentials",
    localAutoAuth: ["env", "dotenv", "external-editor"],
    envAliases: ["MDB_MCP_CONNECTION_STRING", "MONGODB_URI", "MONGO_URL"],
    envFields: [
      { key: "MDB_MCP_CONNECTION_STRING", label: "MongoDB Connection String", labelZh: "MongoDB 连接串（自动从 .env 检测）", placeholder: "mongodb://127.0.0.1:27017", secret: true }
    ],
    autoGrantable: false,
    npmPackage: "mongodb-mcp-server",
    docsUrl: "https://www.mongodb.com/docs/mcp-server/",
    description: "Official MongoDB MCP server for Atlas clusters, collections, schemas and aggregations.",
    descriptionZh: "MongoDB 官方 MCP，支持集合检索、Schema 推断、聚合查询与 Atlas 集群管理。",
    grantSummary: "配置 MongoDB 官方 MCP（自动检测工作区 .env / MONGODB_URI 与外部编辑器配置）",
    setupHint: "Automatically detects MONGODB_URI / MDB_MCP_CONNECTION_STRING from your environment, active project .env, or other AI editors.",
    setupHintZh: "自动从环境变量、当前项目 .env 或其他 AI 编辑器检测 MongoDB 连接串并安全写入本机 0600 凭证库。",
    keywords: ["mongodb", "mongo", "atlas", "nosql", "database", "文档数据库"],
    matchPatterns: ["mongodb-mcp-server"]
  },

  // ─── Browser, Search & Location ───────────────────────────────────────────
  {
    id: "playwright",
    brand: "playwright",
    name: "Playwright",
    nameZh: "Playwright 浏览器",
    vendor: "Microsoft",
    category: "browser-search",
    transport: "stdio",
    command: "npx",
    args: ["-y", "@playwright/mcp@latest"],
    authMode: "local",
    autoGrantable: true,
    featured: true,
    npmPackage: "@playwright/mcp",
    docsUrl: "https://github.com/microsoft/playwright-mcp",
    description: "Official Microsoft Playwright MCP for structured browser automation, testing and snapshots.",
    descriptionZh: "微软官方 Playwright MCP，基于无障碍树进行精准网页自动化、交互测试与截图。",
    grantSummary: "自动配置并连接微软官方 Playwright MCP（经审批后本机启动，首次运行将按需拉取包）",
    setupHint: "Runs locally via @playwright/mcp after approval. Works with Chromium/Chrome for automated UI verification.",
    setupHintZh: "经审批后通过微软官方 @playwright/mcp 本机运行，适合端到端验证、网页抓取与界面走查。",
    keywords: ["playwright", "browser", "e2e", "web", "automation", "浏览器", "自动化测试"],
    matchPatterns: ["@playwright/mcp", "playwright-mcp"]
  },
  {
    id: "chrome-devtools",
    brand: "chrome",
    name: "Chrome DevTools",
    nameZh: "Chrome DevTools",
    vendor: "Google Chrome",
    category: "browser-search",
    transport: "stdio",
    command: "npx",
    args: ["-y", "chrome-devtools-mcp@latest"],
    authMode: "local",
    autoGrantable: true,
    featured: true,
    npmPackage: "chrome-devtools-mcp",
    docsUrl: "https://github.com/ChromeDevTools/chrome-devtools-mcp",
    description: "Official Chrome DevTools MCP for console logs, network inspection, DOM and performance traces.",
    descriptionZh: "Google Chrome 官方 DevTools MCP，支持控制台日志、网络抓包、性能 Trace 与真机调试。",
    grantSummary: "自动配置并连接 Google 官方 Chrome DevTools MCP（经审批后本机连接 Chrome 进行调试与性能分析）",
    setupHint: "Official Google Chrome DevTools MCP. Ideal for debugging live web apps, network calls and Core Web Vitals.",
    setupHintZh: "Google 官方出品，经审批启动后可直接排查浏览器控制台报错、接口请求与页面性能瓶颈。",
    keywords: ["chrome", "devtools", "performance", "console", "network", "调试", "抓包"],
    matchPatterns: ["chrome-devtools-mcp"]
  },
  {
    id: "exa",
    brand: "exa",
    name: "Exa Search",
    nameZh: "Exa AI 搜索",
    vendor: "Exa",
    category: "browser-search",
    transport: "http",
    url: "https://mcp.exa.ai/mcp",
    authMode: "none",
    autoGrantable: true,
    docsUrl: "https://docs.exa.ai/reference/exa-mcp",
    description: "AI-native semantic web search, code context lookup and real-time research via Streamable HTTP.",
    descriptionZh: "面向 AI Agent 的语义联网搜索、代码上下文检索与实时调研（Streamable HTTP）。",
    grantSummary: "自动配置并连接 Exa 官方远程 MCP（免本地安装，提供 AI 语义联网检索）",
    setupHint: "Direct Streamable HTTP endpoint hosted by Exa for fast web and code search.",
    setupHintZh: "Exa 官方托管的 Streamable HTTP 端点，开箱即用，零本地依赖。",
    keywords: ["exa", "search", "web", "research", "semantic", "搜索", "调研"],
    matchHosts: ["mcp.exa.ai"]
  },
  {
    id: "firecrawl",
    brand: "firecrawl",
    name: "Firecrawl",
    nameZh: "Firecrawl 网页抓取",
    vendor: "Firecrawl",
    category: "browser-search",
    transport: "stdio",
    command: "npx",
    args: ["-y", "firecrawl-mcp@latest"],
    authMode: "credentials",
    localAutoAuth: ["env", "dotenv", "external-editor"],
    envAliases: ["FIRECRAWL_API_KEY"],
    envFields: [
      { key: "FIRECRAWL_API_KEY", label: "Firecrawl API Key", labelZh: "Firecrawl API Key", placeholder: "fc-...", secret: true }
    ],
    autoGrantable: false,
    npmPackage: "firecrawl-mcp",
    docsUrl: "https://docs.firecrawl.dev/mcp-server",
    description: "Scrape, crawl, map sitemaps and extract structured Markdown/JSON from any website.",
    descriptionZh: "网页抓取、整站爬取、站点地图解析与结构化 Markdown/JSON 内容抽取。",
    grantSummary: "配置 Firecrawl 官方 MCP（自动检测环境变量、.env 或其他编辑器凭证）",
    setupHint: "Auto-detects FIRECRAWL_API_KEY from environment, active workspace .env, or external AI editors.",
    setupHintZh: "自动从环境变量、当前工作区 .env 或其他 AI 编辑器检测 FIRECRAWL_API_KEY 并存入本机 0600 凭证库。",
    keywords: ["firecrawl", "scrape", "crawl", "extract", "markdown", "爬虫", "抓取"],
    matchPatterns: ["firecrawl-mcp"]
  },
  {
    id: "tavily",
    brand: "tavily",
    name: "Tavily",
    nameZh: "Tavily 实时搜索",
    vendor: "Tavily",
    category: "browser-search",
    transport: "stdio",
    command: "npx",
    args: ["-y", "tavily-mcp@latest"],
    authMode: "credentials",
    localAutoAuth: ["env", "dotenv", "external-editor"],
    envAliases: ["TAVILY_API_KEY"],
    envFields: [
      { key: "TAVILY_API_KEY", label: "Tavily API Key", labelZh: "Tavily API Key", placeholder: "tvly-...", secret: true }
    ],
    autoGrantable: false,
    npmPackage: "tavily-mcp",
    docsUrl: "https://docs.tavily.com/documentation/mcp",
    description: "Real-time AI web search, multi-source research and web content extraction.",
    descriptionZh: "专为 AI 调研优化的实时联网搜索、多源事实汇总与网页正文提取。",
    grantSummary: "配置 Tavily 官方 MCP（自动检测环境变量、.env 或其他编辑器凭证）",
    setupHint: "Auto-detects TAVILY_API_KEY from environment, active workspace .env, or external AI editors.",
    setupHintZh: "自动从环境变量、当前工作区 .env 或其他 AI 编辑器检测 TAVILY_API_KEY 并存入本机 0600 凭证库。",
    keywords: ["tavily", "search", "research", "extract", "联网搜索"],
    matchPatterns: ["tavily-mcp"]
  },
  {
    id: "brave-search",
    brand: "brave",
    name: "Brave Search",
    nameZh: "Brave 搜索",
    vendor: "Brave",
    category: "browser-search",
    transport: "stdio",
    command: "npx",
    args: ["-y", "@brave/brave-search-mcp-server"],
    authMode: "credentials",
    localAutoAuth: ["env", "dotenv", "external-editor"],
    envAliases: ["BRAVE_API_KEY"],
    envFields: [
      { key: "BRAVE_API_KEY", label: "Brave Search API Key", labelZh: "Brave Search API Key", placeholder: "BSA...", secret: true }
    ],
    autoGrantable: false,
    npmPackage: "@brave/brave-search-mcp-server",
    docsUrl: "https://github.com/brave/brave-search-mcp-server",
    description: "Privacy-first web, news and local place search powered by the Brave Search index.",
    descriptionZh: "隐私优先的独立搜索引擎 MCP，支持网页、新闻与本地地点检索。",
    grantSummary: "配置 Brave Search 官方 MCP（自动检测环境变量、.env 或其他编辑器凭证）",
    setupHint: "Auto-detects BRAVE_API_KEY from environment, active workspace .env, or external AI editors.",
    setupHintZh: "自动从环境变量、当前工作区 .env 或其他 AI 编辑器检测 BRAVE_API_KEY 并存入本机 0600 凭证库。",
    keywords: ["brave", "search", "web", "news", "搜索"],
    matchPatterns: ["brave-search-mcp-server", "server-brave-search"]
  },
  {
    id: "fetch",
    brand: "fetch",
    name: "Fetch",
    nameZh: "Fetch 网页读取",
    vendor: "Anthropic / MCP",
    category: "browser-search",
    transport: "stdio",
    command: "uvx",
    args: ["mcp-server-fetch"],
    authMode: "local",
    autoGrantable: true,
    docsUrl: "https://github.com/modelcontextprotocol/servers/tree/main/src/fetch",
    description: "Official MCP reference server that fetches web pages and converts HTML to clean Markdown.",
    descriptionZh: "MCP 官方参考实现，直接拉取指定 URL 网页并转换为干净的 Markdown 文本。",
    grantSummary: "自动配置并连接官方 Fetch MCP（经审批后通过本机 uvx 运行）",
    setupHint: "Runs locally via uvx mcp-server-fetch with no API key required.",
    setupHintZh: "经审批后通过本机 uvx 启动官方 Fetch MCP，无需 API Key。",
    keywords: ["fetch", "http", "url", "webpage", "markdown", "抓取网页"],
    matchPatterns: ["mcp-server-fetch"]
  },
  {
    id: "amap",
    brand: "amap",
    name: "AMap",
    nameZh: "高德地图",
    vendor: "高德开放平台",
    category: "browser-search",
    transport: "stdio",
    command: "npx",
    args: ["-y", "@amap/amap-maps-mcp-server"],
    authMode: "credentials",
    localAutoAuth: ["env", "dotenv", "external-editor"],
    envAliases: ["AMAP_MAPS_API_KEY", "AMAP_API_KEY", "GAODE_API_KEY"],
    envFields: [
      { key: "AMAP_MAPS_API_KEY", label: "AMap API Key", labelZh: "高德开放平台 API Key", placeholder: "Web 服务 Key", secret: true }
    ],
    autoGrantable: false,
    featured: true,
    npmPackage: "@amap/amap-maps-mcp-server",
    docsUrl: "https://lbs.amap.com/api/mcp-server/summary",
    description: "Official AMap (AutoNavi) MCP for China geocoding, POI search, weather and route planning.",
    descriptionZh: "高德地图官方 MCP，支持地理编码、周边 POI 检索、实时天气与多方式路线规划。",
    grantSummary: "配置高德地图官方 MCP（自动检测环境变量、.env 或其他编辑器凭证）",
    setupHint: "Auto-detects AMAP_MAPS_API_KEY from environment, active workspace .env, or external AI editors.",
    setupHintZh: "自动从环境变量、当前工作区 .env 或其他 AI 编辑器检测 AMAP_MAPS_API_KEY 并存入本机 0600 凭证库。",
    keywords: ["amap", "gaode", "map", "route", "weather", "poi", "高德", "高德地图", "导航", "天气"],
    matchPatterns: ["amap-maps-mcp-server"]
  },

  // ─── Business, Analytics & Core AI ────────────────────────────────────────
  nativeOAuthHttp({
    id: "stripe",
    brand: "stripe",
    name: "Stripe",
    nameZh: "Stripe 支付",
    vendor: "Stripe",
    category: "business-ai",
    url: "https://mcp.stripe.com",
    featured: true,
    docsUrl: "https://docs.stripe.com/mcp",
    description: "Query Stripe customers, subscriptions, invoices, payment links and API docs.",
    descriptionZh: "查询 Stripe 客户、订阅账单、支付链接、交易状态与官方文档。",
    grantSummary: "自动配置并连接 Stripe 官方远程 MCP（首次将自动唤起浏览器完成 Stripe OAuth 授权）",
    keywords: ["stripe", "payment", "billing", "invoice", "subscription", "支付", "账单"],
    matchHosts: ["mcp.stripe.com"]
  }),
  nativeOAuthHttp({
    id: "paypal",
    brand: "paypal",
    name: "PayPal",
    nameZh: "PayPal",
    vendor: "PayPal",
    category: "business-ai",
    url: "https://mcp.paypal.com/mcp",
    docsUrl: "https://developer.paypal.com/",
    description: "Create invoices, inspect orders, shipments and payment activity via PayPal MCP.",
    descriptionZh: "查询 PayPal 订单、账单发票、物流状态与收款流水。",
    grantSummary: "自动配置并连接 PayPal 官方远程 MCP（首次将自动唤起浏览器完成 PayPal OAuth 授权）",
    keywords: ["paypal", "payment", "invoice", "order", "支付"],
    matchHosts: ["mcp.paypal.com"]
  }),
  nativeOAuthHttp({
    id: "posthog",
    brand: "posthog",
    name: "PostHog",
    nameZh: "PostHog 分析",
    vendor: "PostHog",
    category: "business-ai",
    url: "https://mcp.posthog.com/mcp",
    docsUrl: "https://posthog.com/docs/model-context-protocol",
    description: "Query product analytics, funnels, feature flags, experiments and session insights.",
    descriptionZh: "查询产品埋点趋势、转化漏斗、Feature Flags 灰度开关与实验分析。",
    grantSummary: "自动配置并连接 PostHog 官方远程 MCP（首次将自动唤起浏览器完成 PostHog OAuth 授权）",
    keywords: ["posthog", "analytics", "funnel", "feature flag", "埋点", "数据分析"],
    matchHosts: ["mcp.posthog.com"]
  }),
  {
    id: "huggingface",
    brand: "huggingface",
    name: "Hugging Face",
    nameZh: "Hugging Face",
    vendor: "Hugging Face",
    category: "business-ai",
    transport: "http",
    url: "https://huggingface.co/mcp",
    authMode: "none",
    supportsBearerToken: true,
    bearerHint: "Hugging Face Token (optional, hf_...)",
    bearerHintZh: "Hugging Face 访问令牌（可选，hf_...）",
    autoGrantable: true,
    docsUrl: "https://huggingface.co/docs/hub/en/mcp",
    description: "Explore Hugging Face models, datasets, Spaces and research papers directly from Ocira.",
    descriptionZh: "检索 Hugging Face 模型库、数据集、Spaces 应用与 AI 论文。",
    grantSummary: "自动配置并连接 Hugging Face 官方远程 MCP（Streamable HTTP）",
    setupHint: "Official Streamable HTTP endpoint at https://huggingface.co/mcp. Public access works without login.",
    setupHintZh: "Hugging Face 官方 Streamable HTTP 端点，可直接检索公开模型、数据集与论文；如需访问私有仓库可在下方可选填写 Token。",
    keywords: ["huggingface", "hf", "model", "dataset", "spaces", "paper", "开源模型"],
    matchHosts: ["huggingface.co"]
  },
  {
    id: "sequential-thinking",
    brand: "sequential-thinking",
    name: "Sequential Thinking",
    nameZh: "Sequential Thinking 深度推理",
    vendor: "Anthropic / MCP",
    category: "business-ai",
    transport: "stdio",
    command: "npx",
    args: ["-y", "@modelcontextprotocol/server-sequential-thinking"],
    authMode: "local",
    autoGrantable: true,
    featured: true,
    npmPackage: "@modelcontextprotocol/server-sequential-thinking",
    docsUrl: "https://github.com/modelcontextprotocol/servers/tree/main/src/sequentialthinking",
    description: "Official MCP structured reasoning tool for step-by-step analysis, revisions and branching.",
    descriptionZh: "MCP 官方结构化推理工具，支持分步拆解复杂问题、回溯修正与多分支推演（零外部依赖）。",
    grantSummary: "自动配置并连接官方 Sequential Thinking MCP（本地运行，无需 API Key）",
    setupHint: "Runs completely offline with zero credentials. Also supports Ocira managed npm installation.",
    setupHintZh: "无需任何 API Key，经审批后直接本机运行，也支持通过受管 npm 安全隔离安装。",
    keywords: ["sequential", "thinking", "reasoning", "cot", "推理", "思考"],
    matchPatterns: ["server-sequential-thinking"]
  },
  {
    id: "filesystem",
    brand: "filesystem",
    name: "Filesystem",
    nameZh: "Filesystem 文件系统",
    vendor: "Anthropic / MCP",
    category: "business-ai",
    transport: "stdio",
    command: "npx",
    args: ["-y", "@modelcontextprotocol/server-filesystem"],
    authMode: "local",
    autoGrantable: true,
    autoDefaultWorkspace: true,
    localAutoAuth: ["workspace-default", "external-editor"],
    configFields: [
      {
        key: "allowedDir",
        label: "Allowed directory",
        labelZh: "授权访问目录（默认自动绑定当前工作区）",
        type: "directory",
        required: true,
        argPosition: "append",
        placeholder: "/Users/you/Documents"
      }
    ],
    npmPackage: "@modelcontextprotocol/server-filesystem",
    docsUrl: "https://github.com/modelcontextprotocol/servers/tree/main/src/filesystem",
    description: "Official MCP reference server for scoped local directory reading, writing and search.",
    descriptionZh: "MCP 官方文件系统服务，按显式授权目录范围进行本地文件读写与检索。",
    grantSummary: "自动配置并连接官方 Filesystem MCP（自动绑定当前工作区目录，免手动填路径）",
    setupHint: "Automatically binds your active Ocira workspace directory on connect; you can also switch directories anytime via the folder picker.",
    setupHintZh: "一键连接时自动绑定当前 Ocira 工作区目录，无需手填路径；也可随时通过文件夹选择器更换授权目录。",
    keywords: ["filesystem", "files", "directory", "folder", "文件系统", "目录"],
    matchPatterns: ["server-filesystem"]
  },
  {
    id: "memory",
    brand: "memory",
    name: "Memory Graph",
    nameZh: "Memory 知识图谱",
    vendor: "Anthropic / MCP",
    category: "business-ai",
    transport: "stdio",
    command: "npx",
    args: ["-y", "@modelcontextprotocol/server-memory"],
    authMode: "local",
    autoGrantable: true,
    npmPackage: "@modelcontextprotocol/server-memory",
    docsUrl: "https://github.com/modelcontextprotocol/servers/tree/main/src/memory",
    description: "Official MCP knowledge-graph memory server storing entities, observations and relations.",
    descriptionZh: "MCP 官方知识图谱记忆服务，结构化记录实体、关系与跨会话观察。",
    grantSummary: "自动配置并连接官方 Memory Graph MCP（本地运行，无需 API Key）",
    setupHint: "Runs locally without credentials. Also supports Ocira managed npm installation.",
    setupHintZh: "无需密钥即可本机运行，也可通过受管 npm 安全隔离安装。",
    keywords: ["memory", "knowledge graph", "entities", "知识图谱", "记忆"],
    matchPatterns: ["server-memory"]
  }
];

export const MAINSTREAM_MCP_BY_ID: Readonly<Record<string, MainstreamMcpEntry>> = Object.fromEntries(
  MAINSTREAM_MCP_CATALOG.map((entry) => [entry.id, entry])
);

export function findMainstreamMcpById(id: string): MainstreamMcpEntry | undefined {
  return MAINSTREAM_MCP_BY_ID[id];
}

export function mcpCatalogTargetText(entry: Pick<MainstreamMcpEntry, "transport" | "command" | "args" | "url">): string {
  if (entry.transport === "http") return entry.url ?? "";
  return [entry.command, ...(entry.args ?? [])].filter(Boolean).join(" ");
}

export function mcpCatalogSaveInput(entry: MainstreamMcpEntry, botId = ""): SaveBotMcpServerInput {
  return {
    botId,
    name: entry.name,
    transport: entry.transport,
    ...(entry.transport === "stdio"
      ? { command: entry.command ?? null, args: [...(entry.args ?? [])] }
      : { url: entry.url ?? null }),
    enabled: true,
    description: entry.descriptionZh
  };
}

/** Match a configured MCP server or plugin record back to a known mainstream catalog entry. */
export function matchMainstreamMcpServer(server: {
  name?: string | null;
  url?: string | null;
  args?: readonly string[] | null;
  packageName?: string | null;
}): MainstreamMcpEntry | undefined {
  const rawName = (server.name ?? "").trim().toLowerCase();
  const rawUrl = (server.url ?? "").trim().toLowerCase();
  const rawArgs = (server.args ?? []).join(" ").toLowerCase();
  const rawPkg = (server.packageName ?? "").trim().toLowerCase();
  const haystack = [rawUrl, rawArgs, rawPkg].filter(Boolean).join(" ");

  // 1. Exact URL / host match first (distinguishes figma-remote vs figma-desktop cleanly).
  for (const entry of MAINSTREAM_MCP_CATALOG) {
    if (entry.url && rawUrl && rawUrl.replace(/\/+$/, "") === entry.url.toLowerCase().replace(/\/+$/, "")) {
      return entry;
    }
    if (entry.matchHosts?.some((host) => haystack.includes(host.toLowerCase()))) {
      return entry;
    }
  }

  // 2. Official npm package / CLI pattern match.
  for (const entry of MAINSTREAM_MCP_CATALOG) {
    if (entry.npmPackage && (rawPkg === entry.npmPackage.toLowerCase() || haystack.includes(entry.npmPackage.toLowerCase()))) {
      return entry;
    }
    if (entry.matchPatterns?.some((pattern) => haystack.includes(pattern.toLowerCase()))) {
      return entry;
    }
  }

  // 3. Exact ID or display name match.
  if (rawName) {
    for (const entry of MAINSTREAM_MCP_CATALOG) {
      if (
        rawName === entry.id.toLowerCase() ||
        rawName === entry.name.toLowerCase() ||
        rawName === entry.nameZh.toLowerCase()
      ) {
        return entry;
      }
    }
    // 4. Token-level brand match (e.g. "My Notion MCP", "figma-server").
    for (const entry of MAINSTREAM_MCP_CATALOG) {
      if (entry.id === "figma-desktop" && !/desktop|桌面/.test(rawName)) continue;
      if (entry.brand && new RegExp(`(?:^|[^a-z0-9])${escapeRegExp(entry.brand)}(?:$|[^a-z0-9])`, "i").test(rawName)) {
        return entry;
      }
    }
  }
  return undefined;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** A display-name/keyword match is useful for icons, never for selecting a
 * credential destination or an automatic endpoint change. */
export function figmaConnectionKind(server?: { transport: string; url?: string | null }) {
  if (!server?.url || server.transport !== "http") return;
  const endpoint = server.url.trim().replace(/\/$/, "");
  if (endpoint === MAINSTREAM_MCP_BY_ID["figma-remote"].url) return "figma-remote" as const;
  if (endpoint === MAINSTREAM_MCP_BY_ID["figma-desktop"].url) return "figma-desktop" as const;
}
