import { compileQuery } from "../rag/lexical.js";

const languages = [
  /中文|汉语|漢語|普通话|\b(?:chinese|mandarin)\b/iu,
  /英[语語文]|\benglish\b/iu, /日[语語文]|\bjapanese\b/iu,
  /法[语語文]|\bfrench\b/iu, /韩[语語文]|韓[語文]|\bkorean\b/iu,
  /西班牙[语語文]|\bspanish\b/iu
];
const instruction = /回[复覆答]|答[复覆]|作答|输出|撰写|解答|\b(?:answers?|respond|reply|replies|responses?|write|output)\b/iu;
const concise = /简(?:短|洁)|一句话|言简意赅|\b(?:brief(?:ly)?|concise(?:ly)?|short)\b/iu;
const detailed = /详细|詳細|详尽|展开说明|\b(?:detailed|in detail|thorough(?:ly)?)\b/iu;
const negated = /不要|禁止|勿|不用|别用|不使用|别再|别回答|\b(?:do not|don['’]t|never|avoid|not)\b/iu;
const languageOnly = /(?:用|改成|切换到|改为)\s*$|\b(?:use|avoid)\s+$/iu;

// Limit negation to its clause. "Use English, don't write code" should
// still override a saved Chinese preference. An explicit prohibition only
// excludes the named language, it never selects a substitute.
function responseFormat(text: string) {
  const include = new Set<RegExp>();
  const exclude = new Set<RegExp>();
  let brief: boolean | undefined;
  for (const clause of text.split(/[，,。.!！?？;；\n]/u)) {
    const value = clause.trim();
    const response = instruction.test(value);
    const negative = negated.test(value);
    const matches = languages.filter(pattern => pattern.test(value));
    if (matches.length === 1) {
      const match = matches[0].exec(value)!;
      if (response || match.index + match[0].length === value.length && languageOnly.test(value.slice(0, match.index))) {
        (negative ? exclude : include).add(matches[0]);
      }
    }
    if (response && concise.test(value) !== detailed.test(value)) brief = concise.test(value) !== negative;
  }
  return { include, exclude, brief };
}

/** Apply only to personal response preferences, never a project constraint. */
export function preferenceOverride(input = "") {
  const requested = responseFormat(input.slice(0, 1800));
  return (content: string) => {
    const saved = responseFormat(content);
    if (saved.brief !== undefined && requested.brief !== undefined && saved.brief !== requested.brief) return true;
    for (const lang of saved.include) {
      if (requested.exclude.has(lang) || requested.include.size === 1 && !requested.include.has(lang)) return true;
    }
    return [...requested.include].some(lang => saved.exclude.has(lang));
  };
}

// Standard error descriptions can identify a historical error code even
// when a user no longer has the original stack trace. Limit ambiguous
// translations (e.g. an occupied address) to an explicit technical context.
const diagnostics: [RegExp, string][] = [
  [/\b(?:port|address) (?:is )?already in use\b|端口.{0,10}(?:占用|占了)|(?:启动|监听|绑定|服务).{0,10}地址.{0,8}(?:占用|占了)/iu, "EADDRINUSE"],
  [/\bno space left on device\b|(?:磁盘|硬盘|存储)空间不足/u, "ENOSPC"],
  [/\bconnection reset by peer\b|连接被(?:对端)?重置/u, "ECONNRESET"],
  [/\bconnection refused\b|连接被拒绝|拒绝连接/u, "ECONNREFUSED"],
  [/\bno such file or directory\b|没有那个文件或目录/u, "ENOENT"],
  [/\bpermission denied\b|拒绝访问文件|文件权限不足/u, "EACCES"],
  [/\btoo many open files\b|打开的文件过多/u, "EMFILE"]
];

// Only enrich the query. Existing indexes and model-visible prose keep their
// original wording, case and punctuation. Never invent a root cause.
export function memoryQuery(input = "") {
  const query = compileQuery(input);
  const head = input.slice(0, 1800);
  const add = (word: string) => {
    if (query.words.size + query.signals.size < 96) query.words.add(word);
  };
  for (const match of head.matchAll(/\b[a-zA-Z][a-zA-Z0-9_]{3,80}\b/gu)) {
    const id = match[0];
    if (/^[a-z\d]+(?:_[a-z\d]+)+$/iu.test(id)) add(id.replaceAll("_", "").toLowerCase());
    if (/[a-z][A-Z]/u.test(id)) add(id.replace(/([a-z\d])([A-Z])/gu, "$1_$2").toLowerCase());
  }
  const extra = (predicate: boolean, hint: string) => {
    if (!predicate) return;
    const expanded = compileQuery(hint);
    for (const [key, weight] of expanded.signals) {
      if (query.signals.size + query.words.size < 96) query.signals.set(key, weight);
    }
    for (const word of expanded.words) add(word);
  };
  for (const [pattern, code] of diagnostics) extra(pattern.test(query.text), code);
  extra(/(?:刚开始|一开始|刚打开|刚开|第一条|首轮).{0,8}(?:会话|聊天|对话|消息).{0,8}(?:爆|满|超|溢出).{0,5}(?:8\s*k|8192)/iu.test(head), "首轮上下文超限 8k");
  extra(/(?:消息|通知|事件).{0,8}(?:发|收|送|投递|出现|显示).{0,4}(?:两|二|2|多)(?:次|遍|条)/u.test(head), "消息重复");
  extra(/(?:\b(?:ts|typescript)\b.{0,8}类型检查|类型检查.{0,8}\b(?:ts|typescript)\b)/iu.test(head), "typecheck tsc noEmit");
  return query;
}

export const installation = /(?:安装|添加|引入|新增|更新|升级).{0,24}(?:依赖|软件包|库)|\b(?:install|add|upgrade) (?:a |an |the )?(?:new )?(?:dependency|dependencies|package|library)\b/iu;
export const packageManager = /包管理器|依赖管理|管理依赖|(?:本项目|项目|统一|默认|采用|使用).{0,10}\b(?:pnpm|npm|yarn|bun)\b|\bpackage manager\b/iu;

const boilerplate = new Set([
  "项目", "当前", "之前", "以前", "历史", "需要", "要求", "问题", "进行", "还是", "采用", "使用", "包括", "相关",
  "为什", "选择", "内容", "通过", "负责", "是否", "方式", "功能", "应该", "方法", "规则", "主要", "支持", "情况",
  "有什", "怎样", "可以", "处理", "建议", "默认", "原因", "说明", "的历", "的方", "关于",
  "ts", "tsx", "js", "jsx", "rs", "py", "vue", "src", "packages", "run", "in", "it", "is", "to", "of", "do", "on", "my", "by", "an", "or", "why"
]);

export function discriminativeQuery(query: ReturnType<typeof memoryQuery>) {
  // Stop phrases need boundaries *before* taking Han bigrams, otherwise
  // "项目测试方式" still counts spurious tokens such as "目测" and "试方".
  const stripped = query.text.replace(/(?:本?项目|之前|当前|以前|历史|这个|那个|我们|怎么|如何|什么|是否|为什么|说明|一下|方式|方法|相关|原因|问题|请问|需要|使用|采用|可以|的)/gu, " ");
  const terms = stripped === query.text ? undefined : compileQuery(stripped).words;
  const useful = new Set([...query.words].filter(word => !boilerplate.has(word)
    && (!terms || !/\p{Script=Han}/u.test(word) || terms.has(word) || !query.text.includes(word))));
  return { ...query, words: useful.size || query.signals.size ? useful : query.words };
}

/** Two overlapping Han bigrams often name a single thing ("浏览器"). Do
 * not count that as two independent anchors for a question on a different
 * aspect. Code identifiers and non-adjacent words keep their full weight. */
export function singleHanAnchor(input: string, words: ReadonlySet<string>, content: string) {
  const matches: string[] = [];
  for (const term of words) {
    if (!content.includes(term)) continue;
    if (matches.length === 2 || !/^\p{Script=Han}{2}$/u.test(term)) return;
    matches.push(term);
  }
  if (matches.length === 1) return matches[0];
  if (matches.length !== 2 || matches[0][1] !== matches[1][0]) return;
  const phrase = matches[0] + matches[1][1];
  if (input.includes(phrase) && content.includes(phrase)) return phrase;
}

/** Compact and expanded names can share a head and a modifier without
 * sharing a second bigram ("桌面端" / "桌面客户端"). Only consider nearby
 * characters already present in the filtered terms. A hit here is weaker
 * than a normal lexical match or a supported semantic result. */
export function hasHanModifier(query: ReturnType<typeof memoryQuery>, text: string, anchor: string) {
  const q = query.text.indexOf(anchor);
  if (q < 0 || /^(?:以外|之外)/u.test(query.text.slice(q + anchor.length))) return false;
  const d = text.indexOf(anchor);
  if (d < 0) return false;
  const allowed = new Set([...query.words].join(""));
  const near = (source: string, index: number, size: number) =>
    source.slice(Math.max(index - size, 0), index).split(/[^\p{Script=Han}]/u).pop()! +
    source.slice(index + anchor.length, index + anchor.length + size).split(/[^\p{Script=Han}]/u)[0];
  const modifiers = new Set([...near(query.text, q, 6)].filter(c => allowed.has(c) && !anchor.includes(c)
    && !/[的了是我吗个在不有能用时要]/u.test(c)));
  if (!modifiers.size) return false;
  const context = near(text, d, 12);
  const support = [...modifiers].filter(c => context.includes(c));
  // A single modifier needs to be part of the requested compound or
  // tightly bound to the stored term ("文件上传"). Keep loose overlaps out.
  return support.length > 1 || support.length === 1 && (near(query.text, q, 1) + near(text, d, 2)).includes(support[0]);
}
