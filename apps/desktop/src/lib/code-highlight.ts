/**
 * 零依赖、流式安全的轻量代码语法高亮分词器（用于 Markdown 代码块与群聊集中 Diff 视图）。
 * 语义 Token 映射到 CSS 变量（--syn-*），明暗主题自动适配；超大文本自动降级避免卡顿。
 */

export type SyntaxTokenKind =
  | "plain"
  | "keyword"
  | "string"
  | "comment"
  | "number"
  | "type"
  | "fn"
  | "prop"
  | "op"
  | "meta"
  | "diff-add"
  | "diff-del"
  | "diff-hunk";

export interface SyntaxToken {
  kind: SyntaxTokenKind;
  text: string;
}

const MAX_HIGHLIGHT_CHARS = 48_000;

const LANG_ALIAS: Record<string, string> = {
  ts: "ts",
  tsx: "ts",
  typescript: "ts",
  js: "ts",
  jsx: "ts",
  javascript: "ts",
  mjs: "ts",
  cjs: "ts",
  json: "json",
  jsonc: "json",
  py: "py",
  python: "py",
  rs: "rust",
  rust: "rust",
  go: "go",
  golang: "go",
  sh: "shell",
  bash: "shell",
  zsh: "shell",
  shell: "shell",
  sql: "sql",
  css: "css",
  scss: "css",
  html: "html",
  xml: "html",
  svg: "html",
  yml: "yaml",
  yaml: "yaml",
  diff: "diff",
  patch: "diff"
};

const KEYWORDS_BY_LANG: Record<string, Set<string>> = {
  ts: new Set([
    "import", "export", "from", "default", "as", "const", "let", "var", "function", "return",
    "if", "else", "for", "while", "do", "switch", "case", "break", "continue", "try", "catch",
    "finally", "throw", "new", "class", "extends", "implements", "interface", "type", "enum",
    "async", "await", "yield", "typeof", "instanceof", "keyof", "readonly", "public", "private",
    "protected", "static", "abstract", "override", "in", "of", "void", "null", "undefined",
    "true", "false", "this", "super", "satisfies", "declare", "namespace"
  ]),
  py: new Set([
    "import", "from", "as", "def", "class", "return", "if", "elif", "else", "for", "while",
    "break", "continue", "pass", "try", "except", "finally", "raise", "with", "yield", "lambda",
    "async", "await", "and", "or", "not", "in", "is", "None", "True", "False", "self", "global", "nonlocal"
  ]),
  rust: new Set([
    "use", "mod", "pub", "fn", "let", "mut", "const", "static", "struct", "enum", "trait", "impl",
    "for", "in", "while", "loop", "if", "else", "match", "return", "break", "continue", "async",
    "await", "move", "ref", "where", "type", "unsafe", "extern", "crate", "self", "Self", "super",
    "true", "false", "Some", "None", "Ok", "Err"
  ]),
  go: new Set([
    "package", "import", "func", "var", "const", "type", "struct", "interface", "map", "chan",
    "return", "if", "else", "for", "range", "switch", "case", "default", "break", "continue",
    "defer", "go", "select", "nil", "true", "false", "make", "new", "len", "cap", "append", "error"
  ]),
  shell: new Set([
    "if", "then", "else", "elif", "fi", "for", "do", "done", "while", "case", "esac", "in",
    "function", "return", "export", "local", "readonly", "set", "unset", "exit", "true", "false",
    "echo", "cd", "git", "pnpm", "npm", "npx", "node", "cargo", "curl", "grep", "rg", "sed", "awk"
  ]),
  sql: new Set([
    "SELECT", "FROM", "WHERE", "INSERT", "INTO", "VALUES", "UPDATE", "SET", "DELETE", "CREATE",
    "TABLE", "INDEX", "ALTER", "DROP", "JOIN", "LEFT", "RIGHT", "INNER", "OUTER", "ON", "AND",
    "OR", "NOT", "NULL", "IS", "IN", "AS", "ORDER", "BY", "GROUP", "HAVING", "LIMIT", "OFFSET",
    "DISTINCT", "PRIMARY", "KEY", "FOREIGN", "REFERENCES", "DEFAULT", "BEGIN", "COMMIT", "ROLLBACK",
    "select", "from", "where", "insert", "into", "values", "update", "set", "delete", "create",
    "table", "index", "alter", "drop", "join", "left", "right", "inner", "on", "and", "or", "not",
    "null", "is", "in", "as", "order", "by", "group", "having", "limit", "offset", "distinct"
  ]),
  generic: new Set([
    "import", "export", "from", "const", "let", "var", "function", "def", "fn", "func", "class",
    "struct", "interface", "type", "enum", "return", "if", "else", "for", "while", "switch",
    "case", "break", "continue", "try", "catch", "throw", "async", "await", "new", "true",
    "false", "null", "nil", "None", "undefined", "public", "private", "static", "void"
  ])
};

