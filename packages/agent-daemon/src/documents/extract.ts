import { Worker as NodeWorker } from "node:worker_threads";
import { crc32, inflateRawSync } from "node:zlib";
import { SaxesParser, type SaxesTagNS } from "saxes";
import { decodeTextBytes, TextBinaryError, TextEncodingError } from "./text-encoding.js";

export type DocumentFormat = "pdf" | "docx" | "pptx" | "xlsx" | "text";

export const MAX_DOCUMENT_BYTES = 6 * 1024 * 1024;
const MAX_TEXT = 60_000;
const MAX_ENTRIES = 4096;
const MAX_XML_BYTES = 4 * 1024 * 1024;
const MAX_XML_TOTAL = 12 * 1024 * 1024;
const MAX_SLIDES = 200;
const MAX_ROW_COLS = 256;
const PDF_TIMEOUT_MS = 25_000;
const TRUNCATION_NOTE = "\n\n[文档过长，已截断]";

let activePdfParsers = 0;

function readText(bytes: Uint8Array): string {
  return decodeTextBytes(bytes).text;
}

function tidyText(text: string): string {
  return text.replace(/\r\n?/g, "\n").replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "").trim();
}

interface ZipEntry {
  rawPath: string;
  path: string;
  flags: number;
  method: number;
  compressedSize: number;
  crc: number;
  size: number;
  offset: number;
}

function safeUint64(view: DataView, offset: number): number | null {
  if (offset + 8 > view.byteLength) return null;
  const value = view.getBigUint64(offset, true);
  if (value > BigInt(Number.MAX_SAFE_INTEGER)) return null;
  return Number(value);
}

function readZip64Extra(
  bytes: Uint8Array,
  extraStart: number,
  extraLen: number,
  current: { size: number; compressedSize: number; offset: number }
): { size: number; compressedSize: number; offset: number } | null {
  const end = extraStart + extraLen;
  if (end > bytes.byteLength) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let pos = extraStart;
  while (pos + 4 <= end) {
    const headerId = view.getUint16(pos, true);
    const dataLen = view.getUint16(pos + 2, true);
    const dataStart = pos + 4;
    const dataEnd = dataStart + dataLen;
    if (dataEnd > end) return null;
    if (headerId === 0x0001) {
      let cursor = dataStart;
      let { size, compressedSize, offset } = current;
      if (size === 0xffffffff) {
        const next = safeUint64(view, cursor);
        if (next === null || cursor + 8 > dataEnd) return null;
        size = next;
        cursor += 8;
      }
      if (compressedSize === 0xffffffff) {
        const next = safeUint64(view, cursor);
        if (next === null || cursor + 8 > dataEnd) return null;
        compressedSize = next;
        cursor += 8;
      }
      if (offset === 0xffffffff) {
        const next = safeUint64(view, cursor);
        if (next === null || cursor + 8 > dataEnd) return null;
        offset = next;
        cursor += 8;
      }
      return { size, compressedSize, offset };
    }
    pos = dataEnd;
  }
  return null;
}

/** Resolve an OOXML package-internal target relative to `baseDir`, rejecting URLs and root escapes. */
function resolvePackagePath(baseDir: string, target: string): string | null {
  const trimmed = target.trim();
  if (!trimmed || /[\x00-\x1f]/.test(trimmed) || /^[a-z][a-z0-9+.-]*:/i.test(trimmed) || trimmed.startsWith("//")) {
    return null;
  }
  const normalized = trimmed.replaceAll("\\", "/");
  const segments = normalized.startsWith("/")
    ? []
    : baseDir.replaceAll("\\", "/").split("/").filter(Boolean);
  for (const part of normalized.split("/")) {
    if (!part || part === ".") continue;
    if (part === "..") {
      if (segments.length === 0) return null;
      segments.pop();
    } else {
      segments.push(part);
    }
  }
  return segments.length ? segments.join("/") : null;
}

function relsPathFor(partPath: string): string {
  const normalized = partPath.replaceAll("\\", "/").replace(/^\/+/, "");
  const slash = normalized.lastIndexOf("/");
  if (slash < 0) return `_rels/${normalized}.rels`;
  return `${normalized.slice(0, slash)}/_rels/${normalized.slice(slash + 1)}.rels`;
}

