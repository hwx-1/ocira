/**
 * 单 Bot 专属 MCP 服务器配置存储（对标 Orca `orca bot tools add/rm/list`）。
 *
 * 保存在每个 Bot 独立目录的 `mcp.json`（`~/.myagent/bots/<safeId>/mcp.json`），
 * 与全局 MCP 配置解耦，支持按 Bot 独立启用/停用与增删，且严格禁止在配置中明文保存密钥。
 */
import { mcpEndpoint } from "../mcp/http-client.js";
import { sharedMcpPool } from "../mcp/connection-pool.js";
import { isValidSafeHttpHeaderName } from "../mcp/oauth-store.js";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { BotMcpConnectorBinding, BotMcpServerConfig, SaveBotMcpServerInput } from "@myagent/protocol-sdk";
import type { BotRow } from "../db/sqlite.js";
import { daemonConfig } from "../config.js";
import { assertNoSecretInMemory } from "../memory/privacy.js";
import { resolveBotDirectory } from "./bot-directory.js";

export const MAX_MCP_SERVERS_PER_BOT = 16;
export const MAX_USER_MCP_SERVERS = 64;

function mcpFilePath(bot: Pick<BotRow, "id" | "directory">): string {
  const dir = resolveBotDirectory(bot);
  const file = path.resolve(dir, "mcp.json");
  if (path.dirname(file) !== dir) throw new Error("非法 Bot MCP 路径");
  try {
    const stat = fs.lstatSync(file);
    if (stat.isSymbolicLink() || !stat.isFile()) throw new Error("Bot MCP 配置不能是符号链接");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
  }
  return file;
}

function userMcpFilePath(): string {
  const dir = path.resolve(daemonConfig.homeDir);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const realDir = fs.realpathSync(dir);
  const file = path.resolve(realDir, "mcp-servers.json");
  if (path.dirname(file) !== realDir) throw new Error("非法用户 MCP 路径");
  try {
    const stat = fs.lstatSync(file);
    if (stat.isSymbolicLink() || !stat.isFile()) throw new Error("用户 MCP 配置不能是符号链接");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
  }
  return file;
}

function readRawList(file: string): BotMcpServerConfig[] {
  if (!fs.existsSync(file)) return [];
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (item): item is BotMcpServerConfig =>
        Boolean(item && typeof item === "object" && typeof (item as BotMcpServerConfig).id === "string")
    );
  } catch {
    return [];
  }
}

function atomicWriteJson(file: string, data: unknown): void {
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + "\n", { encoding: "utf8", mode: 0o600, flag: "wx" });
    fs.renameSync(tmp, file);
  } finally {
    if (fs.existsSync(tmp)) {
      try { fs.unlinkSync(tmp); } catch { /* ignore */ }
    }
  }
}

function validateServerInput(input: SaveBotMcpServerInput): {
  name: string;
  transport: "stdio" | "http";
  command: string | null;
  args: string[];
  url: string | null;
  enabled: boolean;
  description: string;
  headerKeys?: string[];
  bearerTokenEnvVar?: string;
  activeAccountId?: string;
  sourceKind?: BotMcpServerConfig["sourceKind"];
} {
  const name = String(input.name ?? "").trim().slice(0, 64);
  if (!name) throw new Error("MCP 服务器名称不能为空");
  const transport = input.transport === "http" ? "http" : "stdio";
  const description = String(input.description ?? "").trim().slice(0, 240);
  const enabled = input.enabled !== false;
  const headerKeys = Array.isArray(input.headerKeys)
    ? [...new Set(input.headerKeys.map((k) => String(k ?? "").trim()).filter((k) => k && (k.toLowerCase() === "authorization" || isValidSafeHttpHeaderName(k))))].sort()
    : undefined;
  const rawBearerEnv = typeof input.bearerTokenEnvVar === "string" ? input.bearerTokenEnvVar.trim() : "";
  const bearerTokenEnvVar = rawBearerEnv && /^[A-Za-z_][A-Za-z0-9_]*$/.test(rawBearerEnv) ? rawBearerEnv : undefined;
  const rawAccountId = typeof input.activeAccountId === "string" ? input.activeAccountId.trim().slice(0, 64) : "";
  const activeAccountId = rawAccountId || undefined;
  const validSources = new Set(["catalog", "import", "external", "manual"]);
  const sourceKind = typeof input.sourceKind === "string" && validSources.has(input.sourceKind)
    ? (input.sourceKind as BotMcpServerConfig["sourceKind"])
    : undefined;

  if (transport === "http") {
    const rawUrl = String(input.url ?? "").trim();
    if (!rawUrl) throw new Error("HTTP MCP 服务器必须填写有效 URL");
    let parsed: URL;
    try {
      parsed = new URL(rawUrl);
    } catch {
      throw new Error("MCP URL 格式无效");
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      throw new Error("MCP URL 仅支持 http:// 或 https:// 协议");
    }
    if (parsed.username || parsed.password) {
      throw new Error("请勿在 MCP URL 中嵌入账号或密码");
    }
    mcpEndpoint(rawUrl);
    assertNoSecretInMemory(`${rawUrl}\n${description}`);
    return {
      name,
      transport,
      command: null,
      args: [],
      url: rawUrl,
      enabled,
      description,
      ...(headerKeys?.length ? { headerKeys } : {}),
      ...(bearerTokenEnvVar ? { bearerTokenEnvVar } : {}),
      ...(activeAccountId ? { activeAccountId } : {}),
      ...(sourceKind ? { sourceKind } : {})
    };
  }

  const command = String(input.command ?? "").trim();
  if (!command || /[\0\r\n]/.test(command)) {
    throw new Error("stdio MCP 服务器必须填写有效可执行命令");
  }
  const args = Array.isArray(input.args)
    ? input.args.map((a) => String(a ?? "").trim()).filter(Boolean).slice(0, 32)
    : [];
  assertNoSecretInMemory(`${command}\n${args.join(" ")}\n${description}`);
  return {
    name,
    transport,
    command,
    args,
    url: null,
    enabled,
    description,
    ...(activeAccountId ? { activeAccountId } : {}),
    ...(sourceKind ? { sourceKind } : {})
  };
}

