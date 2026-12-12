import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { daemonDb } from "../db/sqlite.js";

/**
 * 外部工具会话历史导入（设置页「个人设置 → 导入」）：
 * 把 Claude Code / Cursor 的本地会话历史导入本机对话库，导入后与本机对话一样可搜索、可归档。
 *
 * 只读解析外部数据源，绝不写回外部文件：
 * - Claude Code：~/.claude/projects/<项目>/<sessionId>.jsonl（user / assistant 行的 message.content 文本部分）；
 * - Cursor：全局 state.vscdb 的 composerHeaders + cursorDiskKV（bubbleId:<composerId>:<bubbleId>，
 *   type 1 = 用户、2 = 助手，text 为正文）。
 * 导入按「工具 + 外部会话 id」派生固定会话 id，重复导入不会产生副本。
 */

const nodeRequire = createRequire(import.meta.url);

export type ExternalTool = "codex" | "claude-code" | "cursor";

export interface ExternalSession {
  tool: ExternalTool;
  id: string;
  title: string;
  projectPath: string | null;
  messageCount: number;
  updatedAt: number;
  /** 已经导入过本机对话库 */
  imported: boolean;
}

export interface ExternalToolScan {
  tool: ExternalTool;
  available: boolean;
  /** 不可用时给出明确原因（例如目录不存在 / 表结构不匹配） */
  detail: string;
  sessions: ExternalSession[];
}

interface ParsedMessage {
  role: "user" | "assistant";
  text: string;
}

interface ParsedSession {
  title: string;
  projectPath: string | null;
  updatedAt: number;
  messages: ParsedMessage[];
}

const MAX_SCAN_SESSIONS = 60;
const MAX_IMPORT_MESSAGES = 500;
const MAX_MESSAGE_CHARS = 20_000;
const MAX_FILE_BYTES = 16 * 1024 * 1024;

const TOOL_LABEL: Record<ExternalTool, string> = {
  codex: "Codex",
  "claude-code": "Claude Code",
  cursor: "Cursor"
};

function externalSessionId(tool: ExternalTool, id: string): string {
  return `cs_ext_${createHash("sha256").update(`${tool}:${id}`).digest("hex").slice(0, 16)}`;
}

function clamp(text: string): string {
  const trimmed = text.trim();
  return trimmed.length > MAX_MESSAGE_CHARS ? `${trimmed.slice(0, MAX_MESSAGE_CHARS)}\n…(已截断)` : trimmed;
}

// ---------- Codex ----------

const CODEX_SESSIONS_DIR = path.join(os.homedir(), ".codex", "sessions");
const CODEX_ARCHIVED_DIR = path.join(os.homedir(), ".codex", "archived_sessions");

function collectJsonlRecursive(dir: string, out: { file: string; mtimeMs: number; size: number }[], depth = 0) {
  if (depth > 4 || !fs.existsSync(dir)) return;
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      collectJsonlRecursive(full, out, depth + 1);
    } else if (entry.isFile() && entry.name.endsWith(".jsonl")) {
      try {
        const stat = fs.statSync(full);
        out.push({ file: full, mtimeMs: stat.mtimeMs, size: stat.size });
      } catch {
        /* 跳过不可读文件 */
      }
    }
  }
}

function codexFiles(): { file: string; mtimeMs: number; size: number }[] {
  const out: { file: string; mtimeMs: number; size: number }[] = [];
  collectJsonlRecursive(CODEX_SESSIONS_DIR, out);
  collectJsonlRecursive(CODEX_ARCHIVED_DIR, out);
  return out.sort((a, b) => b.mtimeMs - a.mtimeMs);
}

function codexContentText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter(
      (part): part is { type?: string; text?: string } =>
        Boolean(part) &&
        typeof part === "object" &&
        typeof (part as { text?: unknown }).text === "string" &&
        (!("type" in part) ||
          part.type === "input_text" ||
          part.type === "output_text" ||
          part.type === "text")
    )
    .map((part) => part.text ?? "")
    .join("\n");
}

