/**
 * 文档浏览与交互原型预览的统一类型与格式判定：
 * 文件编辑器、会话文档卡片、项目素材卡片、对话代码块与右侧预览画布共用这一套规则。
 */

export type PreviewKind = "markdown" | "html" | "svg" | "mermaid" | "table" | "code";

export type PreviewViewMode = "preview" | "split" | "code";

export type PreviewViewport = "responsive" | "desktop" | "tablet" | "mobile";

export type PreviewSource = "file" | "artifact" | "codeblock";

export interface PreviewTarget {
  id: string;
  title: string;
  kind: PreviewKind;
  content: string;
  language?: string;
  source: PreviewSource;
  /** 工作区绝对路径（支持磁盘热更新、相对资源解析与直接编辑保存） */
  filePath?: string;
  /** 会话交付文档 ID（支持直接下载保存） */
  artifactId?: string;
  mimeType?: string;
  size?: number;
  readOnly?: boolean;
  dirty?: boolean;
  updatedAt: number;
}

export interface MarkdownHeading {
  id: string;
  level: number;
  text: string;
}

export interface ParsedDelimitedTable {
  headers: string[];
  rows: string[][];
  totalRows: number;
  truncated: boolean;
}

function extensionOf(nameOrPath: string): string {
  const clean = nameOrPath.trim().split(/[?#]/)[0] ?? "";
  const base = clean.split(/[\\/]/).pop() ?? clean;
  const dot = base.lastIndexOf(".");
  return dot > 0 ? base.slice(dot + 1).toLowerCase() : "";
}

/** 按文件名或 MIME 判定是否支持富视图预览（返回 null 表示普通代码/二进制文件） */
export function detectFilePreviewKind(nameOrPath: string, mimeType?: string): PreviewKind | null {
  const ext = extensionOf(nameOrPath);
  const mime = (mimeType ?? "").toLowerCase();
  if (ext === "md" || ext === "markdown" || ext === "mdx" || mime === "text/markdown") return "markdown";
  if (ext === "html" || ext === "htm" || mime === "text/html") return "html";
  if (ext === "svg" || mime === "image/svg+xml") return "svg";
  if (ext === "mmd" || ext === "mermaid" || mime === "text/vnd.mermaid") return "mermaid";
  if (ext === "csv" || ext === "tsv" || mime === "text/csv" || mime === "text/tab-separated-values") return "table";
  return null;
}

/** 判定对话/文档里的围栏代码块是否支持交互预览 */
export function detectCodeBlockPreviewKind(lang: string, content: string): PreviewKind | null {
  const normalized = lang.trim().toLowerCase();
  const trimmed = content.trim();
  if (!trimmed) return null;

  if (normalized === "mermaid" || normalized === "mmd") {
    return "mermaid";
  }
  if (normalized === "svg" || (normalized === "xml" && /<svg[\s>]/i.test(trimmed))) {
    return /<svg[\s>]/i.test(trimmed) ? "svg" : null;
  }
  if (normalized === "html" || normalized === "htm") {
    // 含基础 HTML 标签即可作为原型渲染；过滤掉纯注释或无标签片段
    return /<[a-z!][\s\S]*?>/i.test(trimmed) ? "html" : null;
  }
  if (normalized === "csv" || normalized === "tsv") {
    const lines = trimmed.split(/\r?\n/).filter((line) => line.trim().length > 0);
    const sep = normalized === "tsv" ? "\t" : ",";
    return lines.length >= 2 && lines[0].includes(sep) ? "table" : null;
  }
  return null;
}

export function isVisualPreviewKind(kind: PreviewKind): boolean {
  return kind !== "code";
}

export function previewKindLabel(kind: PreviewKind): string {
  switch (kind) {
    case "markdown":
      return "Markdown 文档";
    case "html":
      return "网页原型";
    case "svg":
      return "SVG 矢量图";
    case "mermaid":
      return "Mermaid 图表";
    case "table":
      return "数据表格";
    default:
      return "源码";
  }
}

export function defaultExtensionForKind(kind: PreviewKind, language?: string): string {
  switch (kind) {
    case "markdown":
      return "md";
    case "html":
      return "html";
    case "svg":
      return "svg";
    case "mermaid":
      return "mmd";
    case "table":
      return language?.toLowerCase() === "tsv" ? "tsv" : "csv";
    default: {
      const clean = (language ?? "").trim().toLowerCase().replace(/[^a-z0-9]/g, "");
      return clean || "txt";
    }
  }
}

export function isTsvSource(nameOrPath?: string, language?: string, content?: string): boolean {
  const ext = nameOrPath ? extensionOf(nameOrPath) : "";
  if (ext === "tsv" || language?.toLowerCase() === "tsv") return true;
  if (ext === "csv" || language?.toLowerCase() === "csv") return false;
  if (content) {
    const first = content.split(/\r?\n/, 1)[0] ?? "";
    return first.includes("\t") && !first.includes(",");
  }
  return false;
}

/**
 * RFC 4180 兼容的 CSV/TSV 解析器：支持引号包裹字段、双引号转义与单元格内换行，
 * 并限制展示行数防止超大表格卡死渲染。
 */
export function parseDelimitedTable(text: string, delimiter: "," | "\t" = ",", maxRows = 500): ParsedDelimitedTable {
  const rows: string[][] = [];
  let currentRow: string[] = [];
  let currentCell = "";
  let inQuotes = false;
  const src = text.replace(/^\uFEFF/, "");

  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (inQuotes) {
      if (ch === '"') {
        if (src[i + 1] === '"') {
          currentCell += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        currentCell += ch;
      }
      continue;
    }
    if (ch === '"' && currentCell.length === 0) {
      inQuotes = true;
    } else if (ch === delimiter) {
      currentRow.push(currentCell.trim());
      currentCell = "";
    } else if (ch === "\r" || ch === "\n") {
      if (ch === "\r" && src[i + 1] === "\n") i++;
      currentRow.push(currentCell.trim());
      if (currentRow.some((cell) => cell.length > 0)) rows.push(currentRow);
      currentRow = [];
      currentCell = "";
    } else {
      currentCell += ch;
    }
  }
  if (currentCell.length > 0 || currentRow.length > 0) {
    currentRow.push(currentCell.trim());
    if (currentRow.some((cell) => cell.length > 0)) rows.push(currentRow);
  }

  if (rows.length === 0) {
    return { headers: [], rows: [], totalRows: 0, truncated: false };
  }
  const colCount = rows.reduce((max, row) => Math.max(max, row.length), 0);
  const pad = (row: string[]) => Array.from({ length: colCount }, (_, idx) => row[idx] ?? "");
  const headers = pad(rows[0]);
  const body = rows.slice(1);
  const truncated = body.length > maxRows;
  return {
    headers,
    rows: (truncated ? body.slice(0, maxRows) : body).map(pad),
    totalRows: body.length,
    truncated
  };
}

/** 将标题正文规整为稳定且兼容中文的锚点 ID */
export function slugifyHeading(raw: string): string {
  const plain = raw
    .replace(/`([^`]+)`/g, "$1")
    .replace(/!\[([^\]]*)\]\([^)]+\)/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/[*_~]/g, "")
    .trim()
    .toLowerCase();
  const slug = plain
    .replace(/[^\p{L}\p{N}\s-]/gu, "")
    .replace(/\s+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "");
  return slug || "section";
}

/** 扫描 Markdown 标题生成目录大纲（严格跳过围栏代码块内部的 `#` 注释） */
export function extractMarkdownHeadings(src: string): MarkdownHeading[] {
  const lines = src.replace(/\r\n?/g, "\n").split("\n");
  const headings: MarkdownHeading[] = [];
  const counts = new Map<string, number>();
  let fenceMarker: string | null = null;

  for (const line of lines) {
    const fence = line.match(/^\s*(`{3,}|~{3,})/);
    if (fence) {
      if (!fenceMarker) {
        fenceMarker = fence[1][0];
      } else if (line.trim().startsWith(fenceMarker.repeat(3)) && line.trim().replace(/[`~]/g, "") === "") {
        fenceMarker = null;
      }
      continue;
    }
    if (fenceMarker) continue;
    const match = line.match(/^(#{1,6})\s+(.+?)\s*#*\s*$/);
    if (!match) continue;
    const level = match[1].length;
    const text = match[2].trim();
    const base = slugifyHeading(text);
    const seen = (counts.get(base) ?? 0) + 1;
    counts.set(base, seen);
    headings.push({
      id: seen === 1 ? base : `${base}-${seen}`,
      level,
      text
    });
  }
  return headings;
}
