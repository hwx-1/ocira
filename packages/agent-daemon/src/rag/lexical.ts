/** Pure lexical retrieval shared by indexed memory, local Markdown and Skill catalogs.
 * No filesystem, database, model or authorization dependencies. */
const COMMON = new Set([
  "the", "and", "for", "you", "what", "how", "this", "that", "with", "from", "please",
  "can", "have", "are", "was", "use", "using", "then", "we", "will",
  "请问", "请你", "帮我", "给我", "怎么", "如何", "什么", "是否", "这个", "那个", "一个", "一下", "现在", "然后", "我们", "我的", "进行"
]);
const CJK = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;

export function normalizeText(value: string): string {
  return value.normalize("NFKC").toLowerCase().replace(/\s+/gu, " ").trim();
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

export const wordWeight = (word: string) => CJK.test(word) ? 2 : Math.min(word.length, 12);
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

export function searchTerms(text: string) {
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

/** Retain intent and the end of pasted logs within the same 96-feature budget.
 * Analyse disjoint slices separately so a cut never creates a fake error or path. */
export function compileQuery(input = "") {
  const clipped = input.length > 3000;
  const head = normalizeText(clipped ? input.slice(0, 1800) : input);
  const { words, signals } = searchTerms(head);
  if (clipped) {
    const tail = searchTerms(normalizeText(input.slice(-1200)));
    for (const word of tail.words) words.add(word);
    // Reserve room for diagnostics in the suffix even when the prefix is a file list.
    const extra = [...tail.signals].filter(([key]) => !signals.has(key)).slice(-maxSignals);
    const keep = Math.max(maxSignals / 2, maxSignals - extra.length);
    for (const key of [...signals.keys()].slice(keep)) signals.delete(key);
    for (const [key, value] of extra.slice(0, maxSignals - signals.size)) signals.set(key, value);
  }
  const all = [...words];
  const available = 96 - signals.size;
  return {
    text: clipped ? "" : head, signals,
    words: new Set(all.length <= available ? all : [...all.slice(0, available - 32), ...all.slice(-32)])
  };
}

export type LexicalQuery = ReturnType<typeof compileQuery>;

export function scoreText(content: string, query: LexicalQuery): number {
  if (!query.text && !query.words.size && !query.signals.size) return 0;
  const text = normalizeText(content);
  let score = text && text === query.text ? 2048 : 0;
  const { words, signals } = searchTerms(text);
  for (const word of words) if (query.words.has(word)) score += wordWeight(word);
  for (const key of signals.keys()) score += query.signals.get(key) ?? 0;
  return score;
}
