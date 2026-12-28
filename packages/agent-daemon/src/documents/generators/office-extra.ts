import zlib from "node:zlib";
import type { DocumentSection, DocumentTable } from "../generate.js";

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(buf: Buffer): number {
  let c = 0xFFFFFFFF;
  for (let i = 0; i < buf.length; i++) c = CRC32_TABLE[(c ^ buf[i]) & 0xFF] ^ (c >>> 8);
  return (c ^ 0xFFFFFFFF) >>> 0;
}

/**
 * Spec-exact ordered ZIP writer so EPUB's `mimetype` is guaranteed to be
 * the very first entry, stored uncompressed (method 0) with zero extra bytes.
 */
function buildOrderedZip(entries: Array<{ name: string; data: Buffer; compress: boolean }>): Uint8Array {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, "utf8");
    const method = entry.compress ? 8 : 0;
    const payload = entry.compress ? zlib.deflateRawSync(entry.data) : entry.data;
    const crc = crc32(entry.data);

    const local = Buffer.alloc(30 + nameBuf.length);
    local.writeUInt32LE(0x04034B50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6); // UTF-8 filename flag
    local.writeUInt16LE(method, 8);
    local.writeUInt16LE(0, 10);
    local.writeUInt16LE(0, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(payload.length, 18);
    local.writeUInt32LE(entry.data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    nameBuf.copy(local, 30);
    localParts.push(local, payload);

    const central = Buffer.alloc(46 + nameBuf.length);
    central.writeUInt32LE(0x02014B50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt16LE(0, 12);
    central.writeUInt16LE(0, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(payload.length, 20);
    central.writeUInt32LE(entry.data.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE(0, 38);
    central.writeUInt32LE(offset, 42);
    nameBuf.copy(central, 46);
    centralParts.push(central);

    offset += local.length + payload.length;
  }

  const centralDir = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054B50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralDir.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return new Uint8Array(Buffer.concat([...localParts, centralDir, eocd]));
}

function escapeHtml(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function escapeXml(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");
}

function encodeRtfText(text: string): string {
  let out = "";
  for (const ch of text) {
    const code = ch.codePointAt(0)!;
    if (ch === "\\" || ch === "{" || ch === "}") out += "\\" + ch;
    else if (ch === "\n") out += "\\line ";
    else if (code < 128) out += ch;
    else if (code <= 0xFFFF) {
      const signed = code > 32767 ? code - 65536 : code;
      out += `\\u${signed}?`;
    } else {
      // Surrogate pair for RTF Unicode encoding
      const offset = code - 0x10000;
      const hi = 0xD800 + (offset >> 10);
      const lo = 0xDC00 + (offset & 0x3FF);
      out += `\\u${hi - 65536}?\\u${lo - 65536}?`;
    }
  }
  return out;
}

/** Generate an RTF 1.x document with proper Unicode (\uN) escapes for CJK text. */
export function makeRtf(title: string, sections: DocumentSection[], rawContent?: string): Uint8Array {
  if (rawContent?.trim().startsWith("{\\rtf")) {
    return new TextEncoder().encode(rawContent.trim() + "\n");
  }
  const parts: string[] = [
    "{\\rtf1\\ansi\\ansicpg65001\\deff0{\\fonttbl{\\f0\\fnil\\fcharset134 PingFang SC;}{\\f1\\fswiss Arial;}}",
    "{\\colortbl;\\red31\\green63\\blue141;\\red32\\green40\\blue61;}",
    `\\f0\\fs36\\b\\cf1 ${encodeRtfText(title)}\\b0\\cf2\\par\\par`
  ];
  for (const section of sections) {
    if (section.heading) parts.push(`\\fs28\\b\\cf1 ${encodeRtfText(section.heading)}\\b0\\cf2\\par`);
    for (const paragraph of section.paragraphs) {
      parts.push(`\\fs22 ${encodeRtfText(paragraph)}\\par`);
    }
    for (const bullet of section.bullets ?? []) {
      parts.push(`\\fs22 \\bullet  ${encodeRtfText(bullet)}\\par`);
    }
    parts.push("\\par");
  }
  parts.push("}");
  return new TextEncoder().encode(parts.join("\n"));
}

/** Generate a standalone, clean, responsive HTML5 document (or pass through a provided full HTML prototype). */
export function makeHtml(title: string, sections: DocumentSection[], tables?: DocumentTable[], rawContent?: string): Uint8Array {
  const trimmed = rawContent?.trim();
  if (trimmed && /<(?:!doctype\s+html|html\b|body\b|div\b|main\b|section\b)/iu.test(trimmed)) {
    const doc = /<!doctype\s+html|<html\b/iu.test(trimmed)
      ? trimmed
      : `<!DOCTYPE html>\n<html lang="zh-CN">\n<head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeHtml(title)}</title></head>\n<body>\n${trimmed}\n</body>\n</html>\n`;
    return new TextEncoder().encode(doc);
  }
  const bodyBlocks: string[] = [`<h1>${escapeHtml(title)}</h1>`];
  for (const section of sections) {
    const inner: string[] = [];
    if (section.heading) inner.push(`<h2>${escapeHtml(section.heading)}</h2>`);
    for (const paragraph of section.paragraphs) {
      inner.push(`<p>${escapeHtml(paragraph).replaceAll("\n", "<br>")}</p>`);
    }
    if (section.bullets?.length) {
      inner.push(`<ul>${section.bullets.map(b => `<li>${escapeHtml(b)}</li>`).join("")}</ul>`);
    }
    bodyBlocks.push(`<section>${inner.join("\n")}</section>`);
  }
  for (const table of tables ?? []) {
    const caption = table.name ? `<h2>${escapeHtml(table.name)}</h2>` : "";
    const thead = `<thead><tr>${table.headers.map(h => `<th>${escapeHtml(h)}</th>`).join("")}</tr></thead>`;
    const tbody = `<tbody>${table.rows.map(r => `<tr>${r.map(c => `<td>${escapeHtml(c)}</td>`).join("")}</tr>`).join("")}</tbody>`;
    bodyBlocks.push(`<section>${caption}<table>${thead}${tbody}</table></section>`);
  }
  const html = `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)}</title>
<style>
  :root { color-scheme: light; font-family: -apple-system, BlinkMacSystemFont, "PingFang SC", "Microsoft YaHei", sans-serif; }
  body { max-width: 880px; margin: 40px auto; padding: 0 24px; color: #20283d; line-height: 1.75; background: #fff; }
  h1 { color: #1f3f8d; border-bottom: 2px solid #edf3ff; padding-bottom: 12px; }
  h2 { color: #1f3f8d; margin-top: 28px; }
  table { border-collapse: collapse; width: 100%; margin: 16px 0; font-size: 14px; }
  th, td { border: 1px solid #d6dfee; padding: 8px 12px; text-align: left; }
  th { background: #edf3ff; color: #1f3f8d; }
  ul { padding-left: 22px; }
</style>
</head>
<body>
${bodyBlocks.join("\n")}
</body>
</html>
`;
  return new TextEncoder().encode(html);
}

/** Generate a standards-compliant EPUB 3 eBook ZIP (mimetype stored uncompressed first per EPUB spec). */
export function makeEpub(title: string, sections: DocumentSection[]): Uint8Array {
  const entries: Array<{ name: string; data: Buffer; compress: boolean }> = [
    // EPUB spec strictly requires `mimetype` as entry 0, uncompressed (method 0).
    { name: "mimetype", data: Buffer.from("application/epub+zip", "ascii"), compress: false }
  ];

  const chapters = sections.length > 0 ? sections : [{ heading: title, paragraphs: [title] }];
  const now = new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
  const bookId = `urn:uuid:ocira-${Date.now()}`;

  const containerXml = `<?xml version="1.0" encoding="UTF-8"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
  <rootfiles>
    <rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/>
  </rootfiles>
</container>`;
  entries.push({ name: "META-INF/container.xml", data: Buffer.from(containerXml, "utf8"), compress: true });

  const manifestItems: string[] = [
    `<item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>`
  ];
  const spineItems: string[] = [];
  const navLinks: string[] = [];

  chapters.forEach((chapter, idx) => {
    const id = `ch${idx + 1}`;
    const href = `${id}.xhtml`;
    const heading = chapter.heading || `第 ${idx + 1} 章`;
    manifestItems.push(`<item id="${id}" href="${href}" media-type="application/xhtml+xml"/>`);
    spineItems.push(`<itemref idref="${id}"/>`);
    navLinks.push(`<li><a href="${href}">${escapeXml(heading)}</a></li>`);

    const paragraphs = chapter.paragraphs.map(p => `<p>${escapeXml(p)}</p>`).join("\n");
    const bullets = chapter.bullets?.length
      ? `<ul>${chapter.bullets.map(b => `<li>${escapeXml(b)}</li>`).join("")}</ul>`
      : "";
    const xhtml = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE html>
<html xmlns="http://www.w3.org/1999/xhtml" xml:lang="zh-CN">
<head><meta charset="UTF-8"/><title>${escapeXml(heading)}</title></head>
<body>
<h1>${escapeXml(heading)}</h1>
${paragraphs}
${bullets}
</body>
</html>`;
    entries.push({ name: `OEBPS/${href}`, data: Buffer.from(xhtml, "utf8"), compress: true });
  });

  const navXhtml = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE html>
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops" xml:lang="zh-CN">
<head><meta charset="UTF-8"/><title>${escapeXml(title)}</title></head>
<body>
<nav epub:type="toc"><h1>${escapeXml(title)}</h1><ol>${navLinks.join("")}</ol></nav>
</body>
</html>`;
  entries.push({ name: "OEBPS/nav.xhtml", data: Buffer.from(navXhtml, "utf8"), compress: true });

  const opf = `<?xml version="1.0" encoding="UTF-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="bookid">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
    <dc:identifier id="bookid">${bookId}</dc:identifier>
    <dc:title>${escapeXml(title)}</dc:title>
    <dc:language>zh-CN</dc:language>
    <dc:creator>Ocira</dc:creator>
    <meta property="dcterms:modified">${now}</meta>
  </metadata>
  <manifest>${manifestItems.join("\n    ")}</manifest>
  <spine>${spineItems.join("")}</spine>
</package>`;
  entries.push({ name: "OEBPS/content.opf", data: Buffer.from(opf, "utf8"), compress: true });

  return buildOrderedZip(entries);
}

/** Generate plain UTF-8 text from sections or rawContent. */
export function makeTxt(title: string, sections: DocumentSection[], rawContent?: string): Uint8Array {
  if (rawContent?.trim()) return new TextEncoder().encode(rawContent.trim() + "\n");
  const lines: string[] = [title, "=".repeat(Math.min(40, Math.max(8, title.length * 2))), ""];
  for (const section of sections) {
    if (section.heading) lines.push(section.heading, "-".repeat(Math.min(32, Math.max(4, section.heading.length * 2))));
    for (const p of section.paragraphs) lines.push(p, "");
    for (const b of section.bullets ?? []) lines.push(`- ${b}`);
    if (section.bullets?.length) lines.push("");
  }
  return new TextEncoder().encode(lines.join("\n").trim() + "\n");
}
