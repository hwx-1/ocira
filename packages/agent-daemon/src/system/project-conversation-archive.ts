import { createHash } from "node:crypto";
import path from "node:path";
import { z } from "zod";
import {
  PROJECT_CONVERSATION_ARCHIVE_FORMAT,
  PROJECT_CONVERSATION_ARCHIVE_VERSION,
  PROJECT_CONVERSATION_ARCHIVE_MAX_BYTES,
  type ProjectConversation,
  type ProjectConversationArchive,
  type ProjectConversationImportResult,
  type ProjectConversationSummary,
  type ProjectConversationSnapshot
} from "@myagent/protocol-sdk";
import { daemonDb, type DaemonDatabase } from "../db/sqlite.js";

const MAX_CONVERSATIONS = 500;
const MAX_MESSAGES = 5_000;
const MAX_TEXT_BYTES = 256 * 1024;
const READ_PAGE = 100;
const tooLarge = () => new Error("对话档案超过上限（4 MiB、500 个对话、5000 条消息或单条 256 KiB）");

const time = z.number().int().nonnegative().max(8_640_000_000_000_000);
const message = z.object({
  role: z.enum(["user", "assistant", "system"]),
  author: z.string().min(1).max(120).optional(),
  text: z.string().min(1).max(MAX_TEXT_BYTES),
  createdAt: time
}).strict();
const conversation = z.object({
  kind: z.enum(["task", "chat", "group"]),
  title: z.string().min(1).max(512),
  createdAt: time,
  updatedAt: time,
  archived: z.boolean().optional(),
  messages: z.array(message).min(1).max(MAX_MESSAGES)
}).strict();
const schema = z.object({
  format: z.literal(PROJECT_CONVERSATION_ARCHIVE_FORMAT),
  version: z.literal(PROJECT_CONVERSATION_ARCHIVE_VERSION),
  projectName: z.string().min(1).max(512),
  exportedAt: time,
  conversations: z.array(conversation).max(MAX_CONVERSATIONS)
}).strict();

export function parseProjectConversationArchive(raw: unknown): ProjectConversationArchive {
  let input = raw;
  if (typeof raw === "string") {
    if (raw.length > PROJECT_CONVERSATION_ARCHIVE_MAX_BYTES || Buffer.byteLength(raw, "utf8") > PROJECT_CONVERSATION_ARCHIVE_MAX_BYTES) throw tooLarge();
    try {
      input = JSON.parse(raw.replace(/^\uFEFF/, ""));
    } catch {
      throw new Error("无法读取对话档案，请选择有效的 Ocira 对话 JSON 文件");
    }
  }
  // Bound shape and aggregate inputs before Zod walks nested records or JSON.stringify allocates a full copy.
  const rows = (input as { conversations?: unknown } | null)?.conversations;
  let messageCount = 0;
  let inputTextBytes = 0;
  if (Array.isArray(rows)) {
    if (rows.length > MAX_CONVERSATIONS) throw tooLarge();
    for (const row of rows) {
      const messages = row?.messages;
      if (!Array.isArray(messages)) continue;
      messageCount += messages.length;
      if (messageCount > MAX_MESSAGES) throw tooLarge();
      for (const entry of messages) {
        if (typeof entry?.text !== "string") continue;
        if (entry.text.length > MAX_TEXT_BYTES) throw tooLarge();
        const bytes = Buffer.byteLength(entry.text, "utf8");
        inputTextBytes += bytes;
        if (bytes > MAX_TEXT_BYTES || inputTextBytes > PROJECT_CONVERSATION_ARCHIVE_MAX_BYTES) throw tooLarge();
      }
    }
  }
  const result = schema.safeParse(input);
  if (!result.success) throw new Error("不支持的 Ocira 对话档案格式、版本或字段");
  if (Buffer.byteLength(JSON.stringify(result.data), "utf8") > PROJECT_CONVERSATION_ARCHIVE_MAX_BYTES) throw tooLarge();
  return result.data;
}

function requireProject(projectPath: string, db: DaemonDatabase) {
  if (!projectPath || !path.isAbsolute(projectPath) || projectPath.includes("\0")) throw new Error("请选择已登记项目");
  const project = db.getProject(path.resolve(projectPath));
  if (!project) throw new Error("请选择已登记项目");
  return project;
}

function canonicalSnapshot(item: ProjectConversation): ProjectConversation {
  return {
    kind: item.kind,
    title: item.title,
    createdAt: item.createdAt,
    updatedAt: item.updatedAt,
    archived: item.archived ?? false,
    messages: item.messages.map(({ role, author, text, createdAt }) => ({
      role, ...(author ? { author } : {}), text, createdAt
    }))
  };
}

