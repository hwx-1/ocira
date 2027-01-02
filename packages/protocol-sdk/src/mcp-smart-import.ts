import { matchMainstreamMcpServer, type MainstreamMcpEntry } from "./mcp-catalog.js";

/**
 * Universal zero-parameter MCP input parser aligned with Codex, Antigravity,
 * Claude Code, Cursor, and VS Code.
 *
 * Accepts:
 *  - Full or partial JSON (`mcpServers`, `servers`, `mcp.servers`, or a single server object)
 *  - Codex TOML (`[mcp_servers.<name>]` + nested `.env` / `.http_headers` / `.env_http_headers`)
 *  - CLI one-liners (`codex mcp add ...`, `claude mcp add ...`, `npx ...`, `uvx ...`, `bunx ...`, `pnpx ...`, `docker run ...`, `node ...`)
 *  - Direct HTTP(S) endpoint URLs (`https://mcp.linear.app/mcp`, `http://127.0.0.1:3845/mcp`)
 *  - Editor deep links (`ocira://mcp/install?...`, `cursor://anysphere.cursor-deeplink/mcp/install?...`, `vscode:mcp/install?...`)
 *
 * Security invariant: separates secret values (`inlineSecrets`) from the
 * plain server config so callers persist secrets ONLY in the 0600 auth vault,
 * never in plaintext config files.
 */

export type SmartMcpInputFormat =
  | "json"
  | "toml"
  | "codex-cli"
  | "claude-cli"
  | "stdio-cli"
  | "url"
  | "deeplink";

export interface ParsedMcpInlineSecrets {
  bearerToken?: string;
  headers?: Record<string, string>;
  env?: Record<string, string>;
}

export interface ParsedMcpServerEntry {
  name: string;
  transport: "stdio" | "http";
  url?: string;
  command?: string;
  args?: string[];
  cwd?: string;
  description?: string;
  bearerTokenEnvVar?: string;
  /** Safe env var names (values live in inlineSecrets -> 0600 vault). */
  envKeys: string[];
  /** Safe HTTP header names (values live in inlineSecrets -> 0600 vault). */
  headerKeys: string[];
  /** Env-mapped HTTP headers (e.g. Codex `env_http_headers`: `{ "X-API-Key": "MY_KEY" }`). */
  envHeaders?: Record<string, string>;
  /** Matched mainstream catalog preset ID when recognized. */
  matchedPresetId?: string;
  /** Ephemeral secret values extracted from pasted config; NEVER write to plaintext config. */
  inlineSecrets?: ParsedMcpInlineSecrets;
}

export interface SmartMcpParseResult {
  format: SmartMcpInputFormat;
  servers: ParsedMcpServerEntry[];
  warnings: string[];
}