export function normalizeHighlightLang(lang?: string): string {
  const cleaned = (lang ?? "").trim().toLowerCase().replace(/^\./, "");
  if (!cleaned) return "generic";
  return LANG_ALIAS[cleaned] ?? cleaned;
}

/** 按文件扩展名推断高亮语言（供 Diff 视图按文件路径语法着色） */
export function inferHighlightLangFromPath(filePath?: string): string {
  if (!filePath) return "generic";
  const ext = filePath.split(".").pop()?.toLowerCase() ?? "";
  return LANG_ALIAS[ext] ?? "generic";
}

function pushToken(out: SyntaxToken[], kind: SyntaxTokenKind, text: string) {
  if (!text) return;
  const last = out[out.length - 1];
  if (last && last.kind === kind) {
    last.text += text;
  } else {
    out.push({ kind, text });
  }
}

function tokenizeJson(code: string): SyntaxToken[] {
  const tokens: SyntaxToken[] = [];
  const re = /(\/\/[^\n]*|\/\*[\s\S]*?\*\/)|("(?:\\.|[^"\\])*")(\s*:)?|\b(true|false|null)\b|(-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)/g;
  let last = 0;
  for (const m of code.matchAll(re)) {
    const at = m.index ?? 0;
    if (at > last) pushToken(tokens, "plain", code.slice(last, at));
    if (m[1]) {
      pushToken(tokens, "comment", m[1]);
    } else if (m[2]) {
      if (m[3]) {
        pushToken(tokens, "prop", m[2]);
        pushToken(tokens, "plain", m[3]);
      } else {
        pushToken(tokens, "string", m[2]);
      }
    } else if (m[4]) {
      pushToken(tokens, "keyword", m[4]);
    } else if (m[5]) {
      pushToken(tokens, "number", m[5]);
    }
    last = at + m[0].length;
  }
  if (last < code.length) pushToken(tokens, "plain", code.slice(last));
  return tokens;
}

function tokenizeDiff(code: string): SyntaxToken[] {
  const tokens: SyntaxToken[] = [];
  const lines = code.split("\n");
  lines.forEach((line, idx) => {
    const suffix = idx < lines.length - 1 ? "\n" : "";
    if (line.startsWith("@@")) {
      pushToken(tokens, "diff-hunk", line + suffix);
    } else if (line.startsWith("+++") || line.startsWith("---") || line.startsWith("diff --git") || line.startsWith("index ")) {
      pushToken(tokens, "meta", line + suffix);
    } else if (line.startsWith("+")) {
      pushToken(tokens, "diff-add", line + suffix);
    } else if (line.startsWith("-")) {
      pushToken(tokens, "diff-del", line + suffix);
    } else {
      pushToken(tokens, "plain", line + suffix);
    }
  });
  return tokens;
}