function dirOf(partPath: string): string {
  const normalized = partPath.replaceAll("\\", "/").replace(/^\/+/, "");
  const slash = normalized.lastIndexOf("/");
  return slash < 0 ? "" : normalized.slice(0, slash);
}

/** Open only the XML parts we support, directly in memory. Never unpack paths onto disk. */
function openOfficeContainer(bytes: Uint8Array) {
  const size = bytes.byteLength;
  const view = new DataView(bytes.buffer, bytes.byteOffset, size);
  const word = (offset: number) => view.getUint16(offset, true);
  const dword = (offset: number) => view.getUint32(offset, true);
  const invalid = () => new Error("Office 文件损坏或格式不受支持，请重新另存为 DOCX、PPTX 或 XLSX。");
  const tooLarge = () => new Error("Office 文件解压后内容过大，请拆分后重试。");

  if (size < 22 || dword(0) !== 0x04034b50) throw invalid();
  // Respect the EOCD comment size and use only the final, single-disk ZIP directory.
  const minFooter = Math.max(0, size - 22 - 65535);
  let footer = size - 22;
  for (; footer >= minFooter; footer--) {
    if (dword(footer) === 0x06054b50 && footer + 22 + word(footer + 20) === size) break;
  }
  if (footer < minFooter) throw invalid();

  let diskNumber = word(footer + 4);
  let cdDisk = word(footer + 6);
  let diskEntries = word(footer + 8);
  let count = word(footer + 10);
  let directorySize = dword(footer + 12);
  let directoryStart = dword(footer + 16);

  // Support ZIP64 EOCD/Locator records produced by LibreOffice, openpyxl, Pages/Numbers, etc.
  if (footer >= 20 && dword(footer - 20) === 0x07064b50) {
    const zip64Disk = dword(footer - 16);
    const zip64Offset = safeUint64(view, footer - 12);
    const totalDisks = dword(footer - 4);
    if (zip64Disk !== 0 || totalDisks > 1 || zip64Offset === null || zip64Offset + 56 > footer - 20 || dword(zip64Offset) !== 0x06064b50) {
      throw invalid();
    }
    const zDisk = dword(zip64Offset + 16);
    const zCdDisk = dword(zip64Offset + 20);
    const zDiskEntries = safeUint64(view, zip64Offset + 24);
    const zCount = safeUint64(view, zip64Offset + 32);
    const zDirSize = safeUint64(view, zip64Offset + 40);
    const zDirStart = safeUint64(view, zip64Offset + 48);
    if (zDiskEntries === null || zCount === null || zDirSize === null || zDirStart === null) throw invalid();
    if (diskNumber === 0xffff) diskNumber = zDisk;
    if (cdDisk === 0xffff) cdDisk = zCdDisk;
    if (diskEntries === 0xffff) diskEntries = zDiskEntries;
    if (count === 0xffff) count = zCount;
    if (directorySize === 0xffffffff) directorySize = zDirSize;
    if (directoryStart === 0xffffffff) directoryStart = zDirStart;
  }

  const directoryEnd = directoryStart + directorySize;
  // Allow ZIP64 EOCD/locator records or benign padding between central directory and EOCD.
  if (diskNumber || cdDisk || diskEntries !== count ||
      directoryStart < 0 || directorySize <= 0 || directoryEnd > footer || !count || count > MAX_ENTRIES) {
    throw invalid();
  }

  const entries = new Map<string, ZipEntry>();
  const lowerEntries = new Map<string, ZipEntry>();
  let offset = directoryStart;
  for (let index = 0; index < count; index++) {
    if (offset + 46 > directoryEnd || dword(offset) !== 0x02014b50) throw invalid();
    const nameLen = word(offset + 28);
    const extraLen = word(offset + 30);
    const commentLen = word(offset + 32);
    const pathStart = offset + 46;
    const pathEnd = pathStart + nameLen;
    const next = pathEnd + extraLen + commentLen;
    if (next > directoryEnd || !nameLen) throw invalid();
    const rawPath = new TextDecoder().decode(bytes.subarray(pathStart, pathEnd));
    const normalizedPath = rawPath.replaceAll("\\", "/").replace(/^\/+/, "");
    if (entries.has(normalizedPath)) throw invalid();

    let compressedSize = dword(offset + 20);
    let uncompressedSize = dword(offset + 24);
    let localOffset = dword(offset + 42);
    if (compressedSize === 0xffffffff || uncompressedSize === 0xffffffff || localOffset === 0xffffffff) {
      const zip64 = readZip64Extra(bytes, pathEnd, extraLen, {
        size: uncompressedSize,
        compressedSize,
        offset: localOffset
      });
      if (!zip64) throw invalid();
      uncompressedSize = zip64.size;
      compressedSize = zip64.compressedSize;
      localOffset = zip64.offset;
    }

    const entry: ZipEntry = {
      rawPath,
      path: normalizedPath,
      flags: word(offset + 8),
      method: word(offset + 10),
      compressedSize,
      crc: dword(offset + 16),
      size: uncompressedSize,
      offset: localOffset
    };
    entries.set(normalizedPath, entry);
    const lower = normalizedPath.toLowerCase();
    if (!lowerEntries.has(lower)) lowerEntries.set(lower, entry);
    offset = next;
  }
  if (offset !== directoryEnd) throw invalid();

  let totalRead = 0;

  function readXml(partPath: string): string | null {
    const normalized = partPath.replaceAll("\\", "/").replace(/^\/+/, "");
    const entry = entries.get(normalized) ?? lowerEntries.get(normalized.toLowerCase());
    if (!entry) return null;
    if (entry.size > MAX_XML_BYTES || totalRead + entry.size > MAX_XML_TOTAL) throw tooLarge();
    const local = entry.offset;
    if (local + 30 > directoryStart || dword(local) !== 0x04034b50 ||
        (entry.flags & 1) || (word(local + 6) & 1) || word(local + 8) !== entry.method) throw invalid();
    const pathStart = local + 30;
    const pathEnd = pathStart + word(local + 26);
    const dataStart = pathEnd + word(local + 28);
    if (dataStart + entry.compressedSize > directoryStart) throw invalid();
    if (new TextDecoder().decode(bytes.subarray(pathStart, pathEnd)) !== entry.rawPath) throw invalid();
    const data = bytes.subarray(dataStart, dataStart + entry.compressedSize);
    let payload: Uint8Array;
    try {
      if (entry.method === 0) payload = data;
      else if (entry.method === 8) {
        // Check actual output as well as ZIP declarations, including inconsistent size headers.
        payload = inflateRawSync(data, { maxOutputLength: entry.size + 1 });
      } else throw invalid();
      if (payload.byteLength !== entry.size || crc32(payload) !== entry.crc) throw invalid();
    } catch {
      throw invalid();
    }
    totalRead += payload.byteLength;
    try {
      return readText(payload);
    } catch {
      throw invalid();
    }
  }

  return { readXml };
}

