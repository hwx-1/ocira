import { StringDecoder } from "node:string_decoder";
import { readFileBlock, withPinnedFile } from "../../system/file-reader.js";

export const MAX_READ_CHARS = 30_000;
interface LineRange { startLine?: number; endLine?: number; withLineNumbers?: boolean }

/** Count the complete file while keeping only one bounded page and an
 * unfinished line. Chunk boundaries may split either CRLF or a UTF-8 codepoint. */
class TextPage {
  private readonly first: number;
  private readonly last: number;
  private readonly numbered: boolean;
  private line = 1;
  private partial = "";
  private content: string[] = [];
  private chars = 0;
  private clipped = false;
  private full = false;

  constructor(range: LineRange, private budget: number) {
    this.first = Math.max(1, range.startLine ?? 1);
    this.last = Math.max(this.first, range.endLine ?? Infinity);
    this.numbered = !!range.withLineNumbers || range.startLine !== undefined || range.endLine !== undefined;
  }

  push(chunk: string) {
    let start = 0;
    for (;;) {
      const newline = chunk.indexOf("\n", start);
      if (!this.full && this.line <= this.last && this.partial.length < this.budget + 2) {
        const end = Math.min(newline < 0 ? chunk.length : newline, start + this.budget + 2 - this.partial.length);
        this.partial += chunk.slice(start, end);
      }
      if (newline < 0) break;
      if (this.line >= this.first && this.line <= this.last && !this.full) {
        this.append(this.partial.endsWith("\r") ? this.partial.slice(0, -1) : this.partial);
      }
      this.partial = "";
      this.line++;
      start = newline + 1;
    }
  }

  private append(raw: string) {
    const text = this.numbered ? this.line + ": " + raw : raw;
    if (this.chars + text.length > this.budget) {
      if (!this.content.length) {
        this.content.push(text.slice(0, this.budget));
        this.clipped = true;
      }
      this.full = true;
      return;
    }
    this.content.push(text);
    this.chars += text.length + 1;
  }

  finish() {
    // A start beyond EOF still returns the final line, as in fs.readFiles.
    if (!this.full && this.line <= this.last) this.append(this.partial);
    const startLine = Math.min(this.first, this.line);
    const endLine = startLine + this.content.length - 1;
    const truncated = this.clipped || endLine < Math.min(this.last, this.line);
    const nextHint = this.clipped ? "第 " + startLine + " 行过长，已截断。请用 fs.searchCode 定位所需片段。"
      : truncated ? "文件共 " + this.line + " 行，当前仅返回第 " + startLine + "-" + endLine + " 行，请传 startLine: " + (endLine + 1) + " 继续读取" : undefined;
    return { totalLines: this.line, startLine, endLine, truncated, ...(nextHint && { nextHint }), content: this.content.join("\n") };
  }
}

export function fileExcerpt(raw: string, options: LineRange, budget = MAX_READ_CHARS) {
  if (!options.startLine && !options.endLine && !options.withLineNumbers && raw.length <= budget) {
    const totalLines = raw.split("\n").length;
    return { totalLines, startLine: 1, endLine: totalLines, truncated: false, content: raw };
  }
  const page = new TextPage(options, budget);
  page.push(raw);
  return page.finish();
}

export function readTextPage(file: string, options: LineRange, signal?: AbortSignal) {
  return withPinnedFile(file, signal, async (handle, stat) => {
    const buffer = Buffer.allocUnsafe(Math.min(stat.size, 64 * 1024));
    if (stat.size === buffer.length) {
      await readFileBlock(handle, buffer, 0, signal);
      return fileExcerpt(buffer.toString("utf8"), options);
    }
    const page = new TextPage(options, MAX_READ_CHARS);
    const decoder = new StringDecoder("utf8");
    for (let offset = 0; offset < stat.size; offset += buffer.length) {
      const block = buffer.subarray(0, stat.size - offset);
      await readFileBlock(handle, block, offset, signal);
      page.push(decoder.write(block));
    }
    page.push(decoder.end());
    return page.finish();
  });
}