function saveMcpServerToFile(
  file: string,
  input: SaveBotMcpServerInput,
  maxServers = MAX_MCP_SERVERS_PER_BOT
): BotMcpServerConfig {
  const list = readRawList(file);
  const validated = validateServerInput(input);
  const now = Date.now();
  const existingIdx = input.id
    ? list.findIndex((item) => item.id === input.id)
    : list.findIndex((item) => item.name.toLowerCase() === validated.name.toLowerCase());

  if (existingIdx === -1 && list.length >= maxServers) {
    throw new Error(
      maxServers === MAX_USER_MCP_SERVERS
        ? `全局最多配置 ${maxServers} 个 MCP 服务`
        : `单个 Bot 最多配置 ${maxServers} 个专属 MCP 工具`
    );
  }

  const record: BotMcpServerConfig =
    existingIdx >= 0
      ? {
          ...list[existingIdx],
          ...validated,
          updatedAt: now
        }
      : {
          id: `bmcp_${randomUUID().slice(0, 8)}`,
          ...validated,
          createdAt: now,
          updatedAt: now
        };

  const next = existingIdx >= 0
    ? list.map((item, idx) => (idx === existingIdx ? record : item))
    : [...list, record];
  atomicWriteJson(file, next);
  return record;
}

function filterRunnableMcpServers(
  list: BotMcpServerConfig[],
  botId: string,
  maxServers = MAX_MCP_SERVERS_PER_BOT
): BotMcpServerConfig[] {
  return list.slice(0, maxServers).flatMap(item => {
    if (item.enabled !== true || !["stdio", "http"].includes(item.transport) || !/^bmcp_[a-zA-Z0-9_-]{1,64}$/.test(item.id)) return [];
    try {
      const config = validateServerInput({ ...item, botId });
      if (config.args.some(arg => arg.includes("\0"))) return [];
      return [{ id: item.id, ...config, createdAt: item.createdAt, updatedAt: item.updatedAt }];
    } catch {
      return [];
    }
  });
}

export function listBotMcpServers(bot: Pick<BotRow, "id" | "directory">): BotMcpServerConfig[] {
  return readRawList(mcpFilePath(bot));
}

export function saveBotMcpServer(
  bot: Pick<BotRow, "id" | "directory">,
  input: SaveBotMcpServerInput
): BotMcpServerConfig {
  const record = saveMcpServerToFile(mcpFilePath(bot), input);
  sharedMcpPool.invalidateServer(record.id);
  return record;
}

export function deleteBotMcpServer(bot: Pick<BotRow, "id" | "directory">, id: string): boolean {
  const file = mcpFilePath(bot);
  const list = readRawList(file);
  const next = list.filter((item) => item.id !== id);
  if (next.length === list.length) return false;
  atomicWriteJson(file, next);
  sharedMcpPool.invalidateServer(id);
  return true;
}

/** The file can be edited outside the UI. Validate again at the process boundary. */
export function listRunnableBotMcpServers(bot: Pick<BotRow, "id" | "directory">): BotMcpServerConfig[] {
  return filterRunnableMcpServers(listBotMcpServers(bot), bot.id);
}