function tokenizeHtml(code: string): SyntaxToken[] {
  const tokens: SyntaxToken[] = [];
  const re = /(<!--[\s\S]*?-->)|(<\/?[A-Za-z][\w:-]*)|(\/?>)|(\s+[A-Za-z_:@][\w:.-]*)(=)?|("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*')/g;
  let last = 0;
  for (const m of code.matchAll(re)) {
    const at = m.index ?? 0;
    if (at > last) pushToken(tokens, "plain", code.slice(last, at));
    if (m[1]) pushToken(tokens, "comment", m[1]);
    else if (m[2]) pushToken(tokens, "keyword", m[2]);
    else if (m[3]) pushToken(tokens, "op", m[3]);
    else if (m[4]) {
      pushToken(tokens, "prop", m[4]);
      if (m[5]) pushToken(tokens, "op", m[5]);
    } else if (m[6]) pushToken(tokens, "string", m[6]);
    last = at + m[0].length;
  }
  if (last < code.length) pushToken(tokens, "plain", code.slice(last));
  return tokens;
}

function tokenizeYaml(code: string): SyntaxToken[] {
  const tokens: SyntaxToken[] = [];
  const lines = code.split("\n");
  lines.forEach((line, idx) => {
    const suffix = idx < lines.length - 1 ? "\n" : "";
    const commentOnly = /^\s*#.*$/.exec(line);
    if (commentOnly) {
      pushToken(tokens, "comment", line + suffix);
      return;
    }
    const kv = /^(\s*(?:-\s+)?)([\w.-]+)(:)(\s*)(.*)$/.exec(line);
    if (kv) {
      pushToken(tokens, "plain", kv[1]);
      pushToken(tokens, "prop", kv[2]);
      pushToken(tokens, "op", kv[3]);
      pushToken(tokens, "plain", kv[4]);
      const rest = kv[5];
      if (/^(?:true|false|null|~)$/i.test(rest.trim())) pushToken(tokens, "keyword", rest + suffix);
      else if (/^-?\d+(?:\.\d+)?$/.test(rest.trim())) pushToken(tokens, "number", rest + suffix);
      else if (/^["'].*["']$/.test(rest.trim())) pushToken(tokens, "string", rest + suffix);
      else pushToken(tokens, "plain", rest + suffix);
      return;
    }
    pushToken(tokens, "plain", line + suffix);
  });
  return tokens;
}

function tokenizeGenericCode(code: string, lang: string): SyntaxToken[] {
  const keywords = KEYWORDS_BY_LANG[lang] ?? KEYWORDS_BY_LANG.generic;
  const hashComment = lang === "py" || lang === "shell" || lang === "yaml";
  const sqlComment = lang === "sql";
  const commentPattern = hashComment
    ? "(?:#[^\\n]*)"
    : sqlComment
      ? "(?:--[^\\n]*|/\\*[\\s\\S]*?\\*/)"
      : "(?://[^\\n]*|/\\*[\\s\\S]*?\\*/)";
  const re = new RegExp(
    `(${commentPattern})|` +
      `("(?:\\\\.|[^"\\\\\\n])*"|'(?:\\\\.|[^'\\\\\\n])*'|\`(?:\\\\.|[^\`\\\\])*\`)|` +
      `(@[A-Za-z_][\\w.]*)|` +
      `\\b(0x[0-9a-fA-F_]+|\\d+(?:_\\d+)*(?:\\.\\d+)?(?:[eE][+-]?\\d+)?)\\b|` +
      `\\b([A-Za-z_$][\\w$]*)\\b(?=(\\s*\\()?)|` +
      `(===|!==|=>|<=|>=|&&|\\|\\||\\?\\?|::|->)`,
    "g"
  );

  const tokens: SyntaxToken[] = [];
  let last = 0;
  for (const m of code.matchAll(re)) {
    const at = m.index ?? 0;
    if (at > last) pushToken(tokens, "plain", code.slice(last, at));
    if (m[1]) {
      pushToken(tokens, "comment", m[1]);
    } else if (m[2]) {
      pushToken(tokens, "string", m[2]);
    } else if (m[3]) {
      pushToken(tokens, "meta", m[3]);
    } else if (m[4]) {
      pushToken(tokens, "number", m[4]);
    } else if (m[5]) {
      const ident = m[5];
      const isCall = Boolean(m[6]);
      if (keywords.has(ident)) {
        pushToken(tokens, "keyword", ident);
      } else if (isCall) {
        pushToken(tokens, "fn", ident);
      } else if (/^[A-Z][A-Za-z0-9_]*$/.test(ident) && ident.length > 1) {
        pushToken(tokens, "type", ident);
      } else {
        pushToken(tokens, "plain", ident);
      }
    } else if (m[7]) {
      pushToken(tokens, "op", m[7]);
    }
    last = at + m[0].length;
  }
  if (last < code.length) pushToken(tokens, "plain", code.slice(last));
  return tokens;
}

/** 对代码文本执行语法高亮分词；超过长度上限时退回 plain，确保流式与长文件零卡顿。 */
export function highlightCode(code: string, lang?: string): SyntaxToken[] {
  if (!code) return [];
  if (code.length > MAX_HIGHLIGHT_CHARS) return [{ kind: "plain", text: code }];
  const normalized = normalizeHighlightLang(lang);
  if (normalized === "diff") return tokenizeDiff(code);
  if (normalized === "json") return tokenizeJson(code);
  if (normalized === "html") return tokenizeHtml(code);
  if (normalized === "yaml") return tokenizeYaml(code);
  if (normalized === "txt" || normalized === "text" || normalized === "plaintext") {
    return [{ kind: "plain", text: code }];
  }
  return tokenizeGenericCode(code, normalized);
}

export const SYNTAX_TOKEN_CLASS: Record<SyntaxTokenKind, string> = {
  plain: "",
  keyword: "text-[var(--syn-keyword)] font-medium",
  string: "text-[var(--syn-string)]",
  comment: "text-[var(--syn-comment)] italic",
  number: "text-[var(--syn-number)]",
  type: "text-[var(--syn-type)]",
  fn: "text-[var(--syn-fn)]",
  prop: "text-[var(--syn-prop)]",
  op: "text-[var(--syn-op)]",
  meta: "text-[var(--syn-meta)]",
  "diff-add": "text-green",
  "diff-del": "text-red",
  "diff-hunk": "text-blue font-medium"
};
