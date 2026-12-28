import matter from "gray-matter";

export interface FrontmatterDocument {
  data: Record<string, unknown>;
  body: string;
  raw: string;
  complete: boolean;
}

/**
 * 只解析已经限量读入的文本。gray-matter/js-yaml 仅构造数据，不执行脚本。
 * 调用方负责保证 prefix 足够大；未闭合的 frontmatter 会显式标记为不完整。
 */
export function parseMarkdownFrontmatter(text: string): FrontmatterDocument {
  const normalized = text.replace(/^\uFEFF/, "");
  const opening = /^---[ \t]*\r?\n/.exec(normalized);
  if (!opening) {
    return { data: {}, body: normalized, raw: "", complete: true };
  }

  const afterOpening = normalized.slice(opening[0].length);
  const closing = /(?:^|\r?\n)(?:---|\.\.\.)[ \t]*(?=\r?\n|$)/.exec(afterOpening);
  if (!closing) {
    return { data: {}, body: "", raw: afterOpening, complete: false };
  }

  const raw = afterOpening.slice(0, closing.index);
  const closingEnd = closing.index + closing[0].length;
  const bodyStart = afterOpening.slice(closingEnd).replace(/^\r?\n/, "");
  // Only the delimited YAML is data. Do not pass the body or any user-selected
  // language identifier to a frontmatter engine or cache entire skill files.
  const parsed = matter(`---\n${raw}\n---\n`, { language: "yaml" });
  const data = isRecord(parsed.data) ? parsed.data : {};
  return { data, body: bodyStart, raw, complete: true };
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function stringValue(value: unknown): string | undefined {
  if (typeof value === "string" && value.trim()) return value.trim();
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  return undefined;
}

export function stringArray(value: unknown): string[] {
  if (Array.isArray(value)) return value.filter((item): item is string => typeof item === "string");
  if (typeof value === "string") return [value];
  return [];
}

export function nestedRecord(value: unknown, key: string): Record<string, unknown> | undefined {
  if (!isRecord(value)) return undefined;
  const nested = value[key];
  return isRecord(nested) ? nested : undefined;
}