const WORD_NS = new Set([
  "http://schemas.openxmlformats.org/wordprocessingml/2006/main",
  "http://purl.oclc.org/ooxml/wordprocessingml/main"
]);
const DRAWING_NS = new Set([
  "http://schemas.openxmlformats.org/drawingml/2006/main",
  "http://purl.oclc.org/ooxml/drawingml/main"
]);
const WORD_AND_DRAWING_NS = new Set([...WORD_NS, ...DRAWING_NS]);
const MC_NS = "http://schemas.openxmlformats.org/markup-compatibility/2006";

function parseOfficeXml(xml: string, onOpen: (tag: SaxesTagNS) => void, onClose?: (tag: SaxesTagNS) => void, onText?: (text: string) => void) {
  const parser = new SaxesParser({ xmlns: true });
  let depth = 0;
  parser.on("doctype", () => { throw new Error("不支持包含外部声明或自定义实体的 Office 文档。"); });
  parser.on("error", () => { throw new Error("Office 文件 XML 无法读取，请重新另存后重试。"); });
  parser.on("opentag", (tag) => {
    if (++depth > 128) throw new Error("Office 文件 XML 嵌套层级过深。");
    onOpen(tag);
  });
  parser.on("closetag", (tag) => { onClose?.(tag); depth--; });
  if (onText) {
    parser.on("text", onText);
    parser.on("cdata", onText);
  }
  parser.write(xml).close();
}

