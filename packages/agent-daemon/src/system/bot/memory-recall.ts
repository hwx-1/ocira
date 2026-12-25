import fs from "node:fs";
import path from "node:path";
import { assertNoSecretInMemory } from "../../memory/privacy.js";
import { BOT_FILE_MAX_BYTES, INITIAL_MEMORY, assertNoSymlink, summarizeMarkdown } from "./files.js";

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

export function relatedTopicIndex(directory: string, query?: string) {
  if (!query) return [];
  const tokens = (query.slice(0, 2000).normalize("NFKC").toLowerCase().match(/[a-z0-9]{3,}|[\p{Script=Han}]{2,}/gu) ?? [])
    .flatMap((token) => /^\p{Script=Han}/u.test(token)
      ? (() => { const chars = Array.from(token).slice(0, 33); return chars.slice(1).map((char, index) => chars[index] + char); })()
      : [token]).slice(0, 48);
  if (!tokens.length) return [];
  const root = path.join(directory, "memory");
  const terms = [...new Set(tokens)];
  const matches: { topic: string; score: number }[] = [];
  try {
    if (!fs.lstatSync(root).isDirectory()) return [];
    const dir = fs.opendirSync(root);
    try {
      for (let item = 0; item < 256; item++) {
        const entry = dir.readSync();
        if (!entry) break;
        if (!entry.isFile() || !entry.name.endsWith(".md") || entry.name.startsWith(".")) continue;
        const topic = entry.name.slice(0, -3);
        const key = topic.normalize("NFKC").toLowerCase();
        const score = terms.reduce((sum, token) => sum + (key.includes(token) ? token.length : 0), 0);
        if (score) matches.push({ topic, score });
      }
    } finally { dir.closeSync(); }
  } catch { return []; }
  return matches.sort((a, b) => b.score - a.score || a.topic.localeCompare(b.topic)).slice(0, 4).flatMap(({ topic }) => {
    try {
      const topicPath = path.join(root, `${topic}.md`);
      const text = fileMemoryOrEmpty(() => {
        assertNoSymlink(topicPath);
        if (fs.statSync(topicPath).size > BOT_FILE_MAX_BYTES) return "";
        return fs.readFileSync(topicPath, "utf8");
      });
      if (!text) return [];
      const { title, summary } = summarizeMarkdown(text, topic);
      // Reuse the same bounded term set to choose a meaningful excerpt
      // instead of attaching an entire Markdown file to every turn.
      const excerpt = text.split(/\r?\n/u, 160)
        .map((line, index) => {
          const clean = line.trim().slice(0, 240);
          const normalized = clean.normalize("NFKC").toLowerCase();
          return { clean, index, score: terms.reduce((n, term) => n + (normalized.includes(term) ? term.length : 0), 0) };
        })
        .filter(({ clean }) => clean && !clean.startsWith("#"))
        .sort((a, b) => b.score - a.score || a.index - b.index).slice(0, 2)
        .sort((a, b) => a.index - b.index).map(({ clean }) => clean).join(" ").slice(0, 300);
      return [{ topic, title: title.slice(0, 80), summary: summary.slice(0, 120), excerpt }];
    } catch { return []; }
  });
}
