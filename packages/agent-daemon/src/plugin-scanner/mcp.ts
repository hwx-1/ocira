import path from "node:path";
import { isRecord, stringArray, stringValue } from "./frontmatter.js";
import { readJson, readText } from "./readers.js";
import { buildRecord, toolCapabilities, fingerprintPlugin } from "./records.js";
import type { FileLocation } from "./context.js";
import type { ArtifactContext } from "./context.js";
import type { McpServerConfig } from "./types.js";

function redactUrl(value: string): string {
  try {
    const url = new URL(value);
    url.username = "";
    url.password = "";
    for (const key of [...url.searchParams.keys()]) {
      if (/token|key|secret|auth|password/i.test(key)) url.searchParams.set(key, "[redacted]");
    }
    return url.toString().slice(0, 1000);
  } catch {
    return value.replace(/([?&](?:[^=]*(?:token|key|secret|auth|password)[^=]*)=)[^&]*/gi, "$1[redacted]").slice(0, 1000);
  }
}

function sanitizeServer(name: string, raw: Record<string, unknown>): McpServerConfig {
  const env = isRecord(raw.env) ? raw.env : isRecord(raw.environment) ? raw.environment : undefined;
  const headers = isRecord(raw.headers) ? raw.headers : undefined;
  const command = stringValue(raw.command) ?? stringValue(raw.executable);
  const url = stringValue(raw.url) ?? stringValue(raw.endpoint);
  const args = stringArray(raw.args);
  return {
    name,
    ...(stringValue(raw.description) ? { description: stringValue(raw.description) } : {}),
    ...(command ? { command } : {}),
    ...(args.length ? { args: args.slice(0, 200) } : {}),
    ...(stringValue(raw.cwd) ? { cwd: stringValue(raw.cwd) } : {}),
    ...(env ? {
      env: Object.fromEntries(Object.keys(env).sort().map((key) => [key, "[redacted]"]))
    } : {}),
    ...(url ? { url: redactUrl(url) } : {}),
    ...(stringValue(raw.transport) || stringValue(raw.type)
      ? { transport: stringValue(raw.transport) ?? stringValue(raw.type) }
      : {}),
    ...(headers ? {
      headers: Object.fromEntries(Object.keys(headers).sort().map((key) => [key, "[redacted]"]))
    } : {})
  };
}

export interface ExtractedMcp {
  servers: McpServerConfig[];
  malformed: number;
  looksLikeMcp: boolean;
}

function extractServerMap(value: unknown): { map: Record<string, unknown>; present: boolean } {
  if (!isRecord(value)) return { map: {}, present: false };
  const candidates: unknown[] = [value.mcpServers, value.mcp_servers, value.servers];
  if (isRecord(value.mcp)) candidates.push(value.mcp.servers, value.mcp.mcpServers);
  for (const candidate of candidates) {
    if (isRecord(candidate)) return { map: candidate, present: true };
    if (candidate !== undefined) return { map: {}, present: true };
  }
  return { map: {}, present: false };
}

export function extractMcpServers(value: unknown): ExtractedMcp {
  const { map, present } = extractServerMap(value);
  const servers: McpServerConfig[] = [];
  let malformed = 0;
  for (const [rawName, rawConfig] of Object.entries(map)) {
    const name = rawName.trim();
    if (!name || !isRecord(rawConfig)) {
      malformed += 1;
      continue;
    }
    const server = sanitizeServer(name, rawConfig);
    if (!server.command && !server.url) {
      malformed += 1;
      continue;
    }
    servers.push(server);
  }
  return { servers, malformed, looksLikeMcp: present };
}

