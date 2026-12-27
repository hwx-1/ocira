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
  csv: "text/csv",
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation"
};
export const COMPOSER_ATTACHMENT_ACCEPT = [...IMAGE_TYPES, ...Object.keys(DOCUMENT_TYPES).map((ext) => `.${ext}`)].join(",");
export const COMPOSER_ATTACHMENT_LABEL = "添加附件";
export const COMPOSER_ATTACHMENT_HINT = "添加图片、Word、PDF 或 PPT（也可粘贴或拖入）";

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
    if (/\.(doc|ppt)$/i.test(file.name)) throw new Error(`「${file.name}」是旧版 Office 文件，请另存为 .docx 或 .pptx 后上传。`);
    throw new Error(`「${file.name}」格式不支持，可上传图片、DOCX、PDF、PPTX、TXT、Markdown 或 CSV。`);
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

export function attachmentFormat(file: Pick<AttachmentDisplay, "name" | "mimeType">): string {
  const ext = /\.([a-z0-9]{1,8})$/i.exec(file.name)?.[1]?.toUpperCase();
  if (ext) return ext;
  return file.mimeType === "application/pdf" ? "PDF" : file.mimeType?.includes("wordprocessingml") ? "DOCX"
    : file.mimeType?.includes("presentationml") ? "PPTX" : "文件";
}

export function attachmentSize(size?: number): string {
  if (typeof size !== "number" || !Number.isFinite(size) || size < 0) return "";
  if (size < 1024) return `${size} B`;
  if (size < 1024 ** 2) return `${(size / 1024).toFixed(1)} KiB`;
  return `${(size / 1024 ** 2).toFixed(1)} MiB`;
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