export function listUserMcpServers(): BotMcpServerConfig[] {
  return readRawList(userMcpFilePath());
}

export function saveUserMcpServer(input: Omit<SaveBotMcpServerInput, "botId"> & { botId?: string }): BotMcpServerConfig {
  const record = saveMcpServerToFile(userMcpFilePath(), { ...input, botId: input.botId ?? "" }, MAX_USER_MCP_SERVERS);
  sharedMcpPool.invalidateServer(record.id);
  return record;
}

export function deleteUserMcpServer(id: string): boolean {
  const file = userMcpFilePath();
  const list = readRawList(file);
  const next = list.filter((item) => item.id !== id);
  if (next.length === list.length) return false;
  atomicWriteJson(file, next);
  sharedMcpPool.invalidateServer(id);
  return true;
}

export function listRunnableUserMcpServers(): BotMcpServerConfig[] {
  return filterRunnableMcpServers(listUserMcpServers(), "", MAX_USER_MCP_SERVERS);
}

function mcpBindingsFilePath(bot: Pick<BotRow, "id" | "directory">): string {
  const dir = resolveBotDirectory(bot);
  const file = path.resolve(dir, "mcp-bindings.json");
  if (path.dirname(file) !== dir) throw new Error("非法 Bot MCP 绑定路径");
  try {
    const stat = fs.lstatSync(file);
    if (stat.isSymbolicLink() || !stat.isFile()) throw new Error("Bot MCP 绑定文件不能是符号链接");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
  }
  return file;
}

export function listBotMcpBindings(bot: Pick<BotRow, "id" | "directory">): BotMcpConnectorBinding[] {
  const file = mcpBindingsFilePath(bot);
  if (!fs.existsSync(file)) return [];
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter(
        (item): item is BotMcpConnectorBinding =>
          Boolean(item && typeof item === "object" && typeof (item as BotMcpConnectorBinding).serverId === "string")
      )
      .map((item) => ({
        serverId: String(item.serverId).trim(),
        enabled: item.enabled !== false,
        ...(typeof item.accountId === "string" && item.accountId.trim()
          ? { accountId: item.accountId.trim().slice(0, 64) }
          : {}),
        ...(typeof item.updatedAt === "number" ? { updatedAt: item.updatedAt } : {})
      }))
      .filter((item) => /^bmcp_[a-zA-Z0-9_-]{1,64}$/.test(item.serverId));
  } catch {
    return [];
  }
}

export function saveBotMcpBinding(
  bot: Pick<BotRow, "id" | "directory">,
  input: { serverId: string; enabled?: boolean; accountId?: string | null }
): BotMcpConnectorBinding {
  const serverId = String(input.serverId ?? "").trim();
  if (!/^bmcp_[a-zA-Z0-9_-]{1,64}$/.test(serverId)) {
    throw new Error("无效的全局 MCP 服务 ID");
  }
  const file = mcpBindingsFilePath(bot);
  const list = listBotMcpBindings(bot);
  const existing = list.find((item) => item.serverId === serverId);
  const enabled = input.enabled !== undefined ? Boolean(input.enabled) : existing?.enabled ?? true;
  const rawAcc =
    input.accountId === undefined
      ? existing?.accountId
      : input.accountId === null
        ? undefined
        : String(input.accountId).trim().slice(0, 64) || undefined;
  const record: BotMcpConnectorBinding = {
    serverId,
    enabled,
    ...(rawAcc ? { accountId: rawAcc } : {}),
    updatedAt: Date.now()
  };
  const next = existing
    ? list.map((item) => (item.serverId === serverId ? record : item))
    : [...list, record];
  atomicWriteJson(file, next);
  return record;
}

export function deleteBotMcpBinding(bot: Pick<BotRow, "id" | "directory">, serverId: string): boolean {
  const file = mcpBindingsFilePath(bot);
  const list = listBotMcpBindings(bot);
  const next = list.filter((item) => item.serverId !== serverId);
  if (next.length === list.length) return false;
  atomicWriteJson(file, next);
  return true;
}

export function formatBotMcpPrompt(bot: Pick<BotRow, "id" | "directory">): string {
  const enabled = listBotMcpServers(bot).filter(item => item.enabled === true).slice(0, MAX_MCP_SERVERS_PER_BOT);
  if (!enabled.length) return "";
  const lines = enabled.map(item => JSON.stringify({
    name: String(item.name).slice(0, 64),
    transport: item.transport
  }));
  return ["【Bot 专属 MCP 配置】仅表示已配置。以本轮实际工具和调用结果为准。", ...lines].join("\n");
}
