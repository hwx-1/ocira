/**
 * Single source of truth for stripping untrusted/non-intent text (code blocks,
 * blockquotes, and editor inline-edit boilerplate) before analyzing user intent
 * or negative tool constraints.
 */

export interface SanitizedUserTurn {
  /** Trimmed original user prompt. */
  raw: string;
  /** Extracted requirement when wrapped by the desktop inline-edit template. */
  inlineEdit?: string;
  /** Canonical text with fenced code blocks and blockquotes stripped. */
  text: string;
  /** True when the prompt originated from the editor inline-edit wrapper. */
  isInlineEdit: boolean;
}

/** Strip fenced code blocks and quoted lines before analyzing user intent. */
export function stripQuotedAndCode(raw: string): string {
  return raw
    .replace(/(```|~~~)[\s\S]*?(?:\1|$)/g, " ")
    .replace(/^[ \t]*>.*$/gm, " ")
    .trim();
}

/**
 * The editor wraps a single-file instruction with negative boilerplate
 * ("不要顺带重构无关代码") and a selected code sample. Neither is user intent.
 */
export function unwrapInlineEditRequest(input: string): string | undefined {
  const match = /^请在当前项目里直接修改文件：[^\n]+\n\n修改要求：\n([\s\S]*?)\n\n(?:下面是当前选中的第 \d+-\d+ 行，作为改动范围的参考：|执行约束：)/u.exec(input.trim());
  return match?.[1].trim();
}

export function sanitizeUserTurn(raw: string): SanitizedUserTurn {
  const trimmed = raw.trim();
  const inlineEdit = unwrapInlineEditRequest(trimmed);
  const candidate = inlineEdit ?? trimmed;
  return {
    raw: trimmed,
    inlineEdit,
    text: stripQuotedAndCode(candidate),
    isInlineEdit: inlineEdit !== undefined
  };
}
