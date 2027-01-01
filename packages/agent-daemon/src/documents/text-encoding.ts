export type DecodedTextEncoding = "utf-8" | "utf-16le" | "utf-16be" | "gb18030";

export class TextBinaryError extends Error {
  constructor(message = "文件包含二进制内容，请上传纯文本。") {
    super(message);
    this.name = "TextBinaryError";
  }
}

export class TextEncodingError extends Error {
  constructor(message = "文本编码不受支持，请另存为 UTF-8 后重试。") {
    super(message);
    this.name = "TextEncodingError";
  }
}

const BINARY_CONTROL_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;

/**
 * Decode uploaded plain-text or XML bytes safely:
 * - UTF-16LE / UTF-16BE when explicitly marked by BOM (rejecting embedded NULs)
 * - Strict UTF-8 (rejecting NUL bytes)
 * - Strict GB18030 fallback (covers GBK / GB2312 Chinese CSV/TXT exports) while
 *   rejecting raw binary control bytes so arbitrary binaries cannot slip through.
 */
export function decodeTextBytes(bytes: Uint8Array, options?: { allowLegacyFallback?: boolean }): {
  text: string;
  encoding: DecodedTextEncoding;
} {
  const allowLegacyFallback = options?.allowLegacyFallback ?? true;
  if (bytes.byteLength >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) {
    let text: string;
    try {
      text = new TextDecoder("utf-16le", { fatal: true }).decode(bytes);
    } catch {
      throw new TextEncodingError();
    }
    if (text.includes("\0")) throw new TextBinaryError();
    return { text, encoding: "utf-16le" };
  }
  if (bytes.byteLength >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
    let text: string;
    try {
      text = new TextDecoder("utf-16be", { fatal: true }).decode(bytes);
    } catch {
      throw new TextEncodingError();
    }
    if (text.includes("\0")) throw new TextBinaryError();
    return { text, encoding: "utf-16be" };
  }
  if (bytes.includes(0)) throw new TextBinaryError();
  try {
    return { text: new TextDecoder("utf-8", { fatal: true }).decode(bytes), encoding: "utf-8" };
  } catch {
    if (!allowLegacyFallback) throw new TextEncodingError();
  }
  try {
    const text = new TextDecoder("gb18030", { fatal: true }).decode(bytes);
    if (BINARY_CONTROL_RE.test(text)) throw new TextEncodingError();
    return { text, encoding: "gb18030" };
  } catch (error) {
    if (error instanceof TextBinaryError || error instanceof TextEncodingError) throw error;
    throw new TextEncodingError();
  }
}
