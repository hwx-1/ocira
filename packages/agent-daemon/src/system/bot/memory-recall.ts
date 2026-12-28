import fs from "node:fs";
import { hash } from "node:crypto";
import path from "node:path";
import { compileRetrieval, scoreCandidate, type RetrievalQuery } from "../../rag/hybrid.js";
import { rankMarkdown } from "../../rag/passages.js";
import { assertNoSecretInMemory, sensitiveMemoryReason } from "../../memory/privacy.js";
import { BOT_FILE_MAX_BYTES, INITIAL_MEMORY, summarizeMarkdown } from "./files.js";

export function fileMemoryOrEmpty(read: () => string): string {
  try {
    const text = read();
    assertNoSecretInMemory(text);
    return text === INITIAL_MEMORY ? "" : text;
  } catch {
    // Hand-edited, unreadable, oversized or sensitive files must not fail a turn.
    return "";
  }
}

// Prefer relevant filenames, but also inspect a bounded set of bodies. Never index or cache private files.
const MAX_ENTRIES = 256;
const MAX_DOCUMENTS = 24;
const MAX_BYTES = 192 * 1024;

/** Only used for an active turn. Recheck the selected file without running
 * directory initialization, re-ranking other private files or keeping a copy
 * of the entire Markdown document. A lost or replaced file stays dropped. */
export function memoryFileGuard(file: string, text: string) {
  const signature = hash("sha256", text, "hex");
  const revision = () => {
    if (fs.realpathSync(file) !== file) return;
    const stat = fs.lstatSync(file, { bigint: true });
    if (!stat.isFile() || stat.size > BOT_FILE_MAX_BYTES) return;
    return [stat.dev, stat.ino, stat.ctimeNs, stat.mtimeNs, stat.size].join("/");
  };
  let current: string | undefined;
  try { current = revision(); } catch { /* file already unavailable */ }
  return () => {
    if (!current) return false;
    try {
      if (revision() === current && hash("sha256", fs.readFileSync(file), "hex") === signature) return true;
    } catch { /* changed during a tool call or model retry */ }
    current = undefined;
    return false;
  };
}

export function relatedTopicIndex(directory: string, query?: string | RetrievalQuery, revalidate = false) {
  if (!query) return [];
  const search = typeof query === "string" ? compileRetrieval(query) : query;
  if (!search.words.size && !search.signals.size) return [];
  const root = path.join(directory, "memory");
  const candidates: { topic: string; score: number }[] = [];
  try {
    if (!fs.lstatSync(root).isDirectory()) return [];
    const dir = fs.opendirSync(root);
    try {
      for (let item = 0; item < MAX_ENTRIES; item++) {
        const entry = dir.readSync();
        if (!entry) break;
        if (!entry.isFile() || !entry.name.endsWith(".md") || entry.name.startsWith(".") || sensitiveMemoryReason(entry.name)) continue;
        const topic = entry.name.slice(0, -3);
        candidates.push({ topic, score: scoreCandidate(topic, search) });
      }
    } finally { dir.closeSync(); }
  } catch { return []; }
  let remaining = MAX_BYTES;
  return candidates.sort((a, b) => b.score - a.score || a.topic.localeCompare(b.topic))
    .slice(0, MAX_DOCUMENTS).flatMap(({ topic }) => {
      const text = fileMemoryOrEmpty(() => {
        const file = path.join(root, topic + ".md");
        const stat = fs.lstatSync(file);
        if (!stat.isFile() || stat.size > BOT_FILE_MAX_BYTES || stat.size > remaining) return "";
        remaining -= stat.size;
        return fs.readFileSync(file, "utf8");
      });
      if (!text) return [];
      const { title, summary } = summarizeMarkdown(text, topic);
      const match = rankMarkdown(topic, title.slice(0, 240), text, search);
      return match ? [{ topic, title: title.slice(0, 80), summary: summary.slice(0, 120), ...match, text }] : [];
    }).sort((a, b) => b.score - a.score || a.topic.localeCompare(b.topic)).slice(0, 4)
    .map(({ score, text, ...item }) => revalidate
      ? { ...item, isCurrent: memoryFileGuard(path.join(root, item.topic + ".md"), text) }
      : item);
}