function extractOfficeXml(
  xml: string,
  namespace: ReadonlySet<string>,
  maxText: number,
  options?: { skipNoteSeparators?: boolean }
) {
  const parts: string[] = [];
  let length = 0;
  let inText = 0;
  let fallbackDepth = 0;
  let skippedNoteDepth = 0;
  let truncated = false;
  const push = (value: string) => {
    if (!value || truncated) return;
    const remaining = maxText - length;
    if (value.length > remaining) truncated = true;
    if (remaining > 0) {
      parts.push(value.slice(0, remaining));
      length += Math.min(remaining, value.length);
    }
  };
  parseOfficeXml(xml, (tag) => {
    if (tag.uri === MC_NS && tag.local === "Fallback") {
      fallbackDepth++;
      return;
    }
    if (fallbackDepth > 0) return;
    if (options?.skipNoteSeparators && WORD_NS.has(tag.uri) && (tag.local === "footnote" || tag.local === "endnote")) {
      const noteType = Object.values(tag.attributes).find((attr) => attr.local === "type")?.value?.toLowerCase();
      if (noteType === "separator" || noteType === "continuationseparator" || noteType === "continuationnotice") {
        skippedNoteDepth++;
        return;
      }
    }
    if (skippedNoteDepth > 0) return;
    if (!namespace.has(tag.uri)) return;
    if (tag.local === "t") inText++;
    if (tag.local === "tab") push("\t");
    if (tag.local === "br" || tag.local === "cr") push("\n");
  }, (tag) => {
    if (tag.uri === MC_NS && tag.local === "Fallback") {
      fallbackDepth = Math.max(0, fallbackDepth - 1);
      return;
    }
    if (fallbackDepth > 0) return;
    if (options?.skipNoteSeparators && WORD_NS.has(tag.uri) && (tag.local === "footnote" || tag.local === "endnote")) {
      if (skippedNoteDepth > 0) {
        skippedNoteDepth--;
        return;
      }
    }
    if (skippedNoteDepth > 0) return;
    if (!namespace.has(tag.uri)) return;
    if (tag.local === "t") inText = Math.max(0, inText - 1);
    if (tag.local === "p" || tag.local === "tr") push("\n");
    if (tag.local === "tc") push("\t");
  }, (text) => {
    if (fallbackDepth === 0 && skippedNoteDepth === 0 && inText > 0) push(text);
  });
  return { text: tidyText(parts.join("")), truncated };
}

const REL_NS = new Set([
  "http://schemas.openxmlformats.org/officeDocument/2006/relationships",
  "http://purl.oclc.org/ooxml/officeDocument/relationships"
]);
const PACKAGE_REL_NS = new Set([
  "http://schemas.openxmlformats.org/package/2006/relationships",
  "http://purl.oclc.org/ooxml/package/relationships"
]);
const PRESENTATION_NS = new Set([
  "http://schemas.openxmlformats.org/presentationml/2006/main",
  "http://purl.oclc.org/ooxml/presentationml/main"
]);

function matchesRelType(type: string, suffix: string): boolean {
  return [...REL_NS].some((ns) => type === ns + suffix);
}

interface PackageRelationship {
  id: string;
  type: string;
  target: string;
}

function readRelationships(archive: ReturnType<typeof openOfficeContainer>, relsPath: string, baseDir: string): PackageRelationship[] {
  const xml = archive.readXml(relsPath);
  if (!xml) return [];
  const list: PackageRelationship[] = [];
  parseOfficeXml(xml, (tag) => {
    if (tag.local !== "Relationship" || !PACKAGE_REL_NS.has(tag.uri)) return;
    const { Id, Target, TargetMode, Type } = tag.attributes;
    if (!Id?.value || !Target?.value || !Type?.value || TargetMode?.value?.toLowerCase() === "external") return;
    const resolved = resolvePackagePath(baseDir, Target.value);
    if (resolved) list.push({ id: Id.value, type: Type.value, target: resolved });
  });
  return list;
}

function resolveOfficeDocumentPath(
  archive: ReturnType<typeof openOfficeContainer>,
  fallback: string,
  allowedPattern: RegExp
): string {
  const rootRels = readRelationships(archive, "_rels/.rels", "");
  const main = rootRels.find((rel) => matchesRelType(rel.type, "/officeDocument") && allowedPattern.test(rel.target));
  return main?.target ?? fallback;
}

const SLIDE_PATH = /^ppt\/slides\/[^/]+\.xml$/i;

