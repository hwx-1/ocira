/**
 * unified diff 应用器：把 daemon 生成的 `createTwoFilesPatch` 结果套回磁盘原文，
 * 用于「在编辑器里预览 Agent 提议的最终文件内容」（Monaco DiffEditor 需要原文 + 结果文两份文本）。
 *
 * 支持逐块接受：调用方传入 `accept[i] = false` 表示丢弃第 i 个 hunk（该区域保留原文）。
 * 只在能**逐行精确匹配**的情况下返回结果，任何不确定（上下文对不上 / hunk 越界）都返回 null，
 * 由调用方退回纯补丁视图——宁可让人看补丁，也不能给出一个错误的"未来文件"。
 */
/** Bound both Monaco's line/model cost and pathological wrapped lines. */
export function exceedsDiffBudget(text: string, maxLines = 50_000): boolean {
  if (text.length > 2 * 1024 * 1024) return true;
  let lines = 1;
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code !== 10 && code !== 13) continue;
    if (i - start > 100_000 || ++lines > maxLines) return true;
    if (code === 13 && text.charCodeAt(i + 1) === 10) i++;
    start = i + 1;
  }
  return text.length - start > 100_000;
}

interface Op {
  type: "keep" | "add" | "del";
  text: string;
}

interface Hunk {
  oldStart: number;
  ops: Op[];
}

/** 可在审阅面板上展示的 hunk 摘要 */
export interface HunkSummary {
  index: number;
  header: string;
  added: number;
  removed: number;
}

function parseHunkHeader(line: string): { oldStart: number; header: string } | null {
  const head = /^@@ -(\d+)(?:,\d+)? \+\d+(?:,\d+)? @@/.exec(line);
  if (!head) return null;
  return { oldStart: Number(head[1]) - 1, header: line };
}

function parseHunks(patch: string): Array<Hunk & { header: string }> {
  const hunks: Array<Hunk & { header: string }> = [];
  let current: (Hunk & { header: string }) | null = null;
  for (const line of patch.split("\n")) {
    const head = parseHunkHeader(line);
    if (head) {
      current = { oldStart: head.oldStart, header: head.header, ops: [] };
      hunks.push(current);
      continue;
    }
    if (!current) continue; // 文件头（--- / +++ / ====）之前的内容忽略
    if (line === "") {
      current = null; // 补丁结束（空行不可能是 hunk 内容，context 行至少带一个前导空格）
      continue;
    }
    if (line.startsWith("\\")) continue; // "\ No newline at end of file"
    const tag = line[0];
    const text = line.slice(1);
    if (tag === " ") current.ops.push({ type: "keep", text });
    else if (tag === "+") current.ops.push({ type: "add", text });
    else if (tag === "-") current.ops.push({ type: "del", text });
    else current = null; // 未知行：结束当前 hunk
  }
  return hunks;
}

function matchesAt(lines: string[], at: number, expected: string[]): boolean {
  if (at < 0 || at + expected.length > lines.length) return false;
  for (let i = 0; i < expected.length; i++) if (lines[at + i] !== expected[i]) return false;
  return true;
}

/** 列出补丁里的每一块改动（逐块接受的 chips 数据源） */
export function listHunks(patch: string): HunkSummary[] {
  return parseHunks(patch).map((hunk, index) => {
    let added = 0;
    let removed = 0;
    for (const op of hunk.ops) {
      if (op.type === "add") added++;
      else if (op.type === "del") removed++;
    }
    return { index, header: hunk.header, added, removed };
  });
}

/** 应用补丁；失败返回 null。accept[i] === false 的块保留原文 */
export function applyUnifiedDiff(original: string, patch: string, options?: { accept?: boolean[] }): string | null {
  const hunks = parseHunks(patch);
  if (hunks.length === 0) return null;
  const src = original.split("\n");
  const out: string[] = [];
  let cursor = 0;

  for (const [index, hunk] of hunks.entries()) {
    if (options?.accept && options.accept[index] === false) continue; // 丢弃该块：原文整段保留
    const expected = hunk.ops.filter((op) => op.type !== "add").map((op) => op.text);
    let at = Math.min(Math.max(hunk.oldStart, 0), src.length);
    if (expected.length > 0 && !matchesAt(src, at, expected)) {
      // 文件在生成补丁后可能被改过：向后滑动最多 200 行再试一次，匹配不上就放弃
      let found = -1;
      for (let p = hunk.oldStart + 1; p <= Math.min(src.length, hunk.oldStart + 200); p++) {
        if (matchesAt(src, p, expected)) {
          found = p;
          break;
        }
      }
      if (found < 0) return null;
      at = found;
    }
    if (at < cursor) return null;
    // A small file can contain hundreds of thousands of lines. Spreading
    // them into push exceeds WebKit/V8 argument limits during React render.
    while (cursor < at) out.push(src[cursor++]);
    for (const op of hunk.ops) {
      if (op.type === "add") {
        out.push(op.text);
        continue;
      }
      if (src[cursor] !== op.text) return null;
      if (op.type === "keep") out.push(src[cursor]);
      cursor++;
    }
  }

  while (cursor < src.length) out.push(src[cursor++]);
  return out.join("\n");
}