function isCodexSystemWrapper(text: string): boolean {
  const t = text.trim();
  return (
    t.startsWith("<environment_context>") ||
    t.startsWith("<permissions instructions>") ||
    t.startsWith("<collaboration_mode>") ||
    t.startsWith("# AGENTS.md") ||
    t.startsWith("<INSTRUCTIONS>")
  );
}

function parseCodexSession(file: string, fallbackUpdatedAt: number): ParsedSession & { id: string } {
  const messages: ParsedMessage[] = [];
  let sessionId = path.basename(file, ".jsonl");
  let projectPath: string | null = null;
  let updatedAt = fallbackUpdatedAt;

  const lines = fs.readFileSync(file, "utf8").split("\n");
  for (const line of lines) {
    if (!line.trim()) continue;
    let row: Record<string, any>;
    try {
      row = JSON.parse(line) as Record<string, any>;
    } catch {
      continue;
    }
    if (typeof row.timestamp === "string") {
      const ts = Date.parse(row.timestamp);
      if (Number.isFinite(ts) && ts > updatedAt) updatedAt = ts;
    }
    if (row.type === "session_meta" && row.payload) {
      const metaId = row.payload.session_id ?? row.payload.id;
      if (typeof metaId === "string" && metaId.trim()) sessionId = metaId.trim();
      if (!projectPath && typeof row.payload.cwd === "string" && row.payload.cwd.trim()) {
        projectPath = row.payload.cwd.trim();
      }
      continue;
    }
    if (
      row.type === "response_item" &&
      row.payload?.type === "message" &&
      (row.payload.role === "user" || row.payload.role === "assistant")
    ) {
      const raw = codexContentText(row.payload.content);
      if (!raw || (row.payload.role === "user" && isCodexSystemWrapper(raw))) continue;
      const text = clamp(raw);
      if (!text) continue;
      messages.push({ role: row.payload.role, text });
      if (messages.length >= MAX_IMPORT_MESSAGES) break;
      continue;
    }
    if (row.type === "event_msg" && row.payload) {
      if (row.payload.type === "user_message" && typeof row.payload.message === "string") {
        const text = clamp(row.payload.message);
        if (text && !isCodexSystemWrapper(text)) messages.push({ role: "user", text });
      } else if (row.payload.type === "agent_message" && typeof row.payload.message === "string") {
        const text = clamp(row.payload.message);
        if (text) messages.push({ role: "assistant", text });
      }
      if (messages.length >= MAX_IMPORT_MESSAGES) break;
    }
  }

  const firstUser = messages.find((m) => m.role === "user");
  const title = firstUser
    ? firstUser.text.replace(/\s+/g, " ").trim().slice(0, 48)
    : "Codex 会话";
  return { id: sessionId, title, projectPath, updatedAt, messages };
}

export function scanCodexSessions(): ExternalToolScan {
  const hasDir = fs.existsSync(CODEX_SESSIONS_DIR) || fs.existsSync(CODEX_ARCHIVED_DIR);
  if (!hasDir) {
    return { tool: "codex", available: false, detail: `未找到 Codex 会话目录: ${CODEX_SESSIONS_DIR}`, sessions: [] };
  }
  const files = codexFiles().slice(0, MAX_SCAN_SESSIONS);
  const seenIds = new Set<string>();
  const sessions: ExternalSession[] = [];
  for (const item of files) {
    if (item.size > MAX_FILE_BYTES) continue;
    try {
      const parsed = parseCodexSession(item.file, item.mtimeMs);
      if (parsed.messages.length === 0 || seenIds.has(parsed.id)) continue;
      seenIds.add(parsed.id);
      sessions.push({
        tool: "codex",
        id: parsed.id,
        title: parsed.title,
        projectPath: parsed.projectPath,
        messageCount: parsed.messages.length,
        updatedAt: parsed.updatedAt,
        imported: Boolean(daemonDb.getChatSession(externalSessionId("codex", parsed.id)))
      });
    } catch {
      /* 单个文件解析失败不影响其余会话 */
    }
  }
  return {
    tool: "codex",
    available: true,
    detail: CODEX_SESSIONS_DIR,
    sessions
  };
}

// ---------- Claude Code ----------

const CLAUDE_PROJECTS_DIR = path.join(os.homedir(), ".claude", "projects");

