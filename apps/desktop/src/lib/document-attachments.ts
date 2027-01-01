import { MAX_TASK_ATTACHMENTS, type AttachmentInfo } from "@myagent/protocol-sdk";

export const MAX_COMPOSER_ATTACHMENTS = MAX_TASK_ATTACHMENTS;
export const MAX_DOCUMENT_BYTES = 6 * 1024 * 1024;
export const MAX_IMAGE_BYTES = 8 * 1024 * 1024;

const IMAGE_TYPES = new Set(["image/png", "image/jpeg", "image/webp", "image/gif"]);
const DOCUMENT_TYPES: Record<string, string> = {
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  pdf: "application/pdf",
  txt: "text/plain",
  md: "text/markdown",
  markdown: "text/markdown",
  csv: "text/csv",
  tsv: "text/tab-separated-values",
  json: "application/json",
  yaml: "application/yaml",
  yml: "application/yaml",
  xml: "application/xml",
  log: "text/plain",
  bib: "application/x-bibtex",
  tex: "application/x-tex",
  sql: "application/sql",
  toml: "application/toml",
  ini: "text/plain",
  srt: "application/x-subrip",
  vtt: "text/vtt",
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
};
export const COMPOSER_ATTACHMENT_ACCEPT = [...IMAGE_TYPES, ...Object.keys(DOCUMENT_TYPES).map((ext) => `.${ext}`)].join(",");
export const COMPOSER_ATTACHMENT_LABEL = "添加附件";
export const COMPOSER_ATTACHMENT_HINT = "添加图片、Word、PDF、PPT、Excel 或文本/数据文件（也可粘贴或拖入）";

export type AttachmentDisplay = Pick<AttachmentInfo, "id" | "name"> & Partial<Omit<AttachmentInfo, "id" | "name">> & {
  kind?: "image" | "document" | "artifact";
};

export type ComposerAttachment = AttachmentDisplay & { dataURL?: string };

type InputFile = Pick<File, "name" | "size" | "type">;
export function inputAttachmentMime(file: InputFile): string {
  if (IMAGE_TYPES.has(file.type)) return file.type;
  const extension = /\.([a-z0-9]+)$/i.exec(file.name)?.[1]?.toLowerCase() ?? "";
  return Object.hasOwn(DOCUMENT_TYPES, extension) ? DOCUMENT_TYPES[extension] : "";
}

export function validateComposerFile(file: InputFile): string {
  const mimeType = inputAttachmentMime(file);
  if (!mimeType) {
    if (/\.(doc|ppt|xls)$/i.test(file.name)) throw new Error(`「${file.name}」是旧版 Office 文件，请另存为 .docx、.pptx 或 .xlsx 后上传。`);
    throw new Error(`「${file.name}」格式不支持，可上传图片、DOCX、PDF、PPTX、XLSX、TXT、Markdown、CSV、TSV、JSON、YAML、XML、LOG、BIB、TEX、SQL、TOML、INI、SRT 或 VTT。`);
  }
  if (!file.size) throw new Error(`「${file.name}」是空文件。`);
  const image = IMAGE_TYPES.has(mimeType);
  if (file.size > (image ? MAX_IMAGE_BYTES : MAX_DOCUMENT_BYTES)) {
    throw new Error(`「${file.name}」超过 ${image ? 8 : 6} MiB。`);
  }
  return mimeType;
}

export function isImageAttachment(file: Pick<ComposerAttachment, "kind" | "name" | "mimeType" | "dataURL">): boolean {
  return file.kind === "image" || (file.kind !== "document" && file.kind !== "artifact"
    && (Boolean(file.mimeType?.startsWith("image/")) || Boolean(file.dataURL?.startsWith("data:image/"))));
}

export type ArtifactDisplayCategory =
  | "document"
  | "presentation"
  | "spreadsheet"
  | "data"
  | "design"
  | "diagram"
  | "model3d"
  | "cad"
  | "schedule"
  | "archive"
  | "other";

export type ArtifactPreviewMode = "markdown" | "html" | "svg-image" | "mermaid" | "table" | "code" | "none";

export function attachmentFormat(file: Pick<AttachmentDisplay, "name" | "mimeType">): string {
  const lower = file.name.trim().toLowerCase();
  if (lower.endsWith(".tokens.json")) return "TOKENS";
  const ext = /\.([a-z0-9]{1,12})$/i.exec(lower)?.[1]?.toUpperCase();
  if (ext) return ext;
  const mime = file.mimeType ?? "";
  if (mime === "application/pdf") return "PDF";
  if (mime.includes("wordprocessingml")) return "DOCX";
  if (mime.includes("presentationml")) return "PPTX";
  if (mime.includes("spreadsheetml")) return "XLSX";
  if (mime === "image/svg+xml") return "SVG";
  if (mime === "model/gltf-binary") return "GLB";
  if (mime === "model/gltf+json") return "GLTF";
  if (mime === "model/stl") return "STL";
  if (mime === "model/obj") return "OBJ";
  if (mime === "image/vnd.dxf") return "DXF";
  if (mime === "application/epub+zip") return "EPUB";
  if (mime === "application/zip") return "ZIP";
  return "文件";
}

