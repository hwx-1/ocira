import { Worker as NodeWorker } from "node:worker_threads";
import { crc32, inflateRawSync } from "node:zlib";
import { SaxesParser, type SaxesTagNS } from "saxes";

export type DocumentFormat = "pdf" | "docx" | "pptx" | "xlsx" | "text";

export const MAX_DOCUMENT_BYTES = 6 * 1024 * 1024;
const MAX_TEXT = 60_000;
const MAX_ENTRIES = 4096;
const MAX_XML_BYTES = 4 * 1024 * 1024;
const MAX_XML_TOTAL = 12 * 1024 * 1024;
const MAX_SLIDES = 200;
const PDF_TIMEOUT_MS = 15_000;
const TRUNCATION_NOTE = "\n\n[文档过长，已截断]";

let activePdfParsers = 0;

function readText(bytes: Uint8Array): string {
  const encoding = bytes[0] === 0xff && bytes[1] === 0xfe ? "utf-16le"
    : bytes[0] === 0xfe && bytes[1] === 0xff ? "utf-16be"
    : "utf-8";
  return new TextDecoder(encoding, { fatal: true }).decode(bytes);
}

function tidyText(text: string): string {
  return text.replace(/\r\n?/g, "\n").replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "").trim();
}

interface ZipEntry {
  path: string;
  flags: number;
  method: number;
  compressedSize: number;
  crc: number;
  size: number;
  offset: number;
}