function claudeFiles(): { file: string; mtimeMs: number; size: number }[] {
  if (!fs.existsSync(CLAUDE_PROJECTS_DIR)) return [];
  const out: { file: string; mtimeMs: number; size: number }[] = [];
  for (const dir of fs.readdirSync(CLAUDE_PROJECTS_DIR)) {
    const full = path.join(CLAUDE_PROJECTS_DIR, dir);
    let stat: fs.Stats;
    try {
      stat = fs.statSync(full);
    } catch {
      continue;
    }
    if (!stat.isDirectory()) continue;
    for (const name of fs.readdirSync(full)) {
      if (!name.endsWith(".jsonl")) continue;
      const file = path.join(full, name);
      try {
        const fstat = fs.statSync(file);
        out.push({ file, mtimeMs: fstat.mtimeMs, size: fstat.size });
      } catch {
        /* 读不到的文件直接跳过 */
      }
    }
  }
  return out.sort((a, b) => b.mtimeMs - a.mtimeMs);
}

/** message.content 可能是字符串，也可能是 parts 数组；只取文本部分（工具调用 / 工具结果不导入） */
function claudeText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((part): part is { type: string; text: string } => Boolean(part) && part.type === "text" && typeof part.text === "string")
    .map((part) => part.text)
    .join("\n");
}

function parseClaudeSession(file: string, fallbackUpdatedAt: number): ParsedSession {
  const messages: ParsedMessage[] = [];
  let title = "";
  let projectPath: string | null = null;
  let updatedAt = fallbackUpdatedAt;

  const lines = fs.readFileSync(file, "utf8").split("\n");
  for (const line of lines) {
    if (!line.trim()) continue;
    let row: Record<string, any>;
    try {
      row = JSON.parse(line) as Record<string, any>;
    } catch {
      continue;
    }
    if (row.type === "custom-title" && typeof row.customTitle === "string" && row.customTitle.trim()) {
      title = row.customTitle.trim();
    }
    if (!projectPath && typeof row.cwd === "string" && row.cwd) projectPath = row.cwd;
    if (typeof row.timestamp === "string") {
      const ts = Date.parse(row.timestamp);
      if (Number.isFinite(ts) && ts > updatedAt) updatedAt = ts;
    }
    if (row.type !== "user" && row.type !== "assistant") continue;
    // 子代理旁路会话不导入，避免把内部拆解灌进对话库
    if (row.isSidechain === true) continue;
    const text = clamp(claudeText(row.message?.content));
    if (!text) continue;
    messages.push({ role: row.type === "user" ? "user" : "assistant", text });
    if (messages.length >= MAX_IMPORT_MESSAGES) break;
  }

  if (!title) {
    const firstUser = messages.find((m) => m.role === "user");
    title = firstUser ? firstUser.text.slice(0, 40) : "Claude Code 会话";
  }
  return { title, projectPath, updatedAt, messages };
}

function scanClaudeCode(): ExternalToolScan {
  if (!fs.existsSync(CLAUDE_PROJECTS_DIR)) {
    return { tool: "claude-code", available: false, detail: `未找到 Claude Code 历史目录: ${CLAUDE_PROJECTS_DIR}`, sessions: [] };
  }
  const files = claudeFiles().slice(0, MAX_SCAN_SESSIONS);
  const sessions: ExternalSession[] = [];
  for (const item of files) {
    if (item.size > MAX_FILE_BYTES) continue;
    try {
      const parsed = parseClaudeSession(item.file, item.mtimeMs);
      if (parsed.messages.length === 0) continue;
      const id = path.basename(item.file, ".jsonl");
      sessions.push({
        tool: "claude-code",
        id,
        title: parsed.title,
        projectPath: parsed.projectPath,
        messageCount: parsed.messages.length,
        updatedAt: parsed.updatedAt,
        imported: Boolean(daemonDb.getChatSession(externalSessionId("claude-code", id)))
      });
    } catch {
      /* 单个文件解析失败不影响其余会话 */
    }
  }
  return {
    tool: "claude-code",
    available: true,
    detail: `${CLAUDE_PROJECTS_DIR}（扫描最近 ${files.length} 个会话文件）`,
    sessions
  };
}