/** Codex 的 mcp_servers 是简单 TOML 表；这里只解析该节的标量/数组，不执行或加载外部 TOML 插件。 */
export function parseCodexToml(text: string, rawServers = new Map<string, Record<string, unknown>>()): ExtractedMcp {
  const sections = new Map<string, string[]>();
  let current: string[] | undefined;
  for (const originalLine of text.split(/\r?\n/)) {
    const line = originalLine.replace(/\s+#.*$/, "").trim();
    if (!line) continue;
    const section = /^\[([^\]]+)\]$/.exec(line);
    if (section) {
      const name = section[1].trim().replace(/^["']|["']$/g, "");
      const serverName = name.startsWith("mcp_servers.") ? name.slice("mcp_servers.".length) : "";
      // [mcp_servers.foo.env] 等嵌套表属于 foo，不是独立 server。
      current = serverName && !serverName.includes(".") ? [] : undefined;
      if (current) sections.set(serverName, current);
      continue;
    }
    if (current) current.push(line);
  }

  const servers: McpServerConfig[] = [];
  let malformed = 0;
  for (const [name, lines] of sections) {
    const raw: Record<string, unknown> = {};
    for (const line of lines) {
      const match = /^([A-Za-z0-9_-]+)\s*=\s*(.+)$/.exec(line);
      if (!match) continue;
      const [, key, rawValue] = match;
      raw[key] = parseTomlScalar(rawValue.trim());
    }
    rawServers.set(name, raw);
    const server = sanitizeServer(name, raw);
    if (server.command || server.url) servers.push(server);
    else malformed += 1;
  }
  return { servers, malformed, looksLikeMcp: sections.size > 0 || /mcp_servers\s*=/.test(text) };
}

function parseTomlScalar(value: string): unknown {
  if (value === "true") return true;
  if (value === "false") return false;
  if (/^-?\d+(?:\.\d+)?$/.test(value)) return Number(value);
  if (value.startsWith('"') && value.endsWith('"')) {
    try {
      return JSON.parse(value);
    } catch {
      return value.slice(1, -1);
    }
  }
  if (value.startsWith("'") && value.endsWith("'")) return value.slice(1, -1);
  if (value.startsWith("[") && value.endsWith("]")) {
    const inner = value.slice(1, -1).trim();
    if (!inner) return [];
    return inner.split(/,\s*/).map((item) => parseTomlScalar(item.trim().replace(/,$/, "")));
  }
  if (value.startsWith("{") && value.endsWith("}")) {
    const object: Record<string, unknown> = {};
    for (const part of value.slice(1, -1).split(",")) {
      const match = /^\s*([^=]+?)\s*=\s*(.+?)\s*$/.exec(part);
      if (match) object[match[1].replace(/^["']|["']$/g, "")] = parseTomlScalar(match[2]);
    }
    return object;
  }
  return value;
}

interface McpScanOptions {
  /** Claude ~/.claude.json 可只取某项目的 projects[path].mcpServers。 */
  projectSelection?: string;
  onlyProjectSection?: boolean;
  reportUnsupported?: boolean;
}

/** Select the original unredacted section only while reading local config.
 * Persist a digest and key names, never the environment values. */
export function mcpSection(value: unknown, project?: string): Map<string, Record<string, unknown>> {
  const scoped = project && isRecord(value) && isRecord(value.projects) ? value.projects[project] : project ? undefined : value;
  const sections = new Map<string, Record<string, unknown>>();
  for (const [name, config] of Object.entries(extractServerMap(scoped).map)) {
    if (isRecord(config)) sections.set(name.trim(), config);
  }
  return sections;
}

export async function scanMcpConfig(
  ctx: ArtifactContext,
  location: FileLocation,
  filePath: string,
  options: McpScanOptions = {}
): Promise<void> {
  const isToml = filePath.toLowerCase().endsWith(".toml");
  let extracted: ExtractedMcp | undefined;
  let sections = new Map<string, Record<string, unknown>>();

  if (isToml) {
    const read = await readText(ctx, location.root, filePath);
    if (!read) return;
    extracted = parseCodexToml(read.text, sections);
  } else {
    const json = await readJson(ctx, location.root, filePath);
    if (!json) return;
    sections = mcpSection(json.value, options.projectSelection);
    let value = json.value;
    if (options.projectSelection) {
      if (!isRecord(value) || !isRecord(value.projects)) return;
      const project = value.projects[options.projectSelection];
      if (!isRecord(project)) return;
      value = project;
    } else if (options.onlyProjectSection === false && isRecord(value) && isRecord(value.projects)) {
      // 默认调用只处理顶层 mcpServers；项目段由带 projectSelection 的调用处理。
      const { projects: _projects, ...global } = value;
      value = global;
    }
    extracted = extractMcpServers(value);
  }

  if (!extracted.looksLikeMcp) {
    if (options.reportUnsupported) {
      ctx.diagnostics.report({
        code: "UNSUPPORTED_MCP_CONFIG",
        path: filePath,
        severity: "warning",
        message: "无法识别该配置中的 MCP server 结构；未执行其中任何命令。",
        hint: "支持 mcpServers、servers、mcp.servers 以及 Codex mcp_servers.* 配置；其他格式需显式适配。"
      });
    }
    return;
  }
  if (extracted.malformed > 0) {
    ctx.diagnostics.report({
      code: "INVALID_MCP_SERVER",
      path: filePath,
      severity: "warning",
      message: `${extracted.malformed} 个 MCP server 缺少名称、command 或 url，已跳过该条目。`,
      hint: "每个 stdio server 需配置 command；HTTP/SSE server 需配置 url。其他 server 仍会继续扫描。"
    });
  }

  for (const server of extracted.servers) {
    const host = !server.command && server.url && URL.canParse(server.url) ? new URL(server.url).host : undefined;
    const sourceKey = options.projectSelection
      ? `${filePath}#project=${encodeURIComponent(options.projectSelection)}#${server.name}`
      : `${filePath}#${server.name}`;
    const configDigest = fingerprintPlugin(sections.get(server.name));
    const now = ctx.now();
    const found = buildRecord({
      logicalId: server.name,
      name: server.name,
      description: server.description || `MCP server from ${path.basename(filePath)}`,
      version: "0.0.0",
      kinds: ["mcp-server"],
      provides: ["tools"],
      runtime: server.command ? "mcp-stdio" : "declarative",
      source: {
        kind: location.kind,
        root: location.displayRoot,
        manifestPath: filePath,
        ...(location.projectPath ? { projectPath: location.projectPath } : {}),
        ...(location.packageName ? { packageName: location.packageName } : {}),
        sourceKey
      },
      fingerprintMaterial: {
        type: "mcp-config",
        filePath,
        configDigest
      },
      now,
      inferred: true,
      metadata: {
        transport: server.transport ?? (server.command ? "stdio" : "http"),
        ...(server.command ? { command: server.command } : {}),
        ...(server.args ? { args: server.args } : {}),
        ...(server.cwd ? { cwd: server.cwd } : {}),
        ...(server.url ? { url: server.url } : {}),
        environmentKeys: Object.keys(server.env ?? {}),
        headerNames: Object.keys(server.headers ?? {}),
        configPath: filePath, configDigest,
        ...(options.projectSelection ? { projectSelection: options.projectSelection } : {}),
        started: false
      },
      capabilities: toolCapabilities(server.name),
      manifestExtra: {
        permissions: [
          ...(host ? [{
            permission: "network",
            hosts: [host],
            reason: "连接远程 MCP 服务 " + host
          }] : []),
          ...(server.command ? [{
            permission: "process.spawn",
            commands: [server.command],
            reason: `启动 MCP Server：${server.command} ${(server.args ?? []).join(" ")}`.slice(0, 500)
          }] : []),
          ...(server.env && Object.keys(server.env).length ? [{
            permission: "env.read",
            envKeys: Object.keys(server.env).sort(),
            reason: "仅传入该 MCP 配置中显式声明的环境变量值"
          }] : [])
        ]
      }
    });
    ctx.emit(found, `mcp:${sourceKey}`);
  }
}
