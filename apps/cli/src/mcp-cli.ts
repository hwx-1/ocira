import {
  parseSmartMcpInput,
  type BotMcpConnectorBinding,
  type BotMcpServerConfig,
  type McpAuthStatusView,
  type McpPersistentGrantView,
  type UserMcpRuntimeStatus
} from "@myagent/protocol-sdk";
import { CliRpcClient } from "./rpc-client.js";

export interface McpCliRpc {
  call<T = unknown>(method: string, params?: Record<string, unknown>): Promise<T>;
}

export interface McpCliIo {
  stdout: (line: string) => void;
  stderr: (line: string) => void;
}

export interface ParsedMcpAddArgs {
  botId?: string;
  name?: string;
  url?: string;
  transport?: "http" | "stdio";
  bearerTokenEnvVar?: string;
  headers: Record<string, string>;
  env: Record<string, string>;
  commandArgs?: string[];
  positional: string[];
  yes: boolean;
  json: boolean;
}

const DEFAULT_IO: McpCliIo = {
  stdout: (line) => process.stdout.write(line + "\n"),
  stderr: (line) => process.stderr.write(line + "\n")
};

export function formatMcpHelp(): string {
  return [
    "用法: myagent mcp <command> [options]",
    "",
    "命令:",
    "  list [--bot <botId>] [--json]",
    "      列出全局（或指定 Bot 的）MCP 服务、凭证库状态与连接状态",
    "",
    "  add <name-or-url-or-config> [url] [options] [-- <command> <args...>]",
    "      零参数添加或导入 MCP（支持 URL、Deep Link、JSON、Codex TOML、stdio 命令）",
    "      选项:",
    "        --bot <botId>                  绑定到指定 Bot（默认全局）",
    "        --name <name>                  显式指定服务名称",
    "        --url <url>                    远程 Streamable HTTP / SSE 地址",
    "        --transport <http|stdio>       显式指定传输类型",
    "        --bearer-token-env-var <VAR>   指定承载 Bearer Token 的环境变量名（对齐 Codex）",
    "        --header <KEY=VALUE|KEY:VAL>   添加安全自定义 HTTP 请求头（存入 0600 凭证库）",
    "        --env <KEY=VALUE>              添加 stdio 环境变量（存入 0600 凭证库）",
    "        --yes, -y                      确认启动本地 stdio MCP 命令",
    "        --json                         以 JSON 格式输出",
    "",
    "  remove <name-or-id> [--bot <botId>] [--json]",
    "      移除指定 MCP 服务并清理其凭证库条目",
    "",
    "  probe <url> [--json]",
    "      实时探测远程 MCP 端点（Streamable HTTP / Legacy SSE / OAuth CIMD & DCR）",
    "",
    "  sync [--apply] [--editor <name>] [--bot <botId>] [--json]",
    "      扫描并一键导入 Codex / Claude / Cursor / Windsurf / Antigravity / VS Code / Trae 的 MCP",
    "",
    "  search <query> [--limit <n>] [--json]",
    "      搜索官方 MCP Registry (registry.modelcontextprotocol.io)",
    "",
    "  login <preset-or-server> [--no-browser] [--json]",
    "      全自动授权 MCP（复用本机钥匙串/gh CLI/.env/其他编辑器凭证，或一键唤起浏览器 OAuth）",
    "",
    "  grants [--revoke <id> | --clear] [--json]",
    "      查看或撤销 SQLite 持久化的 MCP 工具授权规则",
    "",
    "示例:",
    "  myagent mcp add https://mcp.linear.app/mcp",
    "  myagent mcp add linear https://mcp.linear.app/mcp --bearer-token-env-var LINEAR_API_KEY",
    "  myagent mcp add fs --yes -- npx -y @modelcontextprotocol/server-filesystem /tmp/work",
    "  myagent mcp sync --apply --editor codex",
    "  myagent mcp search github"
  ].join("\n");
}

function splitKeyValue(raw: string, allowColon: boolean): [string, string] | null {
  const eqIdx = raw.indexOf("=");
  const colonIdx = allowColon ? raw.indexOf(":") : -1;
  const idx = eqIdx === -1 ? colonIdx : colonIdx === -1 ? eqIdx : Math.min(eqIdx, colonIdx);
  if (idx <= 0) return null;
  const key = raw.slice(0, idx).trim();
  const value = raw.slice(idx + 1).trim();
  if (!key || !value) return null;
  return [key, value];
}