// ---------- Cursor ----------

function cursorDbPath(): string {
  const home = os.homedir();
  if (os.platform() === "darwin") {
    return path.join(home, "Library", "Application Support", "Cursor", "User", "globalStorage", "state.vscdb");
  }
  if (os.platform() === "win32") {
    return path.join(process.env.APPDATA ?? path.join(home, "AppData", "Roaming"), "Cursor", "User", "globalStorage", "state.vscdb");
  }
  return path.join(process.env.XDG_CONFIG_HOME ?? path.join(home, ".config"), "Cursor", "User", "globalStorage", "state.vscdb");
}

interface CursorHeaderRow {
  composerId: string;
  createdAt: number;
  lastUpdatedAt: number;
  isArchived: number;
  value: string | null;
}

function openCursorDb(): any {
  const file = cursorDbPath();
  if (process.versions.bun) {
    const { Database: BunDatabase } = nodeRequire("bun:sqlite");
    return new BunDatabase(file, { readonly: true });
  }
  const Database = nodeRequire("better-sqlite3") as new (file: string, opts: { readonly: boolean }) => any;
  return new Database(file, { readonly: true });
}

function parseCursorSession(db: any, composerId: string, header: CursorHeaderRow): ParsedSession {
  let name = "";
  try {
    const value = header.value ? (JSON.parse(header.value) as Record<string, unknown>) : {};
    if (typeof value.name === "string") name = value.name.trim();
  } catch {
    /* 头部 JSON 损坏时回落到首条用户消息 */
  }

  const rows = db
    .prepare("SELECT value FROM cursorDiskKV WHERE key LIKE ? LIMIT 400")
    .all(`bubbleId:${composerId}:%`) as { value: Buffer | string }[];
  const bubbles: { createdAt: number; message: ParsedMessage }[] = [];
  for (const row of rows) {
    let bubble: Record<string, any>;
    try {
      bubble = JSON.parse(row.value.toString()) as Record<string, any>;
    } catch {
      continue;
    }
    const text = clamp(typeof bubble.text === "string" ? bubble.text : "");
    if (!text) continue;
    const role = bubble.type === 1 ? "user" : bubble.type === 2 ? "assistant" : null;
    if (!role) continue;
    const createdAt = typeof bubble.createdAt === "string" ? Date.parse(bubble.createdAt) : 0;
    bubbles.push({ createdAt: Number.isFinite(createdAt) ? createdAt : 0, message: { role, text } });
  }
  bubbles.sort((a, b) => a.createdAt - b.createdAt);
  const messages = bubbles.slice(0, MAX_IMPORT_MESSAGES).map((b) => b.message);

  if (!name) {
    const firstUser = messages.find((m) => m.role === "user");
    name = firstUser ? firstUser.text.slice(0, 40) : "Cursor 会话";
  }
  return {
    title: name,
    projectPath: null,
    updatedAt: Number(header.lastUpdatedAt) || Number(header.createdAt) || Date.now(),
    messages
  };
}