function presentationSlidePaths(archive: ReturnType<typeof openOfficeContainer>): string[] {
  const presentationPath = resolveOfficeDocumentPath(archive, "ppt/presentation.xml", /^ppt\/[^/]+\.xml$/i);
  const content = archive.readXml(presentationPath);
  if (content === null) throw new Error("不是受支持的 PPTX 文件：未找到演示文稿。");
  const relsPath = relsPathFor(presentationPath);
  const relationshipXml = archive.readXml(relsPath);
  if (relationshipXml === null) throw new Error("PPTX 文件缺少幻灯片索引，请重新另存后重试。");
  const presDir = dirOf(presentationPath);
  const targets = new Map<string, string>();
  parseOfficeXml(relationshipXml, (tag) => {
    if (tag.local !== "Relationship" || !PACKAGE_REL_NS.has(tag.uri)) return;
    const { Id, Target, TargetMode, Type } = tag.attributes;
    if (!Id?.value || !Target?.value || TargetMode?.value?.toLowerCase() === "external" ||
        !Type?.value || !matchesRelType(Type.value, "/slide")) return;
    const resolved = resolvePackagePath(presDir, Target.value);
    // Accept only slide parts in this package; no traversal, remote paths or embedded content.
    if (resolved && SLIDE_PATH.test(resolved)) targets.set(Id.value, resolved);
  });
  const slides: string[] = [];
  let inSlideList = false;
  parseOfficeXml(content, (tag) => {
    if (!PRESENTATION_NS.has(tag.uri)) return;
    if (tag.local === "sldIdLst") inSlideList = true;
    if (inSlideList && tag.local === "sldId") {
      const id = Object.values(tag.attributes).find((attr) => attr.local === "id" && REL_NS.has(attr.uri))?.value;
      const slidePath = id && targets.get(id);
      if (!slidePath) throw new Error("PPTX 幻灯片索引无效或指向外部资源。");
      slides.push(slidePath);
      if (slides.length > MAX_SLIDES) throw new Error("PPTX 超过 200 页，请拆分后重试。");
    }
  }, (tag) => { if (tag.local === "sldIdLst" && PRESENTATION_NS.has(tag.uri)) inSlideList = false; });
  return slides;
}

const SPREADSHEET_NS = new Set([
  "http://schemas.openxmlformats.org/spreadsheetml/2006/main",
  "http://purl.oclc.org/ooxml/spreadsheetml/main"
]);
const WORKSHEET_PATH = /^xl\/worksheets\/[^/]+\.xml$/i;

function cellColumnIndex(cellRef: string): number {
  const letters = /^([A-Za-z]+)\d+$/.exec(cellRef.trim())?.[1]?.toUpperCase();
  if (!letters) return -1;
  let index = 0;
  for (let i = 0; i < letters.length; i++) {
    index = index * 26 + (letters.charCodeAt(i) - 64);
  }
  return index - 1;
}