/** 补丁增删行数：用于审阅条上的 +n / −n 标记 */
export function diffStat(patch: string): { added: number; removed: number } {
  let added = 0;
  let removed = 0;
  for (const line of patch.split("\n")) {
    if (line.startsWith("+++") || line.startsWith("---")) continue;
    if (line.startsWith("+")) added++;
    else if (line.startsWith("-")) removed++;
  }
  return { added, removed };
}

/** 审阅视图的一行：带所属文件与可批注的行号 */
export interface DiffRow {
  kind: "meta" | "hunk" | "add" | "del" | "ctx";
  text: string;
  /** 稳定的行标识，批注按它挂载 */
  key: string;
  file?: string;
  /** 新增 / 上下文行取新侧行号，删除行取旧侧行号 */
  line?: number;
  side?: "old" | "new";
}

/** 把 unified diff 拆成可交互的行（支持多文件补丁，行号按 hunk 头重新起算） */
export function parseDiffRows(patch: string): DiffRow[] {
  const rows: DiffRow[] = [];
  let file = "";
  let oldLine = 0;
  let newLine = 0;
  let index = 0;
  for (const text of patch.split("\n")) {
    const key = `r${index++}`;
    if (text.startsWith("diff --git")) {
      file = "";
      rows.push({ kind: "meta", text, key });
      continue;
    }
    if (text.startsWith("+++")) {
      const head = /^\+\+\+\s+(?:b\/)?(.+)$/.exec(text);
      if (head && head[1] !== "/dev/null") file = head[1];
      rows.push({ kind: "meta", text, key, file });
      continue;
    }
    if (text.startsWith("---")) {
      rows.push({ kind: "meta", text, key, file });
      continue;
    }
    const hunk = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(text);
    if (hunk) {
      oldLine = Number(hunk[1]);
      newLine = Number(hunk[2]);
      rows.push({ kind: "hunk", text, key, file });
      continue;
    }
    if (text.startsWith("\\")) {
      rows.push({ kind: "meta", text, key, file });
      continue;
    }
    if (text.startsWith("+")) {
      rows.push({ kind: "add", text, key, file, line: newLine, side: "new" });
      newLine++;
      continue;
    }
    if (text.startsWith("-")) {
      rows.push({ kind: "del", text, key, file, line: oldLine, side: "old" });
      oldLine++;
      continue;
    }
    if (text.startsWith(" ")) {
      rows.push({ kind: "ctx", text, key, file, line: newLine, side: "new" });
      oldLine++;
      newLine++;
      continue;
    }
    rows.push({ kind: "meta", text, key, file });
  }
  return rows;
}

/** 用户在某一行上留下的批注 */
export interface ReviewNote {
  key: string;
  file: string;
  line: number;
  side: "old" | "new";
  /** 被批注的那一行原文（含 diff 前缀），便于模型定位 */
  code: string;
  text: string;
}

/** 把批注汇总成回灌给 Agent 的指令：按 文件:行号 定位，逐条给出意见 */
export function buildReviewFeedback(notes: ReviewNote[]): string {
  const lines = [
    "以下是用户对本次改动的行级审阅意见，请逐条处理（只改涉及的位置，不要顺手改其他代码）：",
    ""
  ];
  notes.forEach((note, i) => {
    lines.push(`${i + 1}. ${note.file}:${note.line}${note.side === "old" ? "（被删除的行）" : ""}`);
    if (note.code.trim()) lines.push(`   ${note.code}`);
    lines.push(`   意见：${note.text}`);
  });
  lines.push("", "请运行相关检查并汇报结果，保留改动供我审阅。");
  return lines.join("\n");
}

export type DiffLineKind = "add" | "del" | "ctx" | "meta";

export interface ParsedDiffLine {
  kind: DiffLineKind;
  oldLine: number | null;
  newLine: number | null;
  text: string;
}

export interface ParsedDiffFile {
  path: string;
  additions: number;
  deletions: number;
  lines: ParsedDiffLine[];
}

export interface DiffLineAnnotation {
  id: string;
  filePath: string;
  line: number;
  snippet: string;
  comment: string;
}

const SANDBOX_HUNK_RE = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/;

function normalizeDiffFilePath(raw: string): string {
  const value = raw.trim();
  if (!value.startsWith('"') || !value.endsWith('"')) return value.replace(/^[ab]\//, "");
  // Git quotes non-ASCII path bytes in octal. Decode only quoted paths so a literal
  // backslash in a filename can never turn into part of another file's path.
  const escapes: Record<string, string> = { n: "\n", r: "\r", t: "\t", b: "\b", a: "\x07", f: "\f", v: "\v" };
  return value.slice(1, -1).replace(/^[ab]\//, "").replace(/(?:\\[0-3][0-7]{2})+|\\./g, encoded => {
    if (encoded.length === 2) return escapes[encoded[1]] ?? encoded[1];
    const bytes = Uint8Array.from(encoded.slice(1).split("\\"), oct => parseInt(oct, 8));
    return new TextDecoder().decode(bytes);
  });
}

