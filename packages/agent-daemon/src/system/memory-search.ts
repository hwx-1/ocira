import { createHash } from "node:crypto";
import { sensitiveMemoryReason } from "./memory-privacy.js";

export const MEMORY_SEARCH_BUCKET = 32;
export const MAX_FACT_LENGTH = 500;
export const MAX_PROJECT_MEMORY_RULES = 16;
const COMMON = new Set([
  "the", "and", "for", "you", "what", "how", "this", "that", "with", "from", "please",
  "can", "have", "are", "was", "use", "using", "then", "we", "will",
  "请问", "请你", "帮我", "给我", "怎么", "如何", "什么", "是否", "这个", "那个", "一个", "一下", "现在", "然后", "我们", "我的", "进行"
]);
const CJK = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;

// Keep this allow-list about output format, not project content or model/tool
// configuration. In particular, the capture help's "回复默认用中文" must work.
const language = "(?:中[文國国]话?|英[文语語]|汉语|漢語|日[文语語]|法[文语語]|西班牙[文语語]|韩[文语語]|韓[文语語])";
const action = "(?:回复|回覆|回答|答复|答覆)";
const languagePreference = new RegExp(
  `(?:${action}(?:时|時)?(?:默认|預設|优先|優先|一直|一律|统一|統一)?(?:使用|采用|採用|用)?${language}|${language}${action})`, "iu"
);
const replyPreference = /(?:简短回答|回复简洁|回答简洁|简洁回复|详细回答|詳細回答|\b(?:answer|respond|reply) in (?:chinese|mandarin|english|japanese|spanish|french|korean)\b|\b(?:keep|prefer) (?:your )?(?:answers|replies|responses) (?:concise|brief|short)\b)/iu;
const projectRule = /^项目规则[:：]\s*\S/u;

export function memorySearchNormalize(value: string): string {
  return value.normalize("NFKC").toLowerCase().replace(/\s+/gu, " ").trim();
}

export function searchableMemory(content: string): boolean {
  return Boolean(content && content.length <= MAX_FACT_LENGTH && !sensitiveMemoryReason(content));
}

export function isGlobalReplyPreference(content: string): boolean {
  return languagePreference.test(content) || replyPreference.test(content);
}

export function isExplicitProjectMemoryRule(content: string): boolean {
  return projectRule.test(content.trim());
}

function terms(value: string): Set<string> {
  const result = new Set<string>();
  for (const span of value.match(/[\p{L}\p{N}_]+/gu) ?? []) {
    let word = "";
    let lastCjk = "";
    const emitWord = () => {
      if (word.length >= 2 && !COMMON.has(word)) result.add(word);
      word = "";
    };
    for (const c of span) {
      if (CJK.test(c)) {
        emitWord();
        if (lastCjk && !COMMON.has(lastCjk + c)) result.add(lastCjk + c);
        lastCjk = c;
      } else {
        lastCjk = "";
        word += c;
      }
    }
    emitWord();
  }
  return result;
}

const weight = (word: string) => CJK.test(word) ? 2 : Math.min(word.length, 12);
const hash = (kind: string, value = "") => createHash("sha256").update(kind + "\0" + value).digest("hex");
export const MEMORY_REPLY_KEY = hash("global-reply");
export const MEMORY_PROJECT_RULE_KEY = hash("project-rule");

// These are search hints, not claims. A symptom must not imply a cause or
// remedy. Require paired signals for ambiguous shorthand such as "8K", which
// could equally refer to a video. Keep aliases out of model-visible prose.
const window8k = /\b(?:8\s*k|8192)\b/u;
const firstTurn = /首轮|第一轮|第一条消息|一开聊|刚开始(?:对话|聊天)|新(?:建)?(?:对话|会话)|\bfirst[ -](?:turn|message|prompt)\b/u;
const failure = /报错|错误|失败|超限|超出|溢出|爆了|\b(?:errors?|fail(?:s|ed|ure)?|overflow(?:ed|s)?|exceed(?:ed|s)?)\b/u;
const budgetError = /\b(?:contextbudgeterror|context_(?:length|window)_exceeded)\b|(?:上下文|模型窗口|token\s*预算).{0,15}(?:超出|超过|超限|溢出|过长|不足|爆了)|(?:超出|超过|超限|溢出).{0,16}(?:上下文|模型窗口)|\b(?:context(?: window| length| budget)?|token (?:limit|budget)).{0,20}\b(?:exceed(?:ed|s)?|overflow(?:ed|s)?|too (?:large|long)|full)\b|\b(?:exceed(?:ed|s)?|overflow(?:ed|s)?).{0,16}\bcontext (?:length|window|budget)\b/u;
const concepts: ReadonlyArray<[string, RegExp]> = [
  ["tools-size", /(?:工具(?:定义|描述|结构)|tool schemas?|tool definitions?).{0,12}(?:过大|太大|过长|太多|too (?:big|large|long|many))|\b(?:oversized|too many) tool (?:schemas?|definitions?)\b/u],
  ["history-size", /(?:历史消息|对话历史|聊天记录).{0,6}(?:过长|太长|过多)|\b(?:excessive|long|oversized) (?:chat|conversation|message) history\b/u],
  ["initial-load", /首屏(?:加载)?(?:卡顿|慢|缓慢)|\b(?:sluggish|slow) (?:initial|first|page) load(?:ing)?\b/u],
  ["duplicate-message", /(?:消息重复|重复消息|消息重发)|\bduplicate messages?\b/u],
  ["lockfile-conflict", /锁文件冲突|\block[ -]?file conflicts?\b/u],
  ["dependency-conflict", /依赖(?:版本)?(?:冲突|不兼容)|\b(?:dependency conflicts?|incompatible dependency versions?)\b/u],
  ["build-failure", /构建失败|编译失败|\b(?:build|compilation) fail(?:s|ed|ure)\b/u]
];
const diagnosticCode = /^(?:[a-z][a-z0-9_]{1,64}(?:error|exception)|e(?:noent|acces|perm|addrinuse|conn(?:reset|refused)|timedout|pipe|nospc|notfound)|err_[a-z0-9_]{2,60}|[a-z][a-z0-9_]{1,50}_(?:exceeded|failed|not_found|unavailable|denied)|(?:ts|err|e)\d{3,6})$/u;
const maxSignals = 16;