export function snapshotFingerprint(item: ProjectConversation): string {
  return createHash("sha256").update(JSON.stringify(canonicalSnapshot(item))).digest("hex");
}

export function exportProjectConversations(projectPath: string, db: DaemonDatabase = daemonDb): ProjectConversationArchive {
  return db.db.transaction(() => {
    const project = requireProject(projectPath, db);
    const conversations = db.readProjectConversationSources(project.path, MAX_CONVERSATIONS, MAX_MESSAGES);
    const known = new Set(conversations.map(snapshotFingerprint));
    const archive: ProjectConversationArchive = {
      format: PROJECT_CONVERSATION_ARCHIVE_FORMAT,
      version: PROJECT_CONVERSATION_ARCHIVE_VERSION,
      projectName: Array.from(project.name || "未命名项目").slice(0, 250).join(""),
      exportedAt: Date.now(),
      conversations
    };
    // Include earlier imported snapshots but avoid duplicating identical live text. Never truncate silently.
    let count = conversations.reduce((total, entry) => total + entry.messages.length, 0);
    let bytes = Buffer.byteLength(JSON.stringify(archive), "utf8");
    if (bytes > PROJECT_CONVERSATION_ARCHIVE_MAX_BYTES) throw tooLarge();
    const imports = db.listImportedProjectConversations(project.path, MAX_CONVERSATIONS + 1);
    if (imports.length > MAX_CONVERSATIONS) throw tooLarge();
    for (const summary of imports) {
      const item = db.readImportedProjectConversation(project.path, summary.id);
      if (!item) continue;
      const snapshot = canonicalSnapshot(item);
      const key = snapshotFingerprint(snapshot);
      if (known.has(key)) continue;
      known.add(key);
      count += snapshot.messages.length;
      bytes += Buffer.byteLength(JSON.stringify(snapshot), "utf8") + 1;
      if (conversations.length >= MAX_CONVERSATIONS || count > MAX_MESSAGES || bytes > PROJECT_CONVERSATION_ARCHIVE_MAX_BYTES) throw tooLarge();
      conversations.push(snapshot);
    }
    conversations.sort((a, b) => a.createdAt - b.createdAt || a.kind.localeCompare(b.kind) || a.title.localeCompare(b.title));
    return parseProjectConversationArchive(archive);
  })();
}

function importRecords(raw: unknown): Array<{ fingerprint: string; conversation: ProjectConversation }> {
  return parseProjectConversationArchive(raw).conversations.map((item) => {
    const conversation = canonicalSnapshot(item);
    return { conversation, fingerprint: snapshotFingerprint(conversation) };
  });
}

export function inspectProjectConversations(projectPath: string, archive: unknown, db: DaemonDatabase = daemonDb): ProjectConversationImportResult {
  const project = requireProject(projectPath, db);
  const records = importRecords(archive);
  const seen = db.projectConversationFingerprints(project.path, records);
  let added = 0;
  for (const { fingerprint } of records) {
    if (seen.has(fingerprint)) continue;
    seen.add(fingerprint);
    added++;
  }
  return { added, skipped: records.length - added };
}

export function importProjectConversations(projectPath: string, archive: unknown, db: DaemonDatabase = daemonDb): ProjectConversationImportResult {
  const project = requireProject(projectPath, db);
  return db.storeProjectConversationSnapshots(project.path, importRecords(archive));
}

export function listImportedProjectConversations(
  projectPath: string, limit = READ_PAGE, before?: number, db: DaemonDatabase = daemonDb
): ProjectConversationSummary[] {
  const project = requireProject(projectPath, db);
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > READ_PAGE) throw new Error("档案分页大小必须为 1–100");
  if (before !== undefined && (!Number.isSafeInteger(before) || before < 1)) throw new Error("无效的档案分页游标");
  return db.listImportedProjectConversations(project.path, limit, before);
}

export function readImportedProjectConversation(
  projectPath: string, id: string, db: DaemonDatabase = daemonDb
): ProjectConversationSnapshot | undefined {
  return db.readImportedProjectConversation(requireProject(projectPath, db).path, id);
}

export function deleteImportedProjectConversation(projectPath: string, id: string, db: DaemonDatabase = daemonDb): boolean {
  return db.deleteImportedProjectConversation(requireProject(projectPath, db).path, id);
}
