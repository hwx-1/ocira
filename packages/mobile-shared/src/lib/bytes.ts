/**
 * 字节工具：UTF-8 编解码（含流式增量解码）与 base64url。
 * 纯函数实现，不依赖 TextEncoder / TextDecoder / btoa 等宿主全局，便于在 Node 下做协议联调。
 */

const STANDARD_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
const URL_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";

const DECODE_LOOKUP = new Int8Array(128).fill(-1);
for (let i = 0; i < STANDARD_ALPHABET.length; i++) {
  DECODE_LOOKUP[STANDARD_ALPHABET.charCodeAt(i)] = i;
}

export function utf8Encode(text: string): Uint8Array {
  const out: number[] = [];
  for (let i = 0; i < text.length; i++) {
    let code = text.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
      const next = text.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        code = (code - 0xd800) * 0x400 + (next - 0xdc00) + 0x10000;
        i++;
      }
    }
    if (code < 0x80) {
      out.push(code);
    } else if (code < 0x800) {
      out.push(0xc0 | (code >> 6), 0x80 | (code & 0x3f));
    } else if (code < 0x10000) {
      out.push(0xe0 | (code >> 12), 0x80 | ((code >> 6) & 0x3f), 0x80 | (code & 0x3f));
    } else {
      out.push(
        0xf0 | (code >> 18),
        0x80 | ((code >> 12) & 0x3f),
        0x80 | ((code >> 6) & 0x3f),
        0x80 | (code & 0x3f)
      );
    }
  }
  return Uint8Array.from(out);
}

export function utf8Decode(bytes: Uint8Array): string {
  let out = "";
  let i = 0;
  while (i < bytes.length) {
    const lead = bytes[i++];
    let code: number;
    if (lead < 0x80) {
      code = lead;
    } else if (lead >= 0xc0 && lead < 0xe0 && i < bytes.length) {
      code = ((lead & 0x1f) << 6) | (bytes[i++] & 0x3f);
    } else if (lead >= 0xe0 && lead < 0xf0 && i + 1 < bytes.length) {
      code = ((lead & 0x0f) << 12) | ((bytes[i++] & 0x3f) << 6) | (bytes[i++] & 0x3f);
    } else if (lead >= 0xf0 && i + 2 < bytes.length) {
      code =
        ((lead & 0x07) << 18) |
        ((bytes[i++] & 0x3f) << 12) |
        ((bytes[i++] & 0x3f) << 6) |
        (bytes[i++] & 0x3f);
    } else {
      // 非法字节：按替换字符处理，避免抛错打断流
      code = 0xfffd;
    }
    if (code > 0xffff) {
      const rest = code - 0x10000;
      out += String.fromCharCode(0xd800 + (rest >> 10), 0xdc00 + (rest & 0x3ff));
    } else {
      out += String.fromCharCode(code);
    }
  }
  return out;
}

/**
 * 流式 UTF-8 解码：分片边界上的多字节序列留到下一批，避免中文被截成乱码。
 */
export function createUtf8StreamDecoder(): (chunk: Uint8Array) => string {
  let pending = new Uint8Array(0);
  return (chunk: Uint8Array): string => {
    if (chunk.length === 0) return "";
    const merged = new Uint8Array(pending.length + chunk.length);
    merged.set(pending, 0);
    merged.set(chunk, pending.length);

    // 末尾最多 3 个字节可能是未收齐的多字节序列：回退到它的首字节处
    let cut = merged.length;
    for (let i = Math.max(0, merged.length - 3); i < merged.length; i++) {
      const byte = merged[i];
      if (byte < 0xc0) continue;
      const need = byte >= 0xf0 ? 4 : byte >= 0xe0 ? 3 : 2;
      if (i + need > merged.length) {
        cut = i;
        break;
      }
    }
    pending = merged.slice(cut);
    return utf8Decode(merged.subarray(0, cut));
  };
}

export function toBase64Url(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.length; i += 3) {
    const b0 = bytes[i];
    const hasB1 = i + 1 < bytes.length;
    const hasB2 = i + 2 < bytes.length;
    const b1 = hasB1 ? bytes[i + 1] : 0;
    const b2 = hasB2 ? bytes[i + 2] : 0;
    out += URL_ALPHABET[b0 >> 2];
    out += URL_ALPHABET[((b0 & 0x03) << 4) | (b1 >> 4)];
    out += hasB1 ? URL_ALPHABET[((b1 & 0x0f) << 2) | (b2 >> 6)] : "";
    out += hasB2 ? URL_ALPHABET[b2 & 0x3f] : "";
  }
  return out;
}

export function fromBase64Url(value: string): Uint8Array {
  const normalized = value.replace(/-/g, "+").replace(/_/g, "/").replace(/=+$/, "");
  const out: number[] = [];
  let buffer = 0;
  let bits = 0;
  for (let i = 0; i < normalized.length; i++) {
    const code = normalized.charCodeAt(i);
    const digit = code < 128 ? DECODE_LOOKUP[code] : -1;
    if (digit < 0) continue;
    buffer = (buffer << 6) | digit;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      out.push((buffer >> bits) & 0xff);
    }
  }
  return Uint8Array.from(out);
}