export function parseMcpAddArgs(argv: string[]): ParsedMcpAddArgs {
  const result: ParsedMcpAddArgs = {
    headers: {},
    env: {},
    positional: [],
    yes: false,
    json: false
  };

  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (token === "--") {
      result.commandArgs = argv.slice(i + 1);
      break;
    }
    if (token === "--yes" || token === "-y") {
      result.yes = true;
      continue;
    }
    if (token === "--json") {
      result.json = true;
      continue;
    }
    if (token === "--bot" && i + 1 < argv.length) {
      result.botId = argv[++i];
      continue;
    }
    if (token === "--name" && i + 1 < argv.length) {
      result.name = argv[++i];
      continue;
    }
    if (token === "--url" && i + 1 < argv.length) {
      result.url = argv[++i];
      continue;
    }
    if (token === "--transport" && i + 1 < argv.length) {
      const next = argv[++i];
      if (next === "http" || next === "stdio") result.transport = next;
      else throw new Error(`不支持的 --transport 值: ${next}（可选 http 或 stdio）`);
      continue;
    }
    if (token === "--bearer-token-env-var" && i + 1 < argv.length) {
      result.bearerTokenEnvVar = argv[++i];
      continue;
    }
    if ((token === "--header" || token === "-H") && i + 1 < argv.length) {
      const pair = splitKeyValue(argv[++i], true);
      if (!pair) throw new Error("无效的 --header 参数，格式应为 KEY=VALUE 或 KEY:VALUE");
      result.headers[pair[0]] = pair[1];
      continue;
    }
    if ((token === "--env" || token === "-e") && i + 1 < argv.length) {
      const pair = splitKeyValue(argv[++i], false);
      if (!pair) throw new Error("无效的 --env 参数，格式应为 KEY=VALUE");
      result.env[pair[0]] = pair[1];
      continue;
    }
    if (token.startsWith("--")) {
      throw new Error(`未知选项: ${token}`);
    }
    result.positional.push(token);
  }

  return result;
}

function takeFlagValue(argv: string[], flag: string): string | undefined {
  const idx = argv.indexOf(flag);
  if (idx === -1 || idx + 1 >= argv.length) return undefined;
  return argv[idx + 1];
}

function hasFlag(argv: string[], ...flags: string[]): boolean {
  return flags.some((f) => argv.includes(f));
}

function authSummary(auth?: McpAuthStatusView): string {
  if (!auth) return "none";
  const tags: string[] = [];
  if (auth.hasOAuthToken) tags.push("oauth");
  if (auth.hasBearerToken) tags.push("bearer");
  if (auth.envKeys?.length) tags.push(`env:${auth.envKeys.length}`);
  if (auth.headerKeys?.length) tags.push(`headers:${auth.headerKeys.length}`);
  if (auth.accounts?.length) tags.push(`accounts:${auth.accounts.length}`);
  return tags.length ? tags.join(",") : "none";
}