function scanCursor(): ExternalToolScan {
  const dbPath = cursorDbPath();
  if (!fs.existsSync(dbPath)) {
    return { tool: "cursor", available: false, detail: `未找到 Cursor 数据文件: ${dbPath}`, sessions: [] };
  }
  let db: any;
  try {
    db = openCursorDb();
    const tables = new Set(
      (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[]).map((r) => r.name)
    );
    if (!tables.has("composerHeaders") || !tables.has("cursorDiskKV")) {
      return { tool: "cursor", available: false, detail: "Cursor 数据文件里没有会话表（composerHeaders / cursorDiskKV），版本可能不兼容", sessions: [] };
    }
    const headers = db
      .prepare(
        "SELECT composerId, createdAt, lastUpdatedAt, isArchived, value FROM composerHeaders WHERE composerId != 'empty-state-draft' ORDER BY lastUpdatedAt DESC LIMIT ?"
      )
      .all(MAX_SCAN_SESSIONS) as CursorHeaderRow[];

    const sessions: ExternalSession[] = [];
    for (const header of headers) {
      let name = "";
      try {
        const value = header.value ? (JSON.parse(header.value) as Record<string, unknown>) : {};
        if (value.isDraft === true) continue;
        if (typeof value.name === "string") name = value.name.trim();
      } catch {
        /* 头部损坏的会话直接跳过 */
        continue;
      }
      // 扫描阶段只数气泡条数，不解压正文（单个气泡可达数百 KB）
      const count = (
        db.prepare("SELECT COUNT(*) AS n FROM cursorDiskKV WHERE key LIKE ?").get(`bubbleId:${header.composerId}:%`) as {
          n: number;
        }
      ).n;
      if (count === 0) continue;
      sessions.push({
        tool: "cursor",
        id: header.composerId,
        title: name || "Cursor 会话",
        projectPath: null,
        messageCount: count,
        updatedAt: Number(header.lastUpdatedAt) || Number(header.createdAt) || 0,
        imported: Boolean(daemonDb.getChatSession(externalSessionId("cursor", header.composerId)))
      });
    }
    return { tool: "cursor", available: true, detail: dbPath, sessions };
  } catch (err) {
    return { tool: "cursor", available: false, detail: `读取 Cursor 数据失败: ${err instanceof Error ? err.message : String(err)}`, sessions: [] };
  } finally {
    try {
      db?.close();
    } catch {
      /* 关闭失败不影响结果 */
    }
  }
}

// ---------- 对外 API ----------

export function scanExternalSessions(): { tools: ExternalToolScan[] } {
  return { tools: [scanCodexSessions(), scanClaudeCode(), scanCursor()] };
}

export function importExternalSession(tool: ExternalTool, id: string): {
  sessionId: string;
  imported: boolean;
  messageCount: number;
  title: string;
} {
  if (!id) throw new Error("缺少外部会话 id");
  const sessionId = externalSessionId(tool, id);
  const existing = daemonDb.getChatSession(sessionId);

  let parsed: ParsedSession | null = null;
  if (tool === "codex") {
    for (const item of codexFiles()) {
      if (item.size > MAX_FILE_BYTES) continue;
      if (item.file.includes(id)) {
        const candidate = parseCodexSession(item.file, item.mtimeMs);
        if (candidate.id === id) {
          parsed = candidate;
          break;
        }
      }
    }
    if (!parsed) {
      for (const item of codexFiles().slice(0, MAX_SCAN_SESSIONS * 2)) {
        if (item.size > MAX_FILE_BYTES) continue;
        try {
          const candidate = parseCodexSession(item.file, item.mtimeMs);
          if (candidate.id === id) {
            parsed = candidate;
            break;
          }
        } catch {
          /* noop */
        }
      }
    }
    if (!parsed) throw new Error(`Codex 会话不存在: ${id}`);
  } else if (tool === "claude-code") {
    const file = claudeFiles().find((item) => path.basename(item.file, ".jsonl") === id)?.file;
    if (!file) throw new Error(`Claude Code 会话不存在: ${id}`);
    parsed = parseClaudeSession(file, Date.now());
  } else if (tool === "cursor") {
    const db = openCursorDb();
    try {
      const header = db
        .prepare("SELECT composerId, createdAt, lastUpdatedAt, isArchived, value FROM composerHeaders WHERE composerId = ?")
        .get(id) as CursorHeaderRow | undefined;
      if (!header) throw new Error(`Cursor 会话不存在: ${id}`);
      parsed = parseCursorSession(db, id, header);
    } finally {
      try {
        db.close();
      } catch {
        /* noop */
      }
    }
  } else {
    throw new Error(`不支持的外部工具: ${String(tool)}`);
  }

  if (!parsed || parsed.messages.length === 0) throw new Error("该会话没有可导入的文本消息");
  const title = `${TOOL_LABEL[tool]} · ${parsed.title}`.slice(0, 60);
  if (existing) return { sessionId, imported: false, messageCount: 0, title: existing.title };

  daemonDb.createChatSession(sessionId, title);
  for (const message of parsed.messages) {
    daemonDb.appendChatMessage({ sessionId, role: message.role, content: message.text });
  }
  return { sessionId, imported: true, messageCount: parsed.messages.length, title };
}
