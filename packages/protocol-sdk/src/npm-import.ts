/** A command in documentation is a package reference, never permission to
 * execute a package manager. The only arguments accepted here select stdio. */
export interface NpmImport {
  packageName: string;
  version?: string;
  mcpArgs?: string[];
}

export function parseNpmPackageSpec(raw: string): NpmImport | null {
  const match = /^((?:@[A-Za-z0-9_-][\w.-]*\/)?[A-Za-z0-9_-][\w.-]*)(?:@([A-Za-z0-9*~^][A-Za-z0-9._+*~-]*))?$/.exec(raw.trim());
  if (!match || match[1].length > 214 || match[1].split("/").some(p => p.endsWith(".") || p.toLowerCase() === "node_modules")) return null;
  return { packageName: match[1], ...(match[2] ? { version: match[2] } : {}) };
}

export function reviewedStdioArgs(value: unknown): string[] {
  if (Array.isArray(value) && value.every(arg => typeof arg === "string") && (
    value.length === 0 ||
    value.length === 1 && ["stdio", "--stdio", "--transport=stdio", "--mode=stdio"].includes(value[0]) ||
    value.length === 2 && ["--transport", "--mode"].includes(value[0]) && value[1] === "stdio"
  )) return [...value];
  throw new Error("仅可导入 stdio 传输参数，不能附带脚本、路径、网络地址或凭据");
}

function object(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function configTokens(input: string): string[] {
  let cfg: unknown;
  try { cfg = JSON.parse(input); } catch { throw new Error("请输入完整的单个 MCP 服务 JSON 配置"); }
  if (object(cfg) && Object.keys(cfg).length === 1) {
    const servers = cfg.mcpServers ?? cfg.servers ?? cfg.mcp_servers;
    if (object(servers) && Object.keys(servers).length === 1) cfg = Object.values(servers)[0];
  }
  if (!object(cfg) || Object.keys(cfg).some(k => !["type", "command", "args", "env"].includes(k)) ||
      cfg.type !== undefined && cfg.type !== "stdio" ||
      cfg.env !== undefined && (!object(cfg.env) || Object.keys(cfg.env).length > 0) ||
      typeof cfg.command !== "string" || !Array.isArray(cfg.args) ||
      !cfg.args.every(arg => typeof arg === "string" && arg.length > 0 && !/\s/.test(arg))) {
    throw new Error("仅可导入一个无凭据的 npm stdio 服务，不支持环境变量、工作目录或其他启动设置");
  }
  return [cfg.command, ...cfg.args];
}

export function looksLikeMcpImport(input: string) {
  return /^(?:[\[{]|(?:npx|npm|pnpx|bunx|uvx|yarn|pnpm|node|deno|python3?)(?:\s|$))/i.test(input.trim()) ||
    /(?:^|\s)(?:--?[^\s]+|[A-Za-z_]\w*=)|["'](?:mcp_servers|mcpServers|command|args)["']\s*:/.test(input);
}

export function parseNpmImport(raw: string, explicitVersion?: string): NpmImport {
  const input = raw.trim();
  if (!input || input.length > 8192) throw new Error("请提供 npm 包名或单个简短的 MCP 配置");
  const plain = parseNpmPackageSpec(input);
  let spec = plain;
  let mcpArgs: string[] | undefined;
  if (!spec) {
    const words = input.startsWith("{") ? configTokens(input) : input.split(/\s+/);
    const program = words.shift();
    if (program !== "npx" && !(program === "npm" && words.shift() === "exec")) {
      throw new Error("请输入 npm 包名、npx 命令或单个 npm MCP 配置");
    }
    if (words[0] === "-y" || words[0] === "--yes") words.shift();
    if (words[0] === "--") words.shift();
    const token = words.shift() ?? "";
    spec = token.startsWith("-") ? null : parseNpmPackageSpec(token);
    if (!spec) throw new Error("只能导入 registry 中的 npm 包，不支持其他命令或来源");
    mcpArgs = reviewedStdioArgs(words);
  }
  const requested = explicitVersion?.trim();
  if (requested && requested.length > 256) throw new Error("版本表达式过长");
  if (requested && spec.version && requested !== spec.version) throw new Error("包名与版本栏的版本不一致");
  const version = requested || spec.version;
  return { packageName: spec.packageName, ...(version && { version }), ...(mcpArgs && { mcpArgs }) };
}