async function handleList(rpc: McpCliRpc, argv: string[], io: McpCliIo): Promise<number> {
  const botId = takeFlagValue(argv, "--bot");
  const json = hasFlag(argv, "--json");

  if (botId) {
    const res = await rpc.call<{
      servers: BotMcpServerConfig[];
      auth?: Record<string, McpAuthStatusView>;
      globalConnectors?: Array<{
        server: BotMcpServerConfig;
        auth?: McpAuthStatusView;
        binding?: BotMcpConnectorBinding;
        overriddenByBot?: boolean;
      }>;
      blocker?: string;
    }>("bot.mcp.list", { botId });
    if (json) {
      io.stdout(JSON.stringify(res, null, 2));
      return 0;
    }
    if (res.blocker) io.stdout(`[注意] 当前策略限制: ${res.blocker}`);
    io.stdout(`Bot ${botId} 专属 MCP (${res.servers.length}):`);
    for (const s of res.servers) {
      const target = s.transport === "http" ? s.url : [s.command, ...(s.args ?? [])].join(" ");
      io.stdout(`  - ${s.name} (${s.id}) [${s.transport}] ${s.enabled ? "enabled" : "disabled"} auth=${authSummary(res.auth?.[s.id])} -> ${target}`);
    }
    if (res.globalConnectors?.length) {
      io.stdout(`全局连接器绑定 (${res.globalConnectors.length}):`);
      for (const g of res.globalConnectors) {
        const state = g.overriddenByBot ? "overridden" : g.binding?.enabled === false ? "muted" : "enabled";
        const acct = g.binding?.accountId ? ` account=${g.binding.accountId}` : "";
        io.stdout(`  - ${g.server.name} (${g.server.id}) [${g.server.transport}] ${state}${acct}`);
      }
    }
    return 0;
  }

  const res = await rpc.call<{
    servers: BotMcpServerConfig[];
    auth?: Record<string, McpAuthStatusView>;
    runtime?: Record<string, UserMcpRuntimeStatus>;
    blocker?: string;
  }>("user.mcp.list", {});
  if (json) {
    io.stdout(JSON.stringify(res, null, 2));
    return 0;
  }
  if (res.blocker) io.stdout(`[注意] 当前策略限制: ${res.blocker}`);
  if (!res.servers.length) {
    io.stdout("尚未配置任何全局 MCP 服务。可运行 `myagent mcp add <url>` 或 `myagent mcp sync --apply` 导入。");
    return 0;
  }
  io.stdout(`全局 MCP 服务 (${res.servers.length}):`);
  for (const s of res.servers) {
    const target = s.transport === "http" ? s.url : [s.command, ...(s.args ?? [])].join(" ");
    const rt = res.runtime?.[s.id];
    const rtText = rt?.state === "connected" ? `connected(${rt.toolCount ?? 0} tools)` : rt?.state ?? "idle";
    io.stdout(`  - ${s.name} (${s.id}) [${s.transport}] ${s.enabled ? "enabled" : "disabled"} status=${rtText} auth=${authSummary(res.auth?.[s.id])} -> ${target}`);
  }
  return 0;
}

async function handleAdd(rpc: McpCliRpc, argv: string[], io: McpCliIo): Promise<number> {
  const parsed = parseMcpAddArgs(argv);

  // Case 1: Explicit `-- <command> <args...>` stdio command
  if (parsed.commandArgs && parsed.commandArgs.length > 0) {
    if (!parsed.yes) {
      throw new Error("添加本地 stdio MCP 命令前需要传入 --yes 确认允许在本机执行命令");
    }
    const [command, ...args] = parsed.commandArgs;
    const name = parsed.name ?? parsed.positional[0] ?? command;
    const saved = await rpc.call<BotMcpServerConfig>(parsed.botId ? "bot.mcp.save" : "user.mcp.save", {
      ...(parsed.botId ? { botId: parsed.botId } : {}),
      name,
      transport: "stdio",
      command,
      args,
      enabled: true,
      sourceKind: "manual"
    });
    if (Object.keys(parsed.env).length) {
      await rpc.call("mcp.auth.save", { serverId: saved.id, env: parsed.env });
    }
    if (parsed.json) io.stdout(JSON.stringify({ server: saved, savedEnvKeys: Object.keys(parsed.env) }, null, 2));
    else io.stdout(`已添加 stdio MCP: ${saved.name} (${saved.id}) -> ${[command, ...args].join(" ")}`);
    return 0;
  }

  // Case 2: Explicit URL (`--url` or `<name> <https://...>`)
  let explicitUrl = parsed.url;
  let explicitName = parsed.name;
  if (!explicitUrl && parsed.positional.length === 2 && /^https?:\/\//i.test(parsed.positional[1])) {
    explicitName = explicitName ?? parsed.positional[0];
    explicitUrl = parsed.positional[1];
  }

  if (explicitUrl) {
    const inferred = parseSmartMcpInput(explicitUrl)?.servers[0];
    const name = explicitName ?? inferred?.name ?? "MCP";
    let bearerToken: string | undefined;
    const cleanHeaders: Record<string, string> = {};
    for (const [k, v] of Object.entries(parsed.headers)) {
      if (k.toLowerCase() === "authorization" && /^bearer\s+/i.test(v)) {
        bearerToken = v.replace(/^bearer\s+/i, "").trim();
      } else {
        cleanHeaders[k] = v;
      }
    }
    const saved = await rpc.call<BotMcpServerConfig>(parsed.botId ? "bot.mcp.save" : "user.mcp.save", {
      ...(parsed.botId ? { botId: parsed.botId } : {}),
      name,
      transport: "http",
      url: explicitUrl,
      enabled: true,
      ...(Object.keys(cleanHeaders).length ? { headerKeys: Object.keys(cleanHeaders) } : {}),
      ...(parsed.bearerTokenEnvVar ? { bearerTokenEnvVar: parsed.bearerTokenEnvVar } : {}),
      sourceKind: "manual"
    });
    if (bearerToken || Object.keys(cleanHeaders).length) {
      await rpc.call("mcp.auth.save", {
        url: explicitUrl,
        ...(bearerToken ? { bearerToken } : {}),
        ...(Object.keys(cleanHeaders).length ? { headers: cleanHeaders } : {})
      });
    }
    if (parsed.json) io.stdout(JSON.stringify({ server: saved }, null, 2));
    else io.stdout(`已添加 HTTP MCP: ${saved.name} (${saved.id}) -> ${saved.url}`);
    return 0;
  }

  // Case 3: Universal smart-import (URL, Deep Link, JSON, Codex TOML, `npx ...`, `codex mcp add ...`, etc.)
  const rawInput = parsed.positional.join(" ").trim();
  if (!rawInput) {
    throw new Error("请提供 MCP URL、配置片段或 `-- <command> <args...>`；运行 `myagent mcp --help` 查看示例");
  }
  const preview = parseSmartMcpInput(rawInput);
  if (!preview || !preview.servers.length) {
    throw new Error("未能识别为有效的 MCP 配置，请检查输入格式或使用 `--url <url>` / `-- <command>`");
  }
  const hasStdio = preview.servers.some((s) => s.transport === "stdio");
  if (hasStdio && !parsed.yes) {
    throw new Error("检测到本地 stdio MCP 命令，请追加 --yes 确认允许启动本机命令");
  }
  const applied = await rpc.call<{
    format: string;
    servers: BotMcpServerConfig[];
    importedSecrets: number;
    warnings?: string[];
  }>("mcp.import.apply", {
    input: rawInput,
    confirmed: parsed.yes,
    ...(parsed.botId ? { botId: parsed.botId } : {})
  });
  if (parsed.json) {
    io.stdout(JSON.stringify(applied, null, 2));
  } else {
    io.stdout(`已通过 ${applied.format} 导入 ${applied.servers.length} 个 MCP 服务（安全凭证库写入 ${applied.importedSecrets} 项）：`);
    for (const s of applied.servers) {
      io.stdout(`  - ${s.name} (${s.id}) [${s.transport}]`);
    }
  }
  return 0;
}