function extractExcel(archive: ReturnType<typeof openOfficeContainer>): string {
  const workbookPath = resolveOfficeDocumentPath(archive, "xl/workbook.xml", /^xl\/[^/]+\.xml$/i);
  const workbookXml = archive.readXml(workbookPath);
  if (workbookXml === null) throw new Error("不是受支持的 XLSX 文件：未找到工作簿。");
  const relsPath = relsPathFor(workbookPath);
  const relsXml = archive.readXml(relsPath);
  if (relsXml === null) throw new Error("XLSX 文件缺少工作表索引，请重新另存后重试。");

  const wbDir = dirOf(workbookPath);
  const targets = new Map<string, string>();
  let sharedStringsPath = "xl/sharedStrings.xml";
  parseOfficeXml(relsXml, (tag) => {
    if (tag.local !== "Relationship" || !PACKAGE_REL_NS.has(tag.uri)) return;
    const { Id, Target, TargetMode, Type } = tag.attributes;
    if (!Id?.value || !Target?.value || TargetMode?.value?.toLowerCase() === "external" || !Type?.value) return;
    const resolved = resolvePackagePath(wbDir, Target.value);
    if (!resolved) return;
    if (matchesRelType(Type.value, "/worksheet") && WORKSHEET_PATH.test(resolved)) {
      targets.set(Id.value, resolved);
    } else if (matchesRelType(Type.value, "/sharedStrings") && /^xl\/[^/]+\.xml$/i.test(resolved)) {
      sharedStringsPath = resolved;
    }
  });

  const sheets: Array<{ name: string; path: string }> = [];
  parseOfficeXml(workbookXml, (tag) => {
    if (!SPREADSHEET_NS.has(tag.uri) || tag.local !== "sheet") return;
    const name = tag.attributes.name?.value || `Sheet${sheets.length + 1}`;
    const relId = Object.values(tag.attributes).find((a) => a.local === "id" && REL_NS.has(a.uri))?.value;
    const p = relId && targets.get(relId);
    if (p && sheets.length < 50) sheets.push({ name, path: p });
  });

  const sharedStrings: string[] = [];
  const sharedXml = archive.readXml(sharedStringsPath) ?? archive.readXml("xl/sharedStrings.xml");
  if (sharedXml) {
    let inSi = false;
    let inT = false;
    let phoneticDepth = 0;
    let buf = "";
    parseOfficeXml(sharedXml, (tag) => {
      if (!SPREADSHEET_NS.has(tag.uri)) return;
      if (tag.local === "si") { inSi = true; buf = ""; }
      else if (inSi && tag.local === "rPh") phoneticDepth++;
      else if (inSi && phoneticDepth === 0 && tag.local === "t") inT = true;
    }, (tag) => {
      if (!SPREADSHEET_NS.has(tag.uri)) return;
      if (tag.local === "rPh" && phoneticDepth > 0) phoneticDepth--;
      else if (tag.local === "t") inT = false;
      else if (tag.local === "si") { inSi = false; phoneticDepth = 0; sharedStrings.push(buf); }
    }, (text) => { if (inT && phoneticDepth === 0) buf += text; });
  }

  const output: string[] = [];
  let totalLen = 0;
  let truncated = false;
  for (const sheet of sheets) {
    const xml = archive.readXml(sheet.path);
    if (!xml) continue;
    const rows: string[] = [];
    let currentRow: string[] = [];
    let cellType = "";
    let cellRef = "";
    let cellVal = "";
    let inVal = false;
    let inInline = false;
    let inInlineT = false;
    let phoneticDepth = 0;
    parseOfficeXml(xml, (tag) => {
      if (!SPREADSHEET_NS.has(tag.uri)) return;
      if (tag.local === "row") currentRow = [];
      else if (tag.local === "c") {
        cellType = tag.attributes.t?.value ?? "";
        cellRef = tag.attributes.r?.value ?? "";
        cellVal = "";
      } else if (tag.local === "v") inVal = true;
      else if (tag.local === "is") inInline = true;
      else if (inInline && tag.local === "rPh") phoneticDepth++;
      else if (inInline && phoneticDepth === 0 && tag.local === "t") inInlineT = true;
    }, (tag) => {
      if (!SPREADSHEET_NS.has(tag.uri)) return;
      if (tag.local === "v") inVal = false;
      else if (tag.local === "rPh" && phoneticDepth > 0) phoneticDepth--;
      else if (tag.local === "t") inInlineT = false;
      else if (tag.local === "is") { inInline = false; phoneticDepth = 0; }
      else if (tag.local === "c") {
        let resolved: string;
        if (cellType === "s") {
          resolved = sharedStrings[Number(cellVal)] ?? "";
        } else if (cellType === "b") {
          const normalized = cellVal.trim().toLowerCase();
          resolved = normalized === "1" || normalized === "true" ? "TRUE" : normalized === "0" || normalized === "false" ? "FALSE" : cellVal;
        } else {
          resolved = cellVal;
        }
        const cleaned = tidyText(resolved);
        const colIdx = cellColumnIndex(cellRef);
        if (colIdx >= 0 && colIdx < MAX_ROW_COLS) {
          while (currentRow.length < colIdx) currentRow.push("");
          if (colIdx === currentRow.length) currentRow.push(cleaned);
          else currentRow[colIdx] = cleaned;
        } else if (currentRow.length < MAX_ROW_COLS) {
          currentRow.push(cleaned);
        }
      } else if (tag.local === "row") {
        while (currentRow.length > 0 && !currentRow[currentRow.length - 1]) currentRow.pop();
        if (currentRow.some(Boolean)) rows.push(currentRow.join("\t"));
      }
    }, (text) => { if (inVal || (inInlineT && phoneticDepth === 0)) cellVal += text; });

    if (rows.length) {
      const block = `[工作表: ${sheet.name}]\n` + rows.join("\n");
      const remaining = MAX_TEXT - totalLen;
      if (block.length > remaining) {
        if (remaining > 0) output.push(block.slice(0, remaining));
        truncated = true;
        break;
      }
      output.push(block);
      totalLen += block.length + 2;
    }
  }
  if (!output.length) throw new Error("XLSX 工作簿中没有可读取的单元格文本。");
  return output.join("\n\n") + (truncated ? TRUNCATION_NOTE : "");
}