function searchTerms(text: string) {
  const words = terms(text);
  const signals = new Map<string, number>();
  const smallWindow = window8k.test(text);
  if (budgetError.test(text) || (smallWindow && firstTurn.test(text) && failure.test(text))) {
    signals.set("context-limit", 36);
    if (smallWindow) {
      signals.set("context-limit-8k", 12);
      words.delete("8k");
      words.delete("8192");
    }
  }
  for (const [concept, pattern] of concepts) if (pattern.test(text)) signals.set(concept, 28);
  for (const word of words) {
    if (signals.size >= maxSignals) break;
    if (diagnosticCode.test(word)) signals.set("error:" + word, 56);
  }
  // Keep the sign of negative error codes; never boost bare HTTP-like
  // numbers without a matching diagnostic prefix.
  for (const match of text.matchAll(/(?:\bhttp(?: status)?\b|\b(?:error|status)(?: code)?\b|错误码|状态码|故障码)\s*[:=]?\s*(-?\d{3,7})\b|(?:^|[^\w.-])(-\d{4,7})\b/gu)) {
    if (signals.size >= maxSignals) break;
    signals.set("code:" + (match[1] ?? match[2]), 56);
  }
  // Match source modules before common path segments crowd out older rows.
  // index.ts and main.ts alone are not good module identifiers.
  for (const match of text.matchAll(/(?:^|[^a-z0-9_.-])(?:([a-z0-9_][\w.-]{0,63})[\\/])?([a-z0-9_][\w.-]{0,95}\.(?:[cm]?[jt]sx?|vue|rs|py|go|java|kt|swift|css|scss|html|sql))\b/gu)) {
    if (signals.size >= maxSignals) break;
    const [, parent, file] = match;
    if (parent) signals.set("path:" + parent + "/" + file, 48);
    if (signals.size < maxSignals && !/^(?:index|main|mod|init|__init__)\./u.test(file)) signals.set("file:" + file, 44);
  }
  return { words, signals };
}

export function memorySearchQuery(input = "") {
  const text = memorySearchNormalize(input.slice(0, 3_000));
  // Signals share the original 96-key budget. Preserve distinct tail terms
  // in long, pasted prompts as well as the leading intent.
  const parsed = searchTerms(text);
  const { signals } = parsed;
  const all = [...parsed.words];
  const available = 96 - signals.size;
  const words = new Set(all.length <= available ? all : [...all.slice(0, available - 32), ...all.slice(-32)]);
  const keys: [string, number][] = [...words].map(word => [hash("word", word), weight(word)]);
  for (const [key, amount] of signals) keys.push([hash("signal", key), amount]);
  if (text) keys.push([hash("exact", text), 2048]);
  return { text, words, keys, signals };
}

export function memorySearchScore(content: string, query: ReturnType<typeof memorySearchQuery>): number {
  if (!query.text) return 0;
  const text = memorySearchNormalize(content);
  let score = text === query.text ? 2048 : 0;
  const { words, signals } = searchTerms(text);
  for (const word of words) if (query.words.has(word)) score += weight(word);
  for (const key of signals.keys()) score += query.signals.get(key) ?? 0;
  return score;
}

export function memoryIndexKeys(row: { content: string; scope: string; source: string; pinned: number }): string[] {
  const content = row.content.trim();
  if (!searchableMemory(content)) return [];
  const text = memorySearchNormalize(content);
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