/** 按文件分组解析 unified diff，供群聊沙箱抽屉展示可折叠文件卡片与行级批注。 */
export function parseUnifiedDiff(diffText: string): ParsedDiffFile[] {
  if (!diffText.trim()) return [];
  const rawLines = diffText.replace(/\r\n/g, "\n").split("\n");
  const files: ParsedDiffFile[] = [];
  let current: ParsedDiffFile | null = null;
  let oldNum = 0;
  let newNum = 0;

  const ensureFile = (filePath: string) => {
    const cleaned = normalizeDiffFilePath(filePath);
    if (!current || current.path !== cleaned) {
      current = { path: cleaned, additions: 0, deletions: 0, lines: [] };
      files.push(current);
    }
    return current;
  };

  for (const line of rawLines) {
    if (line.startsWith("diff --git ")) {
      const match = /^diff --git ("?a\/.+?"?|\/dev\/null) ("?b\/.+"?|\/dev\/null)$/.exec(line);
      const nextPath = match ? (match[2] === "/dev/null" ? match[1] : match[2]) : line.slice("diff --git ".length);
      current = { path: normalizeDiffFilePath(nextPath), additions: 0, deletions: 0, lines: [] };
      files.push(current);
      continue;
    }
    if (line.startsWith("+++ ") && !current?.lines.length) {
      const target = line.slice(4).trim();
      if (target && target !== "/dev/null") {
        if (!current) ensureFile(target);
        else current.path = normalizeDiffFilePath(target);
      }
      continue;
    }
    if ((line.startsWith("--- ") && !current?.lines.length) || line.startsWith("index ") || line.startsWith("new file mode") || line.startsWith("deleted file mode")) {
      continue;
    }

    const hunk = SANDBOX_HUNK_RE.exec(line);
    if (hunk) {
      if (!current) ensureFile("(未命名文件)");
      oldNum = Number(hunk[1]);
      newNum = Number(hunk[2]);
      current!.lines.push({ kind: "meta", oldLine: null, newLine: null, text: line });
      continue;
    }

    if (!current) continue;

    if (line.startsWith("+")) {
      current.additions += 1;
      current.lines.push({ kind: "add", oldLine: null, newLine: newNum, text: line.slice(1) });
      newNum += 1;
    } else if (line.startsWith("-")) {
      current.deletions += 1;
      current.lines.push({ kind: "del", oldLine: oldNum, newLine: null, text: line.slice(1) });
      oldNum += 1;
    } else if (line.startsWith(" ")) {
      current.lines.push({ kind: "ctx", oldLine: oldNum, newLine: newNum, text: line.slice(1) });
      oldNum += 1;
      newNum += 1;
    } else if (line.startsWith("\\ No newline")) {
      current.lines.push({ kind: "meta", oldLine: null, newLine: null, text: line });
    }
  }

  return files.filter((f) => f.lines.length > 0);
}

/** 将行级批注列表格式化为可直接驱动 Bot 工作树定向修订的指令（Orca `path:line` 风格）。 */
export function formatDiffAnnotationsPrompt(annotations: readonly DiffLineAnnotation[]): string {
  if (annotations.length === 0) return "";
  const items = annotations.map((item, idx) => {
    const codeHint = item.snippet.trim() ? `  代码行：\`${item.snippet.trim().slice(0, 120)}\`\n` : "";
    return `${idx + 1}. \`${item.filePath}:${item.line}\`\n${codeHint}  修改意见：${item.comment.trim()}`;
  });
  return [
    "【行级 Diff 审阅批注 · 请在当前工作树定向修订】",
    "请逐条处理以下行级审阅意见，改完后运行相关类型检查/单测验证并汇报结果：",
    "",
    ...items
  ].join("\n");
}

export type SideBySideDiffRow =
  | { kind: "meta"; text: string }
  | { kind: "pair"; left: ParsedDiffLine | null; right: ParsedDiffLine | null };

/**
 * 将 unified diff 行序列转换为双栏并排（Side-by-Side）视图行：
 * - hunk 头（meta）保持通栏展示；
 * - 上下文行（ctx）左右对齐；
 * - 连续的删除块与新增块按行配对，缺失侧用 null 补位。
 */
export function buildSideBySideRows(lines: readonly ParsedDiffLine[]): SideBySideDiffRow[] {
  const rows: SideBySideDiffRow[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (line.kind === "meta") {
      rows.push({ kind: "meta", text: line.text });
      i++;
      continue;
    }
    if (line.kind === "ctx") {
      rows.push({ kind: "pair", left: line, right: line });
      i++;
      continue;
    }
    const dels: ParsedDiffLine[] = [];
    const adds: ParsedDiffLine[] = [];
    while (i < lines.length && (lines[i].kind === "del" || lines[i].kind === "add")) {
      if (lines[i].kind === "del") dels.push(lines[i]);
      else adds.push(lines[i]);
      i++;
    }
    const count = Math.max(dels.length, adds.length);
    for (let k = 0; k < count; k++) {
      rows.push({ kind: "pair", left: dels[k] ?? null, right: adds[k] ?? null });
    }
  }
  return rows;
}