async function handleRemove(rpc: McpCliRpc, argv: string[], io: McpCliIo): Promise<number> {
  const botId = takeFlagValue(argv, "--bot");
  const json = hasFlag(argv, "--json");
  const target = argv.find((a, idx) => !a.startsWith("-") && (idx === 0 || argv[idx - 1] !== "--bot"));
  if (!target) throw new Error("请指定要删除的 MCP 服务名称或 ID");

  const list = botId
    ? (await rpc.call<{ servers: BotMcpServerConfig[] }>("bot.mcp.list", { botId })).servers
    : (await rpc.call<{ servers: BotMcpServerConfig[] }>("user.mcp.list", {})).servers;
  const matched = list.find((s) => s.id === target || s.name.toLowerCase() === target.toLowerCase());
  if (!matched) throw new Error(`未找到名为或 ID 为 "${target}" 的 MCP 服务`);

  const res = await rpc.call<{ deleted: boolean }>(botId ? "bot.mcp.delete" : "user.mcp.delete", {
    ...(botId ? { botId } : {}),
    id: matched.id
  });
  if (json) io.stdout(JSON.stringify({ id: matched.id, name: matched.name, ...res }, null, 2));
  else io.stdout(`已移除 MCP 服务: ${matched.name} (${matched.id})`);
  return 0;
}

async function handleProbe(rpc: McpCliRpc, argv: string[], io: McpCliIo): Promise<number> {
  const json = hasFlag(argv, "--json");
  const url = argv.find((a) => !a.startsWith("-"));
  if (!url) throw new Error("请提供要探测的 MCP HTTP URL");
  const probe = await rpc.call<Record<string, unknown>>("mcp.probe", { url });
  if (json) {
    io.stdout(JSON.stringify(probe, null, 2));
  } else {
    io.stdout(`端点探测结果 (${url}):`);
    io.stdout(JSON.stringify(probe, null, 2));
  }
  return 0;
}

