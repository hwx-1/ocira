import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { MAX_TASK_ATTACHMENTS, type AttachmentInfo } from "@myagent/protocol-sdk";
import { daemonConfig } from "../config.js";
import { daemonDb } from "../db/sqlite.js";
import { getArtifactFormat, stripKnownArtifactExtension, type ArtifactFormatId } from "../documents/formats.js";
import { decodeTextBytes } from "../documents/text-encoding.js";

/** 允许的图片类型与体积上限（base64 解码后） */
const ALLOWED_MIME: Record<string, string> = {
  "image/png": ".png",
  "image/jpeg": ".jpg",
  "image/webp": ".webp",
  "image/gif": ".gif"
};
const MAX_BYTES = 8 * 1024 * 1024;
export { MAX_TASK_ATTACHMENTS };
export const MAX_DOCUMENT_BYTES = 6 * 1024 * 1024;
const documents = {
  ".pdf": ["pdf", "application/pdf"],
  ".docx": ["docx", "application/vnd.openxmlformats-officedocument.wordprocessingml.document"],
  ".pptx": ["pptx", "application/vnd.openxmlformats-officedocument.presentationml.presentation"],
  ".xlsx": ["xlsx", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"],
  ".txt": ["text", "text/plain"],
  ".md": ["text", "text/markdown"],
  ".markdown": ["text", "text/markdown"],
  ".csv": ["text", "text/csv"],
  ".tsv": ["text", "text/tab-separated-values"],
  ".json": ["text", "application/json"],
  ".yaml": ["text", "application/yaml"],
  ".yml": ["text", "application/yaml"],
  ".xml": ["text", "application/xml"],
  ".log": ["text", "text/plain"],
  ".bib": ["text", "application/x-bibtex"],
  ".tex": ["text", "application/x-tex"],
  ".sql": ["text", "application/sql"],
  ".toml": ["text", "application/toml"],
  ".ini": ["text", "text/plain"],
  ".srt": ["text", "application/x-subrip"],
  ".vtt": ["text", "text/vtt"]
} as const;
type DocumentExtension = keyof typeof documents;
type AttachmentRow = NonNullable<ReturnType<typeof daemonDb.getAttachment>>;

export const isImageAttachment = (row: Pick<AttachmentRow, "mimeType">) => Object.hasOwn(ALLOWED_MIME, row.mimeType);

function safeName(input: unknown, fallback: string) {
  const name = String(input ?? "").normalize("NFC").replace(/[\/\\\x00-\x1f\x7f<>:"|?*]/g, "_").trim().replace(/^\.+|[. ]+$/g, "");
  return Array.from(name || fallback).slice(0, 116).join("");
}

function identifyDocument(name: unknown) {
  const extension = path.extname(String(name ?? "")).toLowerCase() as DocumentExtension;
  return Object.hasOwn(documents, extension) ? { extension, mime: documents[extension][1], format: documents[extension][0] } : null;
}

function ownerDir(owner: string) {
  return path.join(uploadsDir, createHash("sha256").update(owner).digest("hex"));
}

function persistAttachment(
  bytes: Uint8Array,
  name: string,
  mimeType: string,
  extension: string,
  kind: NonNullable<AttachmentInfo["kind"]>,
  owner?: string,
  workspaceMeta?: { workspacePath: string; relativePath: string }
): AttachmentInfo {
  const id = `att_${randomUUID()}`;
  const dir = owner ? ownerDir(owner) : uploadsDir;
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const filePath = path.join(dir, `${id}${extension}`);
  fs.writeFileSync(filePath, bytes, { flag: "wx", mode: 0o600 });
  try {
    daemonDb.createAttachment({
      id,
      name,
      mimeType,
      size: bytes.length,
      filePath,
      kind,
      workspacePath: workspaceMeta?.workspacePath ?? null,
      relativePath: workspaceMeta?.relativePath ?? null
    });
  } catch (err) {
    try { fs.unlinkSync(filePath); } catch { /* best effort rollback */ }
    throw err;
  }
  return {
    id,
    name,
    mimeType,
    size: bytes.length,
    createdAt: Date.now(),
    kind,
    ...(workspaceMeta && {
      workspacePath: workspaceMeta.workspacePath,
      relativePath: workspaceMeta.relativePath,
      savedToWorkspace: true
    })
  };
}

export interface WorkspaceArtifactTarget {
  workspaceRoot: string;
  /** 未显式指定 outputPath 时的相对子目录（默认 "artifacts"，空字符串表示项目根目录） */
  workspaceDir?: string;
  /** 模型显式指定的相对路径（如 "docs/architecture.md"） */
  outputPath?: string;
  /** 写入磁盘后回调，用于实时广播 fs.changed */
  onWritten?: (info: { fullPath: string; rootPath: string; relativePath: string; created: boolean }) => void;
}

const PROTECTED_WORKSPACE_DIRS = new Set([".git", ".myagent", ".ocira"]);

function sanitizeRelativeSegments(raw: string): string[] {
  const normalized = raw.trim().replaceAll("\\", "/").replace(/^\/+/, "");
  if (!normalized || normalized.includes("\0") || /^[A-Za-z]:/.test(normalized)) return [];
  const segments: string[] = [];
  for (const part of normalized.split("/")) {
    const clean = part.trim();
    if (!clean || clean === ".") continue;
    if (clean === "..") throw new Error("生成文件路径不能越出当前项目目录");
    if (/[<>:"|?*\x00-\x1f\x7f]/.test(clean)) throw new Error("生成文件路径包含非法字符");
    segments.push(clean);
  }
  if (segments.length > 0 && PROTECTED_WORKSPACE_DIRS.has(segments[0]!.toLowerCase())) {
    throw new Error(`不能把生成文件写入受保护目录 ${segments[0]}`);
  }
  return segments;
}

function writeArtifactIntoWorkspace(
  bytes: Uint8Array,
  fileName: string,
  extension: string,
  target: WorkspaceArtifactTarget
): { workspacePath: string; relativePath: string } {
  const rootReal = fs.realpathSync.native(path.resolve(target.workspaceRoot));
  if (!fs.statSync(rootReal).isDirectory()) throw new Error("项目目录不可用");

  const explicit = target.outputPath?.trim();
  let dirSegments: string[];
  let baseName: string;
  let allowOverwrite = false;

  if (explicit) {
    const segs = sanitizeRelativeSegments(explicit);
    if (!segs.length) throw new Error("生成文件路径无效");
    const last = segs[segs.length - 1]!;
    dirSegments = segs.slice(0, -1);
    const hasExt = last.toLowerCase().endsWith(extension.toLowerCase());
    baseName = hasExt ? last : `${stripKnownArtifactExtension(last) || safeName(last, "artifact")}${extension}`;
    allowOverwrite = true;
  } else {
    dirSegments = target.workspaceDir ? sanitizeRelativeSegments(target.workspaceDir) : [];
    baseName = fileName;
  }

  const targetDir = path.resolve(rootReal, ...dirSegments);
  const relDir = path.relative(rootReal, targetDir);
  if (relDir === ".." || relDir.startsWith(".." + path.sep) || path.isAbsolute(relDir)) {
    throw new Error("生成文件路径越出项目目录");
  }
  fs.mkdirSync(targetDir, { recursive: true });
  const realTargetDir = fs.realpathSync.native(targetDir);
  const realRelDir = path.relative(rootReal, realTargetDir);
  if (realRelDir === ".." || realRelDir.startsWith(".." + path.sep) || path.isAbsolute(realRelDir)) {
    throw new Error("生成文件目标目录存在指向项目外的软链接");
  }

  const stem = baseName.slice(0, baseName.length - extension.length) || "artifact";
  let candidateName = baseName;
  let fullPath = path.join(realTargetDir, candidateName);
  let created = !fs.existsSync(fullPath);

  if (!allowOverwrite && !created) {
    for (let i = 2; i <= 99; i++) {
      const nextName = `${stem}-${i}${extension}`;
      const nextPath = path.join(realTargetDir, nextName);
      if (!fs.existsSync(nextPath)) {
        candidateName = nextName;
        fullPath = nextPath;
        created = true;
        break;
      }
    }
  }

  if (fs.existsSync(fullPath)) {
    const lst = fs.lstatSync(fullPath);
    if (lst.isSymbolicLink() || !lst.isFile()) {
      throw new Error("目标路径已存在非常规文件或软链接，无法写入生成产物");
    }
    created = false;
  }

  const flags = (fs.constants.O_NOFOLLOW ?? 0) | fs.constants.O_WRONLY | (created ? fs.constants.O_CREAT | fs.constants.O_EXCL : 0);
  const fd = fs.openSync(fullPath, flags, 0o644);
  try {
    if (!created) fs.ftruncateSync(fd, 0);
    fs.writeFileSync(fd, bytes);
  } finally {
    fs.closeSync(fd);
  }

  const relativePath = path.relative(rootReal, fullPath).replaceAll("\\", "/");
  try {
    target.onWritten?.({ fullPath, rootPath: rootReal, relativePath, created });
  } catch {
    /* 广播失败不影响落盘 */
  }
  return { workspacePath: fullPath, relativePath };
}

export function saveDocumentArtifact(
  bytes: Uint8Array,
  title: string,
  format: ArtifactFormatId,
  workspaceTarget?: WorkspaceArtifactTarget
): AttachmentInfo {
  if (!bytes.length || bytes.length > MAX_DOCUMENT_BYTES) throw new Error("生成文件为空或超过 6 MiB 上限");
  const spec = getArtifactFormat(format);
  const stem = stripKnownArtifactExtension(title);
  const fileName = `${safeName(stem, spec.defaultTitle)}${spec.extension}`;
  const workspaceMeta = workspaceTarget
    ? writeArtifactIntoWorkspace(bytes, fileName, spec.extension, workspaceTarget)
    : undefined;
  return persistAttachment(
    bytes,
    workspaceMeta ? path.basename(workspaceMeta.workspacePath) : fileName,
    spec.mimeType,
    spec.extension,
    "artifact",
    undefined,
    workspaceMeta
  );
}

export function attachmentInfo(row: AttachmentRow): AttachmentInfo {
  return {
    id: row.id,
    name: row.name,
    mimeType: row.mimeType,
    size: row.size,
    createdAt: row.createdAt,
    kind: row.kind ?? (isImageAttachment(row) ? "image" : "document"),
    ...(row.workspacePath && {
      workspacePath: row.workspacePath,
      relativePath: row.relativePath ?? undefined,
      savedToWorkspace: true
    })
  };
}

export function getAttachmentInfo(ids: string[] | undefined): AttachmentInfo[] | undefined {
  const found = (ids ?? []).flatMap((id) => {
    const row = daemonDb.getAttachment(id);
    return row && fs.existsSync(row.filePath) ? [attachmentInfo(row)] : [];
  });
  return found.length ? found : undefined;
}


/** 真实图片文件头；只信任 MIME 会让任意字节被送进视觉模型。 */
const IMAGE_SIGNATURES: Record<string, (buf: Buffer) => boolean> = {
  "image/png": (buf) =>
    buf.length >= 8 &&
    buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47 &&
    buf[4] === 0x0d && buf[5] === 0x0a && buf[6] === 0x1a && buf[7] === 0x0a,
  "image/jpeg": (buf) => buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff,
  "image/gif": (buf) => buf.length >= 6 && /^GIF8[79]a$/.test(buf.subarray(0, 6).toString("ascii")),
  "image/webp": (buf) =>
    buf.length >= 12 &&
    buf.subarray(0, 4).toString("ascii") === "RIFF" &&
    buf.subarray(8, 12).toString("ascii") === "WEBP"
};

const uploadsDir = path.join(daemonConfig.homeDir, "uploads");

/**
 * 保存客户端上传的图片附件（base64 / dataURL），落盘 ~/.myagent/uploads 并登记 DB。
 * 任务派发与对话识图均以附件 id 引用，避免大 payload 在 RPC 间反复传输。
 */
export function saveAttachment(input: { name?: string; mimeType?: string; data: string }, owner?: string): AttachmentInfo {
  let mimeType = String(input.mimeType ?? "").trim().toLowerCase().split(";")[0]?.trim() ?? "";
  let base64 = String(input.data ?? "").trim();
  const dataUrl = /^data:([^;,]*)(?:;[^,]*)?;base64,([A-Za-z0-9+/=\s]*)$/is.exec(base64);
  if (dataUrl) {
    const urlMime = dataUrl[1].trim().toLowerCase();
    if (mimeType && urlMime && mimeType !== urlMime && isImageAttachment({ mimeType })) throw new Error("invalid_image_payload: 图片类型不一致");
    mimeType = mimeType || urlMime;
    base64 = dataUrl[2].replace(/\s+/g, "");
  }
  const imageExt = Object.hasOwn(ALLOWED_MIME, mimeType) ? ALLOWED_MIME[mimeType] : undefined;
  const document = imageExt ? null : identifyDocument(input.name);
  if (!imageExt && !document) {
    throw new Error("不支持的图片类型或文档格式。请选择 PDF、DOCX、PPTX、XLSX、TXT、MD、CSV、TSV、JSON、YAML、XML、LOG、BIB、TEX、SQL、TOML、INI、SRT、VTT 或 PNG、JPEG、WebP、GIF；旧版 DOC/PPT/XLS 请先另存为 DOCX/PPTX/XLSX。");
  }
  const label = imageExt ? "图片" : "文档";
  const max = imageExt ? MAX_BYTES : MAX_DOCUMENT_BYTES;
  if (base64.length === 0) throw new Error(`${label}内容为空`);
  if (base64.length > Math.ceil(max / 3) * 4) throw new Error(`${label}超过 ${max / 1024 / 1024}MB 上限`);
  if (base64.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(base64)) {
    throw new Error(`${label}数据不是规范的 Base64 编码`);
  }
  const buf = Buffer.from(base64, "base64");
  if (buf.length === 0) throw new Error(`${label}内容为空`);
  if (buf.length > max) throw new Error(`${label}超过 ${max / 1024 / 1024}MB 上限`);
  if (buf.toString("base64") !== base64) throw new Error(`${label} Base64 编码不规范，请重新选择`);
  if (imageExt && !IMAGE_SIGNATURES[mimeType](buf)) throw new Error(`图片内容与声明类型 ${mimeType} 不符，或文件已损坏`);
  if (document) {
    if (document.format === "pdf" && !buf.subarray(0, 1024).includes(Buffer.from("%PDF-"))) throw new Error("文件不是有效的 PDF");
    if ((document.format === "docx" || document.format === "pptx" || document.format === "xlsx") &&
        !(buf[0] === 0x50 && buf[1] === 0x4b && buf[2] === 3 && buf[3] === 4)) throw new Error("Office 文档无效、已损坏或受密码保护");
    if (document.format === "text") {
      try {
        decodeTextBytes(buf);
      } catch { throw new Error("文本编码不受支持或包含二进制内容，请将文本文件保存为 UTF-8 后再上传"); }
    }
  }
  const extension = imageExt ?? document!.extension;
  const provided = String(input.name ?? label);
  const display = provided.toLowerCase().endsWith(extension) ? provided.slice(0, -extension.length) : provided;
  return persistAttachment(buf, `${safeName(display, label)}${extension}`, document?.mime ?? mimeType, extension, imageExt ? "image" : "document", imageExt ? owner : undefined);
}

export function canReadUpload(row: AttachmentRow, owner?: string) {
  const dir = path.dirname(row.filePath);
  return dir === uploadsDir || (!!owner && dir === ownerDir(owner));
}

/** Group sends require positive ownership, not merely knowledge of a legacy ID. */
export function groupImageSnapshot(id: string, owner: string) {
  const row = daemonDb.getAttachment(id);
  if (!row || path.dirname(row.filePath) !== ownerDir(owner)) throw new Error("invalid_attachment_id: 附件不存在或无权访问");
  if (!isImageAttachment(row) || row.kind !== "image") throw new Error("unsupported_image_type: 仅可发送图片");
  try {
    const stat = fs.lstatSync(row.filePath);
    if (!stat.isFile() || stat.size !== row.size || stat.size > MAX_BYTES || !stat.size) throw new Error();
    const bytes = fs.readFileSync(row.filePath);
    if (bytes.length !== row.size || !IMAGE_SIGNATURES[row.mimeType](bytes)) throw new Error();
    return { ...row, dataUrl: `data:${row.mimeType};base64,${bytes.toString("base64")}` };
  } catch { throw new Error("invalid_image_payload: 图片已失效，请重新上传"); }
}

/** 每轮最多 4 份附件：去重后校验归属记录，避免重复 ID 绕过数量与视觉上下文膨胀。 */
export function parseTaskAttachmentIds(value: unknown, owner?: string): string[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw new Error("attachmentIds 必须是字符串数组");
  const ids = value.map((id) => {
    if (typeof id !== "string" || !id.trim()) throw new Error("附件 ID 非法");
    return id.trim();
  });
  const unique = [...new Set(ids)];
  if (unique.length > MAX_TASK_ATTACHMENTS) {
    throw new Error(`每轮最多添加 ${MAX_TASK_ATTACHMENTS} 份附件`);
  }
  if (requireAttachments(unique).some(row => !canReadUpload(row, owner))) {
    throw new Error("invalid_attachment_id: 无权使用附件");
  }
  return unique;
}

/** 校验附件 id 列表全部存在，返回登记信息（不存在时抛出友好错误） */
export function requireAttachments(ids: string[]) {
  return ids.map((id) => {
    const row = daemonDb.getAttachment(id);
    if (!row || !fs.existsSync(row.filePath)) throw new Error(`附件不存在或已被清理: ${id}`);
    return row;
  });
}

/** 读取附件为 dataURL（供视觉模型 image part 使用） */
export function attachmentDataURL(row: { filePath: string; mimeType: string }): string {
  const buf = fs.readFileSync(row.filePath);
  return `data:${row.mimeType};base64,${buf.toString("base64")}`;
}