const KNOWN_CLI_RUNNERS = new Set([
  "npx",
  "uvx",
  "bunx",
  "pnpx",
  "pnpm",
  "npm",
  "yarn",
  "node",
  "deno",
  "bun",
  "python",
  "python3",
  "uv",
  "docker",
  "podman"
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

function cleanName(raw: string, fallback = "mcp-server"): string {
  const cleaned = raw
    .trim()
    .replace(/^@[^/]+\//, "")
    .replace(/@[^@]+$/, "")
    .replace(/^(?:mcp-server-|server-)/i, "")
    .replace(/-mcp(?:-server)?$/i, "")
    .replace(/[^a-zA-Z0-9._\u4e00-\u9fa5 -]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64);
  return cleaned || fallback;
}

interface ParsedSimpleUrl {
  protocol: string;
  hostname: string;
  port: string;
  search: string;
  href: string;
}

function parseSimpleUrl(raw: string): ParsedSimpleUrl | null {
  const m = /^([a-zA-Z][a-zA-Z0-9+.-]*):(?:\/\/)?([^/?#]*)([^?#]*)(\?[^#]*)?(?:#.*)?$/.exec(raw.trim());
  if (!m) return null;
  const protocol = `${m[1].toLowerCase()}:`;
  const authority = m[2] ?? "";
  // Strip userinfo if present
  const hostPort = authority.includes("@") ? authority.slice(authority.lastIndexOf("@") + 1) : authority;
  let hostname = hostPort;
  let port = "";
  if (hostPort.startsWith("[")) {
    const end = hostPort.indexOf("]");
    if (end !== -1) {
      hostname = hostPort.slice(0, end + 1);
      if (hostPort[end + 1] === ":") port = hostPort.slice(end + 2);
    }
  } else {
    const colon = hostPort.lastIndexOf(":");
    if (colon !== -1 && /^\d+$/.test(hostPort.slice(colon + 1))) {
      hostname = hostPort.slice(0, colon);
      port = hostPort.slice(colon + 1);
    }
  }
  const pathname = m[3] || (protocol === "http:" || protocol === "https:" ? "/" : "");
  const search = m[4] ?? "";
  return {
    protocol,
    hostname: hostname.toLowerCase(),
    port,
    search,
    href: raw.trim()
  };
}

function parseQueryParams(search: string): Map<string, string> {
  const map = new Map<string, string>();
  const trimmed = search.startsWith("?") ? search.slice(1) : search;
  if (!trimmed) return map;
  for (const part of trimmed.split("&")) {
    if (!part) continue;
    const eq = part.indexOf("=");
    const rawKey = eq === -1 ? part : part.slice(0, eq);
    const rawVal = eq === -1 ? "" : part.slice(eq + 1);
    try {
      const key = decodeURIComponent(rawKey.replace(/\+/g, " "));
      const val = decodeURIComponent(rawVal.replace(/\+/g, " "));
      if (!map.has(key)) map.set(key, val);
    } catch {
      if (!map.has(rawKey)) map.set(rawKey, rawVal);
    }
  }
  return map;
}

const B64_CHARS = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

function decodeBase64Utf8(raw: string): string {
  const clean = raw.replace(/-/g, "+").replace(/_/g, "/").replace(/\s+/g, "");
  const bytes: number[] = [];
  let acc = 0;
  let bits = 0;
  for (let i = 0; i < clean.length; i++) {
    const ch = clean[i];
    if (ch === "=") break;
    const idx = B64_CHARS.indexOf(ch);
    if (idx === -1) throw new Error("Invalid base64");
    acc = (acc << 6) | idx;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      bytes.push((acc >> bits) & 0xff);
    }
  }
  // Pure UTF-8 decode from byte array
  let out = "";
  for (let i = 0; i < bytes.length; ) {
    const b0 = bytes[i++];
    if (b0 < 0x80) {
      out += String.fromCharCode(b0);
    } else if ((b0 & 0xe0) === 0xc0 && i < bytes.length) {
      const b1 = bytes[i++];
      out += String.fromCharCode(((b0 & 0x1f) << 6) | (b1 & 0x3f));
    } else if ((b0 & 0xf0) === 0xe0 && i + 1 < bytes.length) {
      const b1 = bytes[i++];
      const b2 = bytes[i++];
      out += String.fromCharCode(((b0 & 0x0f) << 12) | ((b1 & 0x3f) << 6) | (b2 & 0x3f));
    } else if ((b0 & 0xf8) === 0xf0 && i + 2 < bytes.length) {
      const b1 = bytes[i++];
      const b2 = bytes[i++];
      const b3 = bytes[i++];
      const cp = ((b0 & 0x07) << 18) | ((b1 & 0x3f) << 12) | ((b2 & 0x3f) << 6) | (b3 & 0x3f);
      const offset = cp - 0x10000;
      out += String.fromCharCode(0xd800 + (offset >> 10), 0xdc00 + (offset & 0x3ff));
    }
  }
  return out;
}

function deriveNameFromUrl(rawUrl: string): string {
  const u = parseSimpleUrl(rawUrl);
  if (!u || !u.hostname) return "remote-mcp";
  const host = u.hostname;
  if (host === "127.0.0.1" || host === "localhost") {
    if (u.port === "3845") return "Figma Desktop";
    return `local-mcp-${u.port || "http"}`;
  }
  const parts = host.split(".").filter((p: string) => p && p !== "mcp" && p !== "api" && p !== "www");
  return cleanName(parts[0] ?? host, "remote-mcp");
}

function deriveNameFromCommand(command: string, args: string[]): string {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (!arg || arg.startsWith("-")) continue;
    if (arg === "run" || arg === "exec" || arg === "dlx" || arg === "mcp") continue;
    if (command === "docker" || command === "podman") {
      const seg = arg.split("/").pop()?.split(":")[0] ?? arg;
      return cleanName(seg, "docker-mcp");
    }
    return cleanName(arg, cleanName(command));
  }
  return cleanName(command, "local-mcp");
}

/** Simple shell-like tokenizer supporting single/double quotes and backslash escapes. */
export function tokenizeCliArgs(input: string): string[] {
  const tokens: string[] = [];
  let current = "";
  let quote: "'" | '"' | null = null;
  let escaping = false;
  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    if (escaping) {
      current += ch;
      escaping = false;
      continue;
    }
    if (ch === "\\" && quote !== "'") {
      escaping = true;
      continue;
    }
    if (quote) {
      if (ch === quote) quote = null;
      else current += ch;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (/\s/.test(ch)) {
      if (current) {
        tokens.push(current);
        current = "";
      }
      continue;
    }
    current += ch;
  }
  if (current) tokens.push(current);
  return tokens;
}

function isPlaceholderValue(val: string): boolean {
  const trimmed = val.trim();
  return (
    !trimmed ||
    /^\$\{[^}]+\}$/.test(trimmed) ||
    /^<[^>]+>$/.test(trimmed) ||
    /^YOUR_[A-Z0-9_]+$/i.test(trimmed) ||
    /^\[redacted\]$/i.test(trimmed)
  );
}

function buildParsedEntry(
  rawName: string | undefined,
  raw: {
    transport?: string;
    url?: string;
    command?: string;
    args?: string[];
    cwd?: string;
    description?: string;
    bearerTokenEnvVar?: string;
    env?: Record<string, string>;
    headers?: Record<string, string>;
    envHeaders?: Record<string, string>;
  }
): ParsedMcpServerEntry | null {
  const url = raw.url?.trim() || undefined;
  const command = raw.command?.trim() || undefined;
  const args = (raw.args ?? []).map((a) => String(a)).filter((a) => a.length > 0);
  if (!url && !command) return null;

  const transport: "stdio" | "http" = url && !command ? "http" : "stdio";
  const matched: MainstreamMcpEntry | undefined = matchMainstreamMcpServer({
    name: rawName,
    url,
    args
  });
  const name =
    rawName?.trim() ||
    matched?.name ||
    (transport === "http" && url ? deriveNameFromUrl(url) : deriveNameFromCommand(command!, args));

  const envKeys: string[] = [];
  const inlineEnv: Record<string, string> = {};
  if (raw.env) {
    for (const [k, v] of Object.entries(raw.env)) {
      const key = k.trim();
      if (!key) continue;
      envKeys.push(key);
      if (typeof v === "string" && !isPlaceholderValue(v)) {
        inlineEnv[key] = v;
      }
    }
  }

  const headerKeys: string[] = [];
  const inlineHeaders: Record<string, string> = {};
  let inlineBearer: string | undefined;
  let bearerTokenEnvVar = raw.bearerTokenEnvVar?.trim() || undefined;

  if (raw.headers) {
    for (const [k, v] of Object.entries(raw.headers)) {
      const key = k.trim();
      if (!key) continue;
      const val = typeof v === "string" ? v.trim() : "";
      if (key.toLowerCase() === "authorization") {
        const envRef = /^Bearer\s+\$\{([A-Za-z_][A-Za-z0-9_]*)\}$/i.exec(val);
        if (envRef) {
          bearerTokenEnvVar ??= envRef[1];
          continue;
        }
        const bearerMatch = /^Bearer\s+(.+)$/i.exec(val);
        if (bearerMatch && !isPlaceholderValue(bearerMatch[1])) {
          inlineBearer = bearerMatch[1].trim();
        }
        headerKeys.push("Authorization");
        continue;
      }
      headerKeys.push(key);
      if (val && !isPlaceholderValue(val)) {
        inlineHeaders[key] = val;
      }
    }
  }

  const inlineSecrets: ParsedMcpInlineSecrets = {};
  if (inlineBearer) inlineSecrets.bearerToken = inlineBearer;
  if (Object.keys(inlineHeaders).length) inlineSecrets.headers = inlineHeaders;
  if (Object.keys(inlineEnv).length) inlineSecrets.env = inlineEnv;

  return {
    name,
    transport,
    ...(transport === "http" ? { url } : { command, args }),
    ...(raw.cwd?.trim() ? { cwd: raw.cwd.trim() } : {}),
    ...(raw.description?.trim()
      ? { description: raw.description.trim() }
      : matched
        ? { description: matched.descriptionZh }
        : {}),
    ...(bearerTokenEnvVar ? { bearerTokenEnvVar } : {}),
    envKeys: [...new Set(envKeys)].sort(),
    headerKeys: [...new Set(headerKeys)].sort(),
    ...(raw.envHeaders && Object.keys(raw.envHeaders).length ? { envHeaders: raw.envHeaders } : {}),
    ...(matched ? { matchedPresetId: matched.id } : {}),
    ...(Object.keys(inlineSecrets).length ? { inlineSecrets } : {})
  };
}

function parseRawObject(name: string | undefined, obj: Record<string, unknown>): ParsedMcpServerEntry | null {
  const command = typeof obj.command === "string" ? obj.command : typeof obj.executable === "string" ? obj.executable : undefined;
  const url = typeof obj.url === "string" ? obj.url : typeof obj.endpoint === "string" ? obj.endpoint : typeof obj.serverUrl === "string" ? obj.serverUrl : undefined;
  const args = Array.isArray(obj.args) ? obj.args.map(String) : undefined;
  const cwd = typeof obj.cwd === "string" ? obj.cwd : undefined;
  const description = typeof obj.description === "string" ? obj.description : undefined;
  const bearerTokenEnvVar = typeof obj.bearer_token_env_var === "string" ? obj.bearer_token_env_var : typeof obj.bearerTokenEnvVar === "string" ? obj.bearerTokenEnvVar : undefined;
  const rawEnv = isRecord(obj.env) ? obj.env : isRecord(obj.environment) ? obj.environment : undefined;
  const rawHeaders = isRecord(obj.headers) ? obj.headers : isRecord(obj.http_headers) ? obj.http_headers : undefined;
  const rawEnvHeaders = isRecord(obj.env_http_headers) ? obj.env_http_headers : undefined;
  return buildParsedEntry(name, {
    command,
    url,
    args,
    cwd,
    description,
    bearerTokenEnvVar,
    env: rawEnv ? Object.fromEntries(Object.entries(rawEnv).map(([k, v]) => [k, String(v ?? "")])) : undefined,
    headers: rawHeaders ? Object.fromEntries(Object.entries(rawHeaders).map(([k, v]) => [k, String(v ?? "")])) : undefined,
    envHeaders: rawEnvHeaders ? Object.fromEntries(Object.entries(rawEnvHeaders).map(([k, v]) => [k, String(v ?? "")])) : undefined
  });
}

function parseJsonMcp(text: string): SmartMcpParseResult | null {
  const trimmed = text.trim();
  if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return null;
  }
  const servers: ParsedMcpServerEntry[] = [];
  const warnings: string[] = [];

  if (isRecord(parsed)) {
    // 1. Standard envelope: { mcpServers | mcp_servers | servers | mcp: { servers } }
    const candidates: unknown[] = [parsed.mcpServers, parsed.mcp_servers, parsed.servers];
    if (isRecord(parsed.mcp)) candidates.push(parsed.mcp.servers, parsed.mcp.mcpServers);
    const map = candidates.find(isRecord);
    if (map) {
      for (const [key, val] of Object.entries(map)) {
        if (!isRecord(val)) {
          warnings.push(`跳过无效条目：${key}`);
          continue;
        }
        const entry = parseRawObject(key, val);
        if (entry) servers.push(entry);
        else warnings.push(`条目 ${key} 缺少 command 或 url`);
      }
      return servers.length ? { format: "json", servers, warnings } : null;
    }

    // 2. Single server object: { command, args, ... } or { url, headers, ... }
    if (typeof parsed.command === "string" || typeof parsed.url === "string" || typeof parsed.endpoint === "string" || typeof parsed.serverUrl === "string") {
      const single = parseRawObject(typeof parsed.name === "string" ? parsed.name : undefined, parsed);
      if (single) return { format: "json", servers: [single], warnings };
    }

    // 3. Bare map of serverName -> { command|url }: e.g. pasted inner snippet `"figma": { "url": "..." }`
    const entries = Object.entries(parsed);
    if (entries.length > 0 && entries.every(([, v]) => isRecord(v) && (typeof v.command === "string" || typeof v.url === "string" || typeof v.endpoint === "string"))) {
      for (const [key, val] of entries) {
        const entry = parseRawObject(key, val as Record<string, unknown>);
        if (entry) servers.push(entry);
      }
      if (servers.length) return { format: "json", servers, warnings };
    }
  }
  return null;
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
    const items: unknown[] = [];
    let cur = "";
    let q: "'" | '"' | null = null;
    for (let i = 0; i < inner.length; i++) {
      const ch = inner[i];
      if (q) {
        cur += ch;
        if (ch === q && inner[i - 1] !== "\\") q = null;
      } else if (ch === "'" || ch === '"') {
        q = ch;
        cur += ch;
      } else if (ch === ",") {
        if (cur.trim()) items.push(parseTomlScalar(cur.trim()));
        cur = "";
      } else {
        cur += ch;
      }
    }
    if (cur.trim()) items.push(parseTomlScalar(cur.trim()));
    return items;
  }
  if (value.startsWith("{") && value.endsWith("}")) {
    const object: Record<string, unknown> = {};
    for (const part of value.slice(1, -1).split(",")) {
      const match = /^\s*([^=]+?)\s*=\s*(.+?)\s*$/.exec(part);
      if (match) object[match[1].replace(/^["']|["']$/g, "").trim()] = parseTomlScalar(match[2].trim());
    }
    return object;
  }
  return value;
}

/**
 * Full Codex TOML MCP section parser: supports `[mcp_servers.<name>]` plus
 * nested `[mcp_servers.<name>.env]`, `[mcp_servers.<name>.http_headers]`, and
 * `[mcp_servers.<name>.env_http_headers]`.
 */
export function parseCodexMcpTomlSections(text: string): Map<string, Record<string, unknown>> {
  const servers = new Map<string, Record<string, unknown>>();
  let currentServer: string | undefined;
  let currentSubtable: "env" | "http_headers" | "env_http_headers" | undefined;

  for (const originalLine of text.split(/\r?\n/)) {
    // Strip trailing comments outside quotes
    let line = "";
    let q: "'" | '"' | null = null;
    for (let i = 0; i < originalLine.length; i++) {
      const ch = originalLine[i];
      if (q) {
        line += ch;
        if (ch === q && originalLine[i - 1] !== "\\") q = null;
      } else if (ch === "'" || ch === '"') {
        q = ch;
        line += ch;
      } else if (ch === "#") {
        break;
      } else {
        line += ch;
      }
    }
    line = line.trim();
    if (!line) continue;

    const section = /^\[([^\]]+)\]$/.exec(line);
    if (section) {
      const rawPath = section[1].trim();
      const parts = rawPath.split(".").map((p) => p.trim().replace(/^["']|["']$/g, ""));
      if (parts[0] === "mcp_servers" && parts[1]) {
        currentServer = parts[1];
        if (!servers.has(currentServer)) servers.set(currentServer, {});
        if (parts.length === 2) {
          currentSubtable = undefined;
        } else if (parts.length === 3 && (parts[2] === "env" || parts[2] === "http_headers" || parts[2] === "env_http_headers")) {
          currentSubtable = parts[2];
        } else {
          currentServer = undefined;
          currentSubtable = undefined;
        }
      } else {
        currentServer = undefined;
        currentSubtable = undefined;
      }
      continue;
    }

    if (!currentServer) continue;
    const match = /^([A-Za-z0-9_.-]+|"[^"]+"|'[^']+')\s*=\s*(.+)$/.exec(line);
    if (!match) continue;
    const key = match[1].replace(/^["']|["']$/g, "").trim();
    const val = parseTomlScalar(match[2].trim());
    const target = servers.get(currentServer)!;
    if (currentSubtable) {
      const sub = isRecord(target[currentSubtable]) ? (target[currentSubtable] as Record<string, unknown>) : {};
      sub[key] = val;
      target[currentSubtable] = sub;
    } else {
      target[key] = val;
    }
  }
  return servers;
}

function parseTomlMcp(text: string): SmartMcpParseResult | null {
  if (!/\[mcp_servers\./.test(text)) return null;
  const sections = parseCodexMcpTomlSections(text);
  const servers: ParsedMcpServerEntry[] = [];
  const warnings: string[] = [];
  for (const [name, raw] of sections) {
    const entry = parseRawObject(name, raw);
    if (entry) servers.push(entry);
    else warnings.push(`Codex TOML 节 [mcp_servers.${name}] 缺少 command 或 url`);
  }
  return servers.length ? { format: "toml", servers, warnings } : null;
}

function parseDeepLink(text: string): SmartMcpParseResult | null {
  const trimmed = text.trim();
  if (!/^(?:ocira|cursor|vscode|vscode-insiders):(?:\/\/)?.*mcp/i.test(trimmed)) return null;
  const u = parseSimpleUrl(trimmed);
  if (!u) return null;
  const params = parseQueryParams(u.search);
  // 1. cursor://anysphere.cursor-deeplink/mcp/install?name=foo&config=<base64json>
  const name = params.get("name") ?? undefined;
  const configParam = params.get("config");
  if (configParam) {
    try {
      const decoded = configParam.trim().startsWith("{")
        ? configParam
        : decodeBase64Utf8(configParam);
      const parsed = JSON.parse(decoded) as unknown;
      if (isRecord(parsed)) {
        const entry = parseRawObject(name, parsed);
        if (entry) return { format: "deeplink", servers: [entry], warnings: [] };
      }
    } catch {
      /* try fallback params */
    }
  }
  // 2. vscode:mcp/install?<url-encoded json>
  const rawQuery = u.search.replace(/^\?/, "");
  if (rawQuery) {
    try {
      const decoded = decodeURIComponent(rawQuery);
      if (decoded.trim().startsWith("{")) {
        const parsed = JSON.parse(decoded) as unknown;
        if (isRecord(parsed)) {
          const entry = parseRawObject(typeof parsed.name === "string" ? parsed.name : name, parsed);
          if (entry) return { format: "deeplink", servers: [entry], warnings: [] };
        }
      }
    } catch {
      /* ignore */
    }
  }
  // 3. ocira://mcp/install?url=...&name=...
  const directUrl = params.get("url");
  if (directUrl) {
    const entry = buildParsedEntry(name, { url: directUrl });
    if (entry) return { format: "deeplink", servers: [entry], warnings: [] };
  }
  return null;
}

function parseCodexOrClaudeCli(text: string): SmartMcpParseResult | null {
  const tokens = tokenizeCliArgs(text.trim());
  if (tokens.length < 4) return null;
  const bin = tokens[0].toLowerCase();
  if ((bin !== "codex" && bin !== "claude") || tokens[1] !== "mcp" || tokens[2] !== "add") return null;

  const format: SmartMcpInputFormat = bin === "codex" ? "codex-cli" : "claude-cli";
  const env: Record<string, string> = {};
  const headers: Record<string, string> = {};
  let url: string | undefined;
  let bearerTokenEnvVar: string | undefined;
  let transportHint: string | undefined;
  const positional: string[] = [];
  let passthrough: string[] | undefined;

  for (let i = 3; i < tokens.length; i++) {
    const tok = tokens[i];
    if (tok === "--") {
      passthrough = tokens.slice(i + 1);
      break;
    }
    if ((tok === "--url" || tok === "-u") && tokens[i + 1]) {
      url = tokens[++i];
    } else if ((tok === "--transport" || tok === "-t") && tokens[i + 1]) {
      transportHint = tokens[++i];
    } else if ((tok === "--bearer-token-env-var" || tok === "--bearer-env") && tokens[i + 1]) {
      bearerTokenEnvVar = tokens[++i];
    } else if ((tok === "--env" || tok === "-e") && tokens[i + 1]) {
      const pair = tokens[++i];
      const eq = pair.indexOf("=");
      if (eq > 0) env[pair.slice(0, eq)] = pair.slice(eq + 1);
    } else if ((tok === "--header" || tok === "-H") && tokens[i + 1]) {
      const pair = tokens[++i];
      const colon = pair.indexOf(":");
      if (colon > 0) headers[pair.slice(0, colon).trim()] = pair.slice(colon + 1).trim();
    } else if ((tok === "--scope" || tok === "-s") && tokens[i + 1]) {
      i++; // ignore scope flag
    } else if (!tok.startsWith("-")) {
      positional.push(tok);
    }
  }

  const name = positional[0];
  if (!name) return null;

  if (url) {
    const entry = buildParsedEntry(name, { url, bearerTokenEnvVar, headers, env });
    return entry ? { format, servers: [entry], warnings: [] } : null;
  }

  const rest = passthrough ?? positional.slice(1);
  if (!rest.length) return null;
  if (/^https?:\/\//i.test(rest[0]) || transportHint === "http" || transportHint === "sse") {
    const entry = buildParsedEntry(name, { url: rest[0], bearerTokenEnvVar, headers, env });
    return entry ? { format, servers: [entry], warnings: [] } : null;
  }
  const entry = buildParsedEntry(name, { command: rest[0], args: rest.slice(1), env });
  return entry ? { format, servers: [entry], warnings: [] } : null;
}

function parseDirectUrl(text: string): SmartMcpParseResult | null {
  const trimmed = text.trim();
  if (!/^https?:\/\/\S+$/i.test(trimmed)) return null;
  const u = parseSimpleUrl(trimmed);
  if (!u || !u.hostname || (u.protocol !== "http:" && u.protocol !== "https:")) return null;
  // Skip plain GitHub repo URLs (handled by PluginResolve GitHub flow)
  if (u.hostname === "github.com") return null;
  const entry = buildParsedEntry(undefined, { url: u.href });
  return entry ? { format: "url", servers: [entry], warnings: [] } : null;
}

function parseStdioCli(text: string): SmartMcpParseResult | null {
  const trimmed = text.trim();
  if (!trimmed || trimmed.includes("\n")) return null;
  const tokens = tokenizeCliArgs(trimmed);
  if (!tokens.length) return null;

  // Support leading inline env vars: `FOO=bar npx -y @pkg/mcp`
  const env: Record<string, string> = {};
  let idx = 0;
  while (idx < tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[idx])) {
    const eq = tokens[idx].indexOf("=");
    env[tokens[idx].slice(0, eq)] = tokens[idx].slice(eq + 1);
    idx++;
  }
  const cmd = tokens[idx];
  if (!cmd) return null;
  const base = cmd.split(/[/\\]/).pop()?.toLowerCase() ?? "";
  if (!KNOWN_CLI_RUNNERS.has(base) && !cmd.startsWith("/") && !cmd.startsWith("./")) return null;
  const args = tokens.slice(idx + 1);
  if (!args.length && KNOWN_CLI_RUNNERS.has(base)) return null;
  const entry = buildParsedEntry(undefined, { command: cmd, args, env });
  return entry ? { format: "stdio-cli", servers: [entry], warnings: [] } : null;
}

/**
 * Parse ANY user-pasted MCP configuration into normalized entries without
 * requiring manual transport/command/args splitting.
 */
export function parseSmartMcpInput(raw: string): SmartMcpParseResult | null {
  const text = raw.trim();
  if (!text) return null;
  return (
    parseDeepLink(text) ??
    parseJsonMcp(text) ??
    parseTomlMcp(text) ??
    parseCodexOrClaudeCli(text) ??
    parseDirectUrl(text) ??
    parseStdioCli(text)
  );
}