/** Open only the XML parts we support, directly in memory. Never unpack paths onto disk. */
function openOfficeContainer(bytes: Uint8Array) {
  const size = bytes.byteLength;
  const view = new DataView(bytes.buffer, bytes.byteOffset, size);
  const word = (offset: number) => view.getUint16(offset, true);
  const dword = (offset: number) => view.getUint32(offset, true);
  const invalid = () => new Error("Office 文件损坏或格式不受支持，请重新另存为 DOCX 或 PPTX。");
  const tooLarge = () => new Error("Office 文件解压后内容过大，请拆分后重试。");

  if (size < 22 || dword(0) !== 0x04034b50) throw invalid();
  // Respect the EOCD comment size and use only the final, single-disk ZIP directory.
  let footer = size - 22;
  for (; footer >= Math.max(0, size - 22 - 65535); footer--) {
    if (dword(footer) === 0x06054b50 && footer + 22 + word(footer + 20) === size) break;
  }
  if (footer < Math.max(0, size - 22 - 65535)) throw invalid();
  const count = word(footer + 10);
  const directorySize = dword(footer + 12);
  const directoryStart = dword(footer + 16);
  const directoryEnd = directoryStart + directorySize;
  if (word(footer + 4) || word(footer + 6) || word(footer + 8) !== count ||
      directoryEnd !== footer || !count || count > MAX_ENTRIES) throw invalid();

  const entries = new Map<string, ZipEntry>();
  let offset = directoryStart;
  for (let index = 0; index < count; index++) {
    if (offset + 46 > directoryEnd || dword(offset) !== 0x02014b50) throw invalid();
    const pathStart = offset + 46;
    const pathEnd = pathStart + word(offset + 28);
    const next = pathEnd + word(offset + 30) + word(offset + 32);
    if (next > directoryEnd || !word(offset + 28)) throw invalid();
    // Part names used for extraction are ASCII; skip unknown binary/media entry names.
    const path = new TextDecoder().decode(bytes.subarray(pathStart, pathEnd));
    if (entries.has(path)) throw invalid();
    entries.set(path, {
      path,
      flags: word(offset + 8),
      method: word(offset + 10),
      compressedSize: dword(offset + 20),
      crc: dword(offset + 16),
      size: dword(offset + 24),
      offset: dword(offset + 42)
    });
    offset = next;
  }
  if (offset !== directoryEnd) throw invalid();

  let totalRead = 0;

  function readXml(path: string): string | null {
    const entry = entries.get(path);
    if (!entry) return null;
    if (entry.size > MAX_XML_BYTES || totalRead + entry.size > MAX_XML_TOTAL) throw tooLarge();
    const local = entry.offset;
    if (local + 30 > directoryStart || dword(local) !== 0x04034b50 ||
        (entry.flags & 1) || (word(local + 6) & 1) || word(local + 8) !== entry.method) throw invalid();
    const pathStart = local + 30;
    const pathEnd = pathStart + word(local + 26);
    const dataStart = pathEnd + word(local + 28);
    if (dataStart + entry.compressedSize > directoryStart) throw invalid();
    if (new TextDecoder().decode(bytes.subarray(pathStart, pathEnd)) !== entry.path) throw invalid();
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

function extractOfficeXml(xml: string, namespace: ReadonlySet<string>, maxText: number) {
  const parts: string[] = [];
  let length = 0;
  let inText = 0;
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
    if (!namespace.has(tag.uri)) return;
    if (tag.local === "t") inText++;
    if (tag.local === "tab") push("\t");
    if (tag.local === "br" || tag.local === "cr") push("\n");
  }, (tag) => {
    if (!namespace.has(tag.uri)) return;
    if (tag.local === "t") inText--;
    if (tag.local === "p" || tag.local === "tr") push("\n");
    if (tag.local === "tc") push("\t");
  }, (text) => { if (inText) push(text); });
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
const SLIDE_PATH = /^ppt\/slides\/slide[1-9]\d{0,6}\.xml$/;

function presentationSlidePaths(archive: ReturnType<typeof openOfficeContainer>): string[] {
  const content = archive.readXml("ppt/presentation.xml");
  if (content === null) throw new Error("不是受支持的 PPTX 文件：未找到演示文稿。");
  const relationshipXml = archive.readXml("ppt/_rels/presentation.xml.rels");
  if (relationshipXml === null) throw new Error("PPTX 文件缺少幻灯片索引，请重新另存后重试。");
  const targets = new Map<string, string>();
  parseOfficeXml(relationshipXml, (tag) => {
    if (tag.local !== "Relationship" || !PACKAGE_REL_NS.has(tag.uri)) return;
    const { Id, Target, TargetMode, Type } = tag.attributes;
    if (!Id?.value || !Target?.value || TargetMode?.value?.toLowerCase() === "external" ||
        !Type?.value || ![...REL_NS].some((ns) => Type.value === ns + "/slide")) return;
    const path = Target.value.startsWith("/") ? Target.value.slice(1) : "ppt/" + Target.value;
    // Accept only slide parts in this package; no traversal, remote paths or embedded content.
    if (SLIDE_PATH.test(path)) targets.set(Id.value, path);
  });
  const slides: string[] = [];
  let inSlideList = false;
  parseOfficeXml(content, (tag) => {
    if (!PRESENTATION_NS.has(tag.uri)) return;
    if (tag.local === "sldIdLst") inSlideList = true;
    if (inSlideList && tag.local === "sldId") {
      const id = Object.values(tag.attributes).find((attr) => attr.local === "id" && REL_NS.has(attr.uri))?.value;
      const path = id && targets.get(id);
      if (!path) throw new Error("PPTX 幻灯片索引无效或指向外部资源。");
      slides.push(path);
      if (slides.length > MAX_SLIDES) throw new Error("PPTX 超过 200 页，请拆分后重试。");
    }
  }, (tag) => { if (tag.local === "sldIdLst" && PRESENTATION_NS.has(tag.uri)) inSlideList = false; });
  return slides;
}

const SPREADSHEET_NS = new Set([
  "http://schemas.openxmlformats.org/spreadsheetml/2006/main",
  "http://purl.oclc.org/ooxml/spreadsheetml/main"
]);
const WORKSHEET_PATH = /^xl\/worksheets\/sheet[1-9]\d{0,6}\.xml$/;

function extractExcel(archive: ReturnType<typeof openOfficeContainer>): string {
  const workbookXml = archive.readXml("xl/workbook.xml");
  if (workbookXml === null) throw new Error("不是受支持的 XLSX 文件：未找到工作簿。");
  const relsXml = archive.readXml("xl/_rels/workbook.xml.rels");
  if (relsXml === null) throw new Error("XLSX 文件缺少工作表索引，请重新另存后重试。");

  const targets = new Map<string, string>();
  parseOfficeXml(relsXml, (tag) => {
    if (tag.local !== "Relationship" || !PACKAGE_REL_NS.has(tag.uri)) return;
    const { Id, Target, TargetMode, Type } = tag.attributes;
    if (!Id?.value || !Target?.value || TargetMode?.value?.toLowerCase() === "external" ||
        !Type?.value || ![...REL_NS].some((ns) => Type.value === ns + "/worksheet")) return;
    const p = Target.value.startsWith("/") ? Target.value.slice(1) : "xl/" + Target.value;
    if (WORKSHEET_PATH.test(p)) targets.set(Id.value, p);
  });

  const sheets: Array<{ name: string; path: string }> = [];
  parseOfficeXml(workbookXml, (tag) => {
    if (!SPREADSHEET_NS.has(tag.uri) || tag.local !== "sheet") return;
    const name = tag.attributes.name?.value || `Sheet${sheets.length + 1}`;
    const relId = Object.values(tag.attributes).find(a => a.local === "id" && REL_NS.has(a.uri))?.value;
    const p = relId && targets.get(relId);
    if (p && sheets.length < 50) sheets.push({ name, path: p });
  });

  const sharedStrings: string[] = [];
  const sharedXml = archive.readXml("xl/sharedStrings.xml");
  if (sharedXml) {
    let inSi = false;
    let inT = false;
    let buf = "";
    parseOfficeXml(sharedXml, (tag) => {
      if (!SPREADSHEET_NS.has(tag.uri)) return;
      if (tag.local === "si") { inSi = true; buf = ""; }
      if (inSi && tag.local === "t") inT = true;
    }, (tag) => {
      if (!SPREADSHEET_NS.has(tag.uri)) return;
      if (tag.local === "t") inT = false;
      if (tag.local === "si") { inSi = false; sharedStrings.push(buf); }
    }, (text) => { if (inT) buf += text; });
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
    let cellVal = "";
    let inVal = false;
    let inInlineT = false;
    parseOfficeXml(xml, (tag) => {
      if (!SPREADSHEET_NS.has(tag.uri)) return;
      if (tag.local === "row") currentRow = [];
      if (tag.local === "c") { cellType = tag.attributes.t?.value ?? ""; cellVal = ""; }
      if (tag.local === "v") inVal = true;
      if (tag.local === "t") inInlineT = true;
    }, (tag) => {
      if (!SPREADSHEET_NS.has(tag.uri)) return;
      if (tag.local === "v") inVal = false;
      if (tag.local === "t") inInlineT = false;
      if (tag.local === "c") {
        const resolved = cellType === "s" ? (sharedStrings[Number(cellVal)] ?? "") : cellVal;
        currentRow.push(tidyText(resolved));
      }
      if (tag.local === "row" && currentRow.some(Boolean)) rows.push(currentRow.join("\t"));
    }, (text) => { if (inVal || inInlineT) cellVal += text; });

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

function extractOffice(bytes: Uint8Array, format: "docx" | "pptx" | "xlsx"): string {
  const archive = openOfficeContainer(bytes);
  if (format === "xlsx") return extractExcel(archive);
  if (format === "docx") {
    const xml = archive.readXml("word/document.xml");
    if (xml === null) throw new Error("不是受支持的 DOCX 文件：未找到正文。");
    const result = extractOfficeXml(xml, WORD_NS, MAX_TEXT);
    if (!result.text) throw new Error("DOCX 文档没有可读取的正文；图片内的文字需要先做 OCR。");
    return result.text + (result.truncated ? TRUNCATION_NOTE : "");
  }

  const slides = presentationSlidePaths(archive);
  const texts: string[] = [];
  let length = 0;
  let truncated = false;
  for (const [index, path] of slides.entries()) {
    const xml = archive.readXml(path);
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
      const fromSource = import.meta.url.endsWith(".ts");
      // The sidecar compiles this worker as a separate embedded entry under documents/.
      const worker = useBun
        ? new Worker(new URL(fromSource ? "./extract-pdf-worker.ts" : "./documents/extract-pdf-worker.js", import.meta.url))
        : new NodeWorker(new URL(fromSource ? "./extract-pdf-worker.ts" : "./extract-pdf-worker.js", import.meta.url),
          { resourceLimits: { maxOldGenerationSizeMb: 128 } });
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
      try { text = readText(bytes); } catch { throw new Error("文本编码不受支持，请另存为 UTF-8 后重试。"); }
      if (text.includes("\0")) throw new Error("文件包含二进制内容，请上传纯文本。");
      text = tidyText(text);
      if (!text) throw new Error("文本没有可读取的内容。");
      return text.length > MAX_TEXT ? text.slice(0, MAX_TEXT) + TRUNCATION_NOTE : text;
    }
    default: throw new Error("不支持该文档格式。");
  }
}