function extractDocx(archive: ReturnType<typeof openOfficeContainer>): string {
  const docPath = resolveOfficeDocumentPath(archive, "word/document.xml", /^word\/[^/]+\.xml$/i);
  const xml = archive.readXml(docPath);
  if (xml === null) throw new Error("不是受支持的 DOCX 文件：未找到正文。");
  const main = extractOfficeXml(xml, WORD_AND_DRAWING_NS, MAX_TEXT);
  const blocks: string[] = [];
  let length = 0;
  let truncated = main.truncated;
  if (main.text) {
    blocks.push(main.text);
    length += main.text.length;
  }

  const docRels = readRelationships(archive, relsPathFor(docPath), dirOf(docPath));
  const appendPart = (partPath: string, label: string, skipNoteSeparators = false) => {
    if (truncated || length >= MAX_TEXT) return;
    const partXml = archive.readXml(partPath);
    if (!partXml) return;
    const prefix = label ? `${label}\n` : "";
    const remaining = MAX_TEXT - length - prefix.length - 2;
    if (remaining <= 0) { truncated = true; return; }
    const part = extractOfficeXml(partXml, WORD_AND_DRAWING_NS, remaining, { skipNoteSeparators });
    if (part.text) {
      blocks.push(prefix + part.text);
      length += prefix.length + part.text.length + 2;
    }
    if (part.truncated) truncated = true;
  };

  const footnoteRel = docRels.find((rel) => matchesRelType(rel.type, "/footnotes") && /^word\/[^/]+\.xml$/i.test(rel.target));
  if (footnoteRel) appendPart(footnoteRel.target, "[脚注]", true);
  const endnoteRel = docRels.find((rel) => matchesRelType(rel.type, "/endnotes") && /^word\/[^/]+\.xml$/i.test(rel.target));
  if (endnoteRel) appendPart(endnoteRel.target, "[尾注]", true);

  if (!blocks.length) {
    // Fallback to headers/footers if the document body is empty (e.g., letterhead-only forms).
    for (const rel of docRels) {
      if ((matchesRelType(rel.type, "/header") || matchesRelType(rel.type, "/footer")) && /^word\/[^/]+\.xml$/i.test(rel.target)) {
        appendPart(rel.target, "");
      }
    }
  }

  if (!blocks.length) throw new Error("DOCX 文档没有可读取的正文；图片内的文字需要先做 OCR。");
  return blocks.join("\n\n") + (truncated ? TRUNCATION_NOTE : "");
}

function extractOffice(bytes: Uint8Array, format: "docx" | "pptx" | "xlsx"): string {
  const archive = openOfficeContainer(bytes);
  if (format === "xlsx") return extractExcel(archive);
  if (format === "docx") return extractDocx(archive);

  const slides = presentationSlidePaths(archive);
  const texts: string[] = [];
  let length = 0;
  let truncated = false;
  for (const [index, slidePath] of slides.entries()) {
    const xml = archive.readXml(slidePath);
    if (xml === null) throw new Error("PPTX 文件缺少幻灯片内容，请重新另存后重试。");
    const header = "[第 " + (index + 1) + " 张幻灯片]\n";
    const maxText = MAX_TEXT - length - header.length - 2;
    if (maxText <= 0) { truncated = true; break; }
    const result = extractOfficeXml(xml, DRAWING_NS, maxText);
    if (result.text) {
      texts.push(header + result.text);
      length += header.length + result.text.length + 2;
    }
    if (result.truncated) { truncated = true; break; }
  }
  if (!texts.length) throw new Error("PPTX 中没有可读取的幻灯片文字；图片内的文字需要先做 OCR。");
  return texts.join("\n\n") + (truncated ? TRUNCATION_NOTE : "");
}

