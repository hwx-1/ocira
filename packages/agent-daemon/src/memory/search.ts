import { compileQuery, normalizeText, searchTerms, wordWeight } from "../rag/lexical.js";
export { normalizeText as memorySearchNormalize, scoreText as memorySearchScore } from "../rag/lexical.js";
import { createHash } from "node:crypto";
import { sensitiveMemoryReason } from "./privacy.js";

export const MEMORY_SEARCH_BUCKET = 32;
export const MAX_FACT_LENGTH = 500;
export const MAX_PROJECT_MEMORY_RULES = 16;

// Keep this allow-list about output format, not project content or model/tool
// configuration. In particular, the capture help's "回复默认用中文" must work.
const language = "(?:中[文國国]话?|英[文语語]|汉语|漢語|日[文语語]|法[文语語]|西班牙[文语語]|韩[文语語]|韓[文语語])";
const action = "(?:回复|回覆|回答|答复|答覆)";
const languagePreference = new RegExp(
  `(?:${action}(?:时|時)?(?:默认|預設|优先|優先|一直|一律|统一|統一)?(?:使用|采用|採用|用)?${language}|${language}${action})`, "iu"
);
const replyPreference = /(?:简短回答|回复简洁|回答简洁|简洁回复|详细回答|詳細回答|\b(?:answer|respond|reply) in (?:chinese|mandarin|english|japanese|spanish|french|korean)\b|\b(?:keep|prefer) (?:your )?(?:answers|replies|responses) (?:concise|brief|short)\b)/iu;
const projectRule = /^项目规则[:：]\s*\S/u;

export function searchableMemory(content: string): boolean {
  return Boolean(content && content.length <= MAX_FACT_LENGTH && !sensitiveMemoryReason(content));
}

export function isGlobalReplyPreference(content: string): boolean {
  return languagePreference.test(content) || replyPreference.test(content);
}

export function isExplicitProjectMemoryRule(content: string): boolean {
  return projectRule.test(content.trim());
}

const hash = (kind: string, value = "") => createHash("sha256").update(kind + "\0" + value).digest("hex");
export const MEMORY_REPLY_KEY = hash("global-reply");
export const MEMORY_PROJECT_RULE_KEY = hash("project-rule");

/** Translate the same lexical features used for reranking into existing SQLite index keys. */
export function memorySearchQuery(input = "") {
  const { text, words, signals } = compileQuery(input);
  const keys: [string, number][] = [...words].map(word => [hash("word", word), wordWeight(word)]);
  for (const [key, amount] of signals) keys.push([hash("signal", key), amount]);
  if (text) keys.push([hash("exact", text), 2048]);
  return { text, words, keys, signals };
}

export function memoryIndexKeys(row: { content: string; scope: string; source: string; pinned: number }): string[] {
  const content = row.content.trim();
  if (!searchableMemory(content)) return [];
  const text = normalizeText(content);
  if (!text) return [];
  const { words, signals } = searchTerms(text);
  const keys = [hash("exact", text), ...Array.from(words, word => hash("word", word)),
    ...Array.from(signals.keys(), key => hash("signal", key))];
  if (row.scope === "global" && isGlobalReplyPreference(content)) keys.push(MEMORY_REPLY_KEY);
  if (row.scope === "project" && row.source === "manual" && row.pinned === 1 && isExplicitProjectMemoryRule(content)) {
    keys.push(MEMORY_PROJECT_RULE_KEY);
  }
  return keys;
}