const FORMAT_CATEGORIES: Record<string, ArtifactDisplayCategory> = {
  PDF: "document", DOCX: "document", MD: "document", MARKDOWN: "document", MDX: "document", RTF: "document", EPUB: "document", TXT: "document", LOG: "document", BIB: "document", TEX: "document",
  PPTX: "presentation",
  XLSX: "spreadsheet", CSV: "spreadsheet", TSV: "spreadsheet",
  JSON: "data", YAML: "data", YML: "data", XML: "data", TOML: "data", INI: "data", SQL: "data", HTML: "data", HTM: "data",
  SVG: "design", TOKENS: "design",
  DRAWIO: "diagram", EXCALIDRAW: "diagram", MMD: "diagram", MERMAID: "diagram", PUML: "diagram", DOT: "diagram", MM: "diagram", XMIND: "diagram",
  GLB: "model3d", GLTF: "model3d", OBJ: "model3d", STL: "model3d", SCAD: "model3d",
  DXF: "cad",
  ICS: "schedule", VCF: "schedule", SRT: "schedule", VTT: "schedule",
  ZIP: "archive"
};

const CODE_PREVIEW_FORMATS = new Set([
  "TOKENS", "JSON", "YAML", "YML", "XML", "TOML", "INI", "SQL",
  "TXT", "LOG", "BIB", "TEX", "PUML", "DOT", "SCAD", "ICS", "VCF", "SRT", "VTT"
]);

export function artifactCategory(file: Pick<AttachmentDisplay, "name" | "mimeType">): ArtifactDisplayCategory {
  return FORMAT_CATEGORIES[attachmentFormat(file)] ?? "other";
}

export function artifactPreviewMode(file: Pick<AttachmentDisplay, "kind" | "name" | "mimeType">): ArtifactPreviewMode {
  if (file.kind === "image") return "none";
  const fmt = attachmentFormat(file);
  if (fmt === "MD" || fmt === "MARKDOWN" || fmt === "MDX") return "markdown";
  if (fmt === "HTML" || fmt === "HTM") return "html";
  if (fmt === "SVG") return "svg-image";
  if (fmt === "MMD" || fmt === "MERMAID") return "mermaid";
  if (fmt === "CSV" || fmt === "TSV") return "table";
  if (CODE_PREVIEW_FORMATS.has(fmt)) return "code";
  return "none";
}

export function attachmentSize(size?: number): string {
  if (typeof size !== "number" || !Number.isFinite(size) || size < 0) return "";
  if (size < 1024) return `${size} B`;
  if (size < 1024 ** 2) return `${(size / 1024).toFixed(1)} KiB`;
  return `${(size / 1024 ** 2).toFixed(1)} MiB`;
}

/**
 * Decide whether a paste event should attach clipboard files or fall back to
 * native text paste. On macOS, copying formatted text or tables from Word,
 * WPS, Excel, Numbers, WeChat, or Chrome puts both `text/plain` and a
 * synthesized `image.png` into `clipboardData.files`; intercepting that paste
 * would discard the user's text.
 */
export function extractClipboardUploadFiles(
  clipboardData: {
    files?: ArrayLike<File> | null;
    items?: ArrayLike<{ kind?: string; getAsFile?: () => File | null }> | null;
    getData?: (format: string) => string;
  } | null | undefined
): File[] {
  if (!clipboardData) return [];
  let files = Array.from(clipboardData.files ?? []);
  if (files.length === 0 && clipboardData.items && clipboardData.items.length > 0) {
    const fromItems: File[] = [];
    for (let i = 0; i < clipboardData.items.length; i += 1) {
      const item = clipboardData.items[i];
      if (!item || item.kind !== "file") continue;
      const file = item.getAsFile?.();
      if (file) fromItems.push(file);
    }
    files = fromItems;
  }
  if (files.length === 0) return [];
  if (files.some((file) => !file.type.startsWith("image/"))) return files;
  const plain = clipboardData.getData?.("text/plain")?.trim() ?? "";
  if (!plain) return files;
  const fileNames = new Set(files.flatMap((file) => {
    const trimmed = file.name.trim().toLowerCase();
    const stem = trimmed.replace(/\.[^.]+$/, "");
    return stem && stem !== trimmed ? [trimmed, stem] : [trimmed];
  }));
  const lines = plain.split(/\r?\n/).map((line) => line.trim().toLowerCase()).filter(Boolean);
  if (lines.length > 0 && lines.every((line) => fileNames.has(line))) return files;
  return [];
}

/** 顺序上传，避免大文件同时进行；一个失败不移除已经准备好的附件。 */
export async function prepareComposerFiles(files: File[], existingCount: number,
  upload: (file: ComposerAttachment & { dataURL: string; mimeType: string }) => Promise<ComposerAttachment>,
  onReady: (file: ComposerAttachment) => void): Promise<string[]> {
  const errors: string[] = [];
  let count = existingCount;
  for (const file of files) {
    if (count >= MAX_COMPOSER_ATTACHMENTS) {
      errors.push(`每条消息最多添加 ${MAX_COMPOSER_ATTACHMENTS} 个附件。`);
      break;
    }
    try {
      const mimeType = validateComposerFile(file);
      const dataURL = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result).replace(/^data:[^,]*,/, `data:${mimeType};base64,`));
        reader.onerror = () => reject(new Error(`无法读取「${file.name}」。`));
        reader.onabort = () => reject(new Error(`已取消读取「${file.name}」。`));
        reader.readAsDataURL(file);
      });
      const kind = IMAGE_TYPES.has(mimeType) ? "image" : "document";
      onReady(await upload({
        id: globalThis.crypto?.randomUUID?.() ?? Math.random().toString(36).slice(2), name: file.name,
        kind, mimeType, size: file.size, dataURL
      }));
      count++;
    } catch (err) {
      errors.push(err instanceof Error ? err.message : String(err));
    }
  }
  return errors;
}