async function handleSync(rpc: McpCliRpc, argv: string[], io: McpCliIo): Promise<number> {
  const apply = hasFlag(argv, "--apply");
  const editorFilter = takeFlagValue(argv, "--editor")?.toLowerCase();
  const botId = takeFlagValue(argv, "--bot");
  const json = hasFlag(argv, "--json");

  const discovered = await rpc.call<{
    items: Array<{
      editor: string;
      editorLabel: string;
      configPath: string;
      serverName: string;
      transport: "http" | "stdio";
      alreadyConfigured?: boolean;
      target?: string;
    }>;
  }>("mcp.external.discover", { ...(botId ? { botId } : {}) });

  const items = discovered.items.filter(
    (item) => !editorFilter || item.editor.toLowerCase() === editorFilter || item.editorLabel.toLowerCase().includes(editorFilter)
  );

  if (!apply) {
    if (json) {
      io.stdout(JSON.stringify({ items }, null, 2));
    } else if (!items.length) {
      io.stdout("未在本机外部编辑器配置中发现可同步的 MCP 服务。");
    } else {
      io.stdout(`发现 ${items.length} 个外部编辑器 MCP 服务（追加 --apply 一键导入）：`);
      for (const item of items) {
        const tag = item.alreadyConfigured ? " [已配置]" : "";
        io.stdout(`  - [${item.editorLabel}] ${item.serverName} (${item.transport})${tag} <- ${item.configPath}`);
      }
    }
    return 0;
  }

  const toImport = items.filter((item) => !item.alreadyConfigured);
  if (!toImport.length) {
    if (json) io.stdout(JSON.stringify({ imported: [], errors: [] }, null, 2));
    else io.stdout("所有发现的外部 MCP 服务均已配置，无需重复导入。");
    return 0;
  }

  const imported = await rpc.call<{
    imported: Array<{ server: BotMcpServerConfig; migratedSecrets: number }>;
    errors: Array<{ serverName: string; error: string }>;
  }>("mcp.external.import", {
    ...(botId ? { botId } : {}),
    items: toImport.map((item) => ({ configPath: item.configPath, serverName: item.serverName }))
  });
  if (json) {
    io.stdout(JSON.stringify(imported, null, 2));
  } else {
    io.stdout(`已导入 ${imported.imported.length} 个 MCP 服务，失败 ${imported.errors.length} 个：`);
    for (const row of imported.imported) {
      io.stdout(`  + ${row.server.name} (${row.server.id}) [迁移安全凭证 ${row.migratedSecrets} 项]`);
    }
    for (const err of imported.errors) {
      io.stderr(`  ! ${err.serverName}: ${err.error}`);
    }
  }
  return imported.errors.length > 0 && imported.imported.length === 0 ? 1 : 0;
}

async function handleSearch(rpc: McpCliRpc, argv: string[], io: McpCliIo): Promise<number> {
  const json = hasFlag(argv, "--json");
  const limitRaw = takeFlagValue(argv, "--limit");
  const limit = limitRaw ? Number(limitRaw) : 12;
  const queryParts: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--json") continue;
    if (argv[i] === "--limit") { i++; continue; }
    queryParts.push(argv[i]);
  }
  const query = queryParts.join(" ").trim();
  const res = await rpc.call<{
    items: Array<{ id: string; name: string; description?: string; transport?: string; installInput?: string }>;
    error?: string;
  }>("mcp.registry.search", { query, ...(Number.isFinite(limit) && limit > 0 ? { limit } : {}) });

  if (json) {
    io.stdout(JSON.stringify(res, null, 2));
    return 0;
  }
  if (res.error) {
    io.stderr(`搜索失败: ${res.error}`);
    return 1;
  }
  if (!res.items?.length) {
    io.stdout("官方 MCP Registry 未找到匹配项。");
    return 0;
  }
  io.stdout(`官方 MCP Registry 结果 (${res.items.length}):`);
  for (const item of res.items) {
    io.stdout(`  - ${item.name}${item.transport ? ` [${item.transport}]` : ""}`);
    if (item.description) io.stdout(`      ${item.description}`);
    if (item.installInput) io.stdout(`      安装: myagent mcp add ${JSON.stringify(item.installInput)}`);
  }
  return 0;
}