interface PdfWorkerReply { text?: string; error?: string }
interface BunPdfWorker {
  postMessage(data: unknown, transfer: ArrayBuffer[]): void;
  terminate(): void;
  addEventListener(name: "message", handle: (event: { data: PdfWorkerReply }) => void, options: { once: boolean }): void;
  addEventListener(name: "error", handle: () => void, options: { once: boolean }): void;
}
// Keep the Bun constructor statically visible to the standalone compiler without importing Web APIs into daemon types.
declare const Worker: new (path: URL) => BunPdfWorker;

async function extractPdf(bytes: Uint8Array): Promise<string> {
  if (!new TextDecoder().decode(bytes.subarray(0, 1024)).includes("%PDF-")) {
    throw new Error("不是受支持的 PDF 文件。");
  }
  if (activePdfParsers >= 2) throw new Error("文档解析繁忙，请稍后重试。");
  const payload = Uint8Array.from(bytes);
  activePdfParsers++;
  try {
    return await new Promise<string>((resolve, reject) => {
      const useBun = Boolean(process.versions.bun);
      const bundledBun = useBun && import.meta.url.includes("/$bunfs/");
      const fromSource = import.meta.url.endsWith(".ts");
      // The sidecar compiles this worker as a separate embedded entry under /$bunfs/root/documents/.
      const workerUrl = new URL(
        bundledBun ? "./documents/extract-pdf-worker.js"
          : fromSource ? "./extract-pdf-worker.ts"
          : "./extract-pdf-worker.js",
        import.meta.url
      );
      const worker = useBun
        ? new Worker(workerUrl)
        : new NodeWorker(workerUrl, { resourceLimits: { maxOldGenerationSizeMb: 128 } });
      let finished = false;
      const timer = setTimeout(() => finish(new Error("PDF 解析超时，请拆分文档或转换为纯文本后重试。")), PDF_TIMEOUT_MS);
      function finish(error: Error | null, text?: string) {
        if (finished) return;
        finished = true;
        clearTimeout(timer);
        void worker.terminate();
        if (error) reject(error);
        else resolve(text ?? "");
      }
      const onResult = (result: PdfWorkerReply) => {
        if (typeof result?.text === "string") finish(null, result.text);
        else finish(new Error(result?.error ?? "无法解析 PDF，请尝试重新导出文件。"));
      };
      const onError = () => finish(new Error("无法解析 PDF，请尝试重新导出或拆分文件。"));
      if (worker instanceof NodeWorker) {
        worker.once("message", onResult);
        worker.once("error", onError);
        worker.once("exit", onError);
      } else {
        worker.addEventListener("message", (event) => onResult(event.data), { once: true });
        worker.addEventListener("error", onError, { once: true });
      }
      try {
        worker.postMessage({ bytes: payload, maxText: MAX_TEXT, truncationNote: TRUNCATION_NOTE }, [payload.buffer]);
      } catch {
        onError();
      }
    });
  } finally {
    activePdfParsers--;
  }
}

/** Parse uploaded data only. No file paths, network URLs, native binaries, or document scripts. */
export async function extractDocument(bytes: Uint8Array, format: DocumentFormat): Promise<string> {
  if (!bytes.byteLength) throw new Error("文件为空。");
  if (bytes.byteLength > MAX_DOCUMENT_BYTES) throw new Error("附件超过 6 MiB，请拆分或压缩后重试。");
  switch (format) {
    case "pdf": return extractPdf(bytes);
    case "docx":
    case "pptx":
    case "xlsx": return extractOffice(bytes, format);
    case "text": {
      let text: string;
      try {
        text = readText(bytes);
      } catch (error) {
        if (error instanceof TextBinaryError || error instanceof TextEncodingError) throw error;
        throw new TextEncodingError();
      }
      if (text.includes("\0")) throw new TextBinaryError();
      text = tidyText(text);
      if (!text) throw new Error("文本没有可读取的内容。");
      return text.length > MAX_TEXT ? text.slice(0, MAX_TEXT) + TRUNCATION_NOTE : text;
    }
    default: throw new Error("不支持该文档格式。");
  }
}
