import fs from "node:fs";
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

export function relatedTopicIndex(directory: string, query?: string | RetrievalQuery) {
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
      return match ? [{ topic, title: title.slice(0, 80), summary: summary.slice(0, 120), ...match }] : [];
    }).sort((a, b) => b.score - a.score || a.topic.localeCompare(b.topic)).slice(0, 4)
    .map(({ score, ...topic }) => topic);
}