async function handleGrants(rpc: McpCliRpc, argv: string[], io: McpCliIo): Promise<number> {
  const json = hasFlag(argv, "--json");
  const revokeId = takeFlagValue(argv, "--revoke");
  const clearAll = hasFlag(argv, "--clear");

  if (clearAll) {
    const res = await rpc.call<{ revoked: boolean; cleared: number }>("mcp.grants.revoke", { clearAll: true });
    if (json) io.stdout(JSON.stringify(res, null, 2));
    else io.stdout(`已清空全部持久 MCP 授权规则（共 ${res.cleared} 条）。`);
    return 0;
  }
  if (revokeId) {
    const res = await rpc.call<{ revoked: boolean }>("mcp.grants.revoke", { id: revokeId });
    if (json) io.stdout(JSON.stringify(res, null, 2));
    else io.stdout(res.revoked ? `已撤销授权规则 ${revokeId}。` : `未找到授权规则 ${revokeId}。`);
    return res.revoked ? 0 : 1;
  }

  const res = await rpc.call<{ grants: McpPersistentGrantView[] }>("mcp.grants.list", {});
  if (json) {
    io.stdout(JSON.stringify(res, null, 2));
    return 0;
  }
  if (!res.grants?.length) {
    io.stdout("当前没有任何持久化 MCP 授权规则。");
    return 0;
  }
  io.stdout(`持久化 MCP 授权规则 (${res.grants.length}):`);
  for (const g of res.grants) {
    const detail = g.scopeKind === "server-readonly" ? "server-readonly (全部只读工具)" : `tool:${g.toolName}`;
    io.stdout(`  - ${g.id}  ${g.serverName} · ${detail}`);
  }
  return 0;
}

async function handleLogin(rpc: McpCliRpc, argv: string[], io: McpCliIo): Promise<number> {
  const json = hasFlag(argv, "--json");
  const allowBrowser = !hasFlag(argv, "--no-browser");
  const target = argv.find((a) => !a.startsWith("-"));
  if (!target) throw new Error("请指定要自动授权的 MCP 预设名或服务 ID（如 github、slack、feishu）");
  const res = await rpc.call<{
    resolved: boolean;
    source?: string;
    label?: string;
    accountLabel?: string;
    key?: string;
  }>("mcp.auth.autoDetect", {
    presetId: target,
    allowBrowser
  });
  if (json) {
    io.stdout(JSON.stringify(res, null, 2));
    return res.resolved ? 0 : 1;
  }
  if (res.resolved) {
    io.stdout(`已完成 ${target} 自动授权: ${res.label ?? res.source ?? "ok"}${res.accountLabel ? ` [${res.accountLabel}]` : ""}`);
    return 0;
  }
  io.stderr(`未能自动检测到 ${target} 的可用凭证或云端 OAuth，请检查本机登录态或云端配置。`);
  return 1;
}

export async function dispatchMcpCli(
  argv: string[],
  rpc: McpCliRpc,
  io: McpCliIo = DEFAULT_IO
): Promise<number> {
  const [sub, ...rest] = argv;
  if (!sub || sub === "help" || sub === "--help" || sub === "-h") {
    io.stdout(formatMcpHelp());
    return 0;
  }
  switch (sub) {
    case "list":
    case "ls":
      return handleList(rpc, rest, io);
    case "add":
      return handleAdd(rpc, rest, io);
    case "remove":
    case "rm":
    case "delete":
      return handleRemove(rpc, rest, io);
    case "probe":
      return handleProbe(rpc, rest, io);
    case "sync":
      return handleSync(rpc, rest, io);
    case "search":
      return handleSearch(rpc, rest, io);
    case "login":
    case "auth":
      return handleLogin(rpc, rest, io);
    case "grants":
      return handleGrants(rpc, rest, io);
    default:
      io.stderr(`未知子命令: myagent mcp ${sub}\n\n${formatMcpHelp()}`);
      return 1;
  }
}

export async function runMcpCli(argv: string[], wsUrl: string, io: McpCliIo = DEFAULT_IO): Promise<number> {
  const [sub] = argv;
  if (!sub || sub === "help" || sub === "--help" || sub === "-h") {
    io.stdout(formatMcpHelp());
    return 0;
  }
  const client = new CliRpcClient(wsUrl);
  try {
    await client.connectOnce();
    return await dispatchMcpCli(argv, client, io);
  } catch (err) {
    io.stderr(err instanceof Error ? err.message : String(err));
    return 1;
  } finally {
    client.close();
  }
}
