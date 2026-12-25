import fs from "node:fs";
import path from "node:path";
import { isInside } from "../bot-directory.js";
import type { BotMemoryTopicView } from "@myagent/protocol-sdk";
import type { BotRow } from "../../db/sqlite.js";
import { assertNoSecretInMemory } from "../../memory/privacy.js";
import {
  BOT_FILE_MAX_BYTES,
  assertNoSymlink,
  atomicWriteFile,
  summarizeMarkdown,
  ensureBotFiles,
  readBotFile,
  saveBotFile
} from "./files.js";

function safeTopicSlug(topic: string): string {
  const cleaned = topic
    .trim()
    .replace(/\.md$/i, "")
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fa5_-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  if (!cleaned) throw new Error("主题名称不能为空，且只能包含字母、数字、中文、连字符或下划线");
  return cleaned.slice(0, 64);
}

export function listBotMemoryTopics(
  row: Pick<BotRow, "id" | "name" | "persona" | "directory">
): BotMemoryTopicView[] {
  return readBotMemoryTopics(ensureBotFiles(row));
}

function readBotMemoryTopics(directory: string): BotMemoryTopicView[] {
  const memoryRoot = path.resolve(directory, "memory");
  if (!fs.existsSync(memoryRoot)) return [];
  const items: BotMemoryTopicView[] = [];
  for (const entry of fs.readdirSync(memoryRoot, { withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith(".md") || entry.name.startsWith(".")) continue;
    const topicPath = path.resolve(memoryRoot, entry.name);
    if (!isInside(memoryRoot, topicPath) || path.dirname(topicPath) !== memoryRoot) continue;
    try {
      assertNoSymlink(topicPath);
      const stat = fs.statSync(topicPath);
      if (stat.size > BOT_FILE_MAX_BYTES) continue;
      const topic = entry.name.slice(0, -3);
      const content = fs.readFileSync(topicPath, "utf8");
      const { title, summary } = summarizeMarkdown(content, topic);
      items.push({ topic, title, path: topicPath, content, summary, updatedAt: stat.mtimeMs });
    } catch {
      /* 忽略损坏的主题文件 */
    }
  }
  return items.sort((a, b) => b.updatedAt - a.updatedAt);
}

export function readBotMemoryTopic(
  row: Pick<BotRow, "id" | "name" | "persona" | "directory">,
  topic: string
): BotMemoryTopicView {
  const directory = ensureBotFiles(row);
  const slug = safeTopicSlug(topic);
  const memoryRoot = path.resolve(directory, "memory");
  const topicPath = path.resolve(memoryRoot, `${slug}.md`);
  if (!isInside(memoryRoot, topicPath) || path.dirname(topicPath) !== memoryRoot) {
    throw new Error("非法主题记忆路径");
  }
  if (!fs.existsSync(topicPath)) throw new Error(`主题记忆不存在: ${slug}`);
  assertNoSymlink(topicPath);
  const stat = fs.statSync(topicPath);
  if (stat.size > BOT_FILE_MAX_BYTES) throw new Error(`memory/${slug}.md 超过 64 KiB`);
  const content = fs.readFileSync(topicPath, "utf8");
  const { title, summary } = summarizeMarkdown(content, slug);
  return { topic: slug, title, path: topicPath, content, summary, updatedAt: stat.mtimeMs };
}

export function saveBotMemoryTopic(
  row: Pick<BotRow, "id" | "name" | "persona" | "directory">,
  topic: string,
  content: string
): BotMemoryTopicView {
  if (typeof content !== "string") throw new Error("主题记忆内容必须是字符串");
  if (Buffer.byteLength(content, "utf8") > BOT_FILE_MAX_BYTES) throw new Error("主题记忆不能超过 64 KiB");
  assertNoSecretInMemory(content);
  const directory = ensureBotFiles(row);
  const slug = safeTopicSlug(topic);
  const memoryRoot = path.resolve(directory, "memory");
  fs.mkdirSync(memoryRoot, { recursive: true, mode: 0o700 });
  const topicPath = path.resolve(memoryRoot, `${slug}.md`);
  if (!isInside(memoryRoot, topicPath) || path.dirname(topicPath) !== memoryRoot) {
    throw new Error("非法主题记忆路径");
  }
  assertNoSymlink(topicPath);
  atomicWriteFile(topicPath, content);
  return readBotMemoryTopic(row, slug);
}

export function deleteBotMemoryTopic(
  row: Pick<BotRow, "id" | "name" | "persona" | "directory">,
  topic: string
): boolean {
  const directory = ensureBotFiles(row);
  const slug = safeTopicSlug(topic);
  const memoryRoot = path.resolve(directory, "memory");
  const topicPath = path.resolve(memoryRoot, `${slug}.md`);
  if (!isInside(memoryRoot, topicPath) || path.dirname(topicPath) !== memoryRoot) {
    throw new Error("非法主题记忆路径");
  }
  if (!fs.existsSync(topicPath)) return false;
  assertNoSymlink(topicPath);
  fs.unlinkSync(topicPath);
  return true;
}

/** 向 MEMORY.md 追加一条带日期的长期经验（自动防重复与密钥检测）。 */
export function appendBotMemory(
  row: Pick<BotRow, "id" | "name" | "persona" | "directory">,
  entry: string
) {
  const cleaned = entry.trim().replace(/\r\n/g, "\n");
  if (!cleaned) throw new Error("记忆条目不能为空");
  assertNoSecretInMemory(cleaned);
  const current = readBotFile(row, "MEMORY.md");
  const date = new Date().toISOString().slice(0, 10);
  const line = cleaned.startsWith("-") ? cleaned : `- [${date}] ${cleaned}`;
  const base = current.content.trimEnd();
  if (base.includes(cleaned)) return current;
  return saveBotFile(row, "MEMORY.md", `${base}\n${line}\n`);
}
