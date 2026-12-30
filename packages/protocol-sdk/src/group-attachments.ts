import { z } from "zod";
import type { AttachmentInfo } from "./rpc.js";

/**
 * 群聊消息图片附件共享协议。
 *
 * 设计要点：
 * 1. 复用已有附件结构 `AttachmentInfo` 与 `attachment.upload` 流程，字节仍由附件存储保管，
 *    群消息只携带有序引用 ID，避免 dataURL 在 RPC / 持久化 / 事件里反复放大。
 * 2. 同一条消息可同时携带文本与最多 4 张图片；数组顺序即展示与识别顺序。
 * 3. 兼容历史：纯文本消息（无附件）与旧版内联单/多图消息（`images: dataURL[]`）读取路径继续有效。
 */

/** 群消息允许的图片 MIME 类型（与 daemon 附件落盘校验保持一致）。 */
export const GROUP_IMAGE_MIME_TYPES = ["image/png", "image/jpeg", "image/webp", "image/gif"] as const;
export type GroupImageMimeType = (typeof GROUP_IMAGE_MIME_TYPES)[number];

export const GROUP_IMAGE_LIMITS = {
  /** 单条群消息最多图片数（与任务附件上限 MAX_TASK_ATTACHMENTS 一致）。 */
  maxImagesPerMessage: 4,
  /** 单张图片解码后的最大字节数，8 MiB。 */
  maxImageBytes: 8 * 1024 * 1024
} as const;

/** 附件/图片相关的统一错误码；前后端提示与 RPC 拒绝原因共用。 */
export type GroupAttachmentErrorCode =
  | "invalid_content"
  | "empty_message"
  | "too_many_images"
  | "invalid_attachment_id"
  | "unsupported_image_type"
  | "image_too_large"
  | "invalid_image_payload";

export const GROUP_ATTACHMENT_ERROR_MESSAGES: Record<GroupAttachmentErrorCode, string> = {
  invalid_content: "消息文本格式非法",
  empty_message: "消息内容不能为空：请输入文字或至少附上一张图片",
  too_many_images: `每条消息最多 ${GROUP_IMAGE_LIMITS.maxImagesPerMessage} 张图片`,
  invalid_attachment_id: "附件 ID 非法",
  unsupported_image_type: "仅支持 PNG、JPEG、WebP、GIF 图片",
  image_too_large: `单张图片不能超过 ${GROUP_IMAGE_LIMITS.maxImageBytes / 1024 / 1024}MB`,
  invalid_image_payload: "图片数据不是有效的 Base64 dataURL"
};

export class GroupAttachmentError extends Error {
  readonly code: GroupAttachmentErrorCode;
  constructor(code: GroupAttachmentErrorCode, message = GROUP_ATTACHMENT_ERROR_MESSAGES[code]) {
    super(message);
    this.name = "GroupAttachmentError";
    this.code = code;
  }
}

/** 持久化/广播用的图片附件引用：顺序由数组下标表达，字段与 AttachmentInfo 对齐。 */
export const GroupImageAttachmentSchema = z.object({
  id: z.string().min(1).max(128),
  name: z.string().min(1).max(255),
  mimeType: z.enum(GROUP_IMAGE_MIME_TYPES),
  size: z.number().int().nonnegative().max(GROUP_IMAGE_LIMITS.maxImageBytes),
  kind: z.literal("image").optional(),
  createdAt: z.number().int().nonnegative()
});
export type GroupImageAttachment = z.infer<typeof GroupImageAttachmentSchema>;

/** 图片识别传递约定：派发时按序传递 attachmentIds，识别结果与附件顺序一一对应。 */
export const GroupImageRecognitionSchema = z.object({
  status: z.enum(["completed", "skipped", "failed"]),
  /** 与识别输入的附件顺序一致；skipped/failed 时也保留已收到的 ID。 */
  attachmentIds: z.array(z.string().min(1).max(128)).max(GROUP_IMAGE_LIMITS.maxImagesPerMessage),
  summary: z.string().default(""),
  modelId: z.string().optional(),
  error: z.object({
    code: z.enum(["vision_unavailable", "unsupported_image_type", "failed"]),
    message: z.string()
  }).optional(),
  at: z.number().int().nonnegative()
});
export type GroupImageRecognition = z.infer<typeof GroupImageRecognitionSchema>;

/** 把附件存储返回的 AttachmentInfo 收敛为图片附件引用；非受支持图片返回 null。 */
export function toGroupImageAttachment(info: AttachmentInfo | null | undefined): GroupImageAttachment | null {
  if (!info || typeof info.id !== "string" || !info.id.trim()) return null;
  const mimeType = String(info.mimeType ?? "").toLowerCase();
  if (!(GROUP_IMAGE_MIME_TYPES as readonly string[]).includes(mimeType)) return null;
  const size = Number.isFinite(info.size) && info.size >= 0 ? Math.floor(info.size) : 0;
  if (size > GROUP_IMAGE_LIMITS.maxImageBytes) return null;
  return {
    id: info.id.trim(),
    name: info.name || info.id.trim(),
    mimeType: mimeType as GroupImageMimeType,
    size,
    kind: "image",
    createdAt: Number.isFinite(info.createdAt) ? info.createdAt : 0
  };
}

/** 把已校验的附件记录按传入顺序投影为消息图片列表（保持顺序，丢弃非图片项）。 */
export function pickGroupImageAttachments(infos: readonly (AttachmentInfo | null | undefined)[]): GroupImageAttachment[] {
  return infos
    .map(toGroupImageAttachment)
    .filter((item): item is GroupImageAttachment => item !== null)
    .slice(0, GROUP_IMAGE_LIMITS.maxImagesPerMessage);
}

/** 发送侧归一化结果。 */
export interface GroupSendMedia {
  /** 去首尾空白后的文本；仅图片消息为空串。 */
  text: string;
  /** 有序附件引用 ID（去重后保序）。 */
  attachmentIds: string[];
  /** 有序内联 dataURL（历史兼容协议）。 */
  images: string[];
  /** 图片总数（attachmentIds + images）。 */
  imageCount: number;
}

const DATA_URL_RE = /^data:([a-z0-9.+-]+\/[a-z0-9.+-]+);base64,([A-Za-z0-9+/=\s]*)$/i;

function decodedBytes(base64: string): number {
  const clean = base64.replace(/\s+/g, "");
  const padding = clean.endsWith("==") ? 2 : clean.endsWith("=") ? 1 : 0;
  return Math.floor((clean.length * 3) / 4) - padding;
}

function validateInlineImage(value: unknown): string {
  if (typeof value !== "string") throw new GroupAttachmentError("invalid_image_payload");
  const raw = value.trim();
  const match = DATA_URL_RE.exec(raw);
  if (!match) {
    // 明确是 data URL 但类型不受支持时给出更准确的错误
    if (/^data:image\//i.test(raw)) throw new GroupAttachmentError("unsupported_image_type");
    throw new GroupAttachmentError("invalid_image_payload");
  }
  const mime = match[1].toLowerCase();
  if (!(GROUP_IMAGE_MIME_TYPES as readonly string[]).includes(mime)) {
    throw new GroupAttachmentError("unsupported_image_type");
  }
  if (!match[2].trim()) throw new GroupAttachmentError("invalid_image_payload");
  if (decodedBytes(match[2]) > GROUP_IMAGE_LIMITS.maxImageBytes) {
    throw new GroupAttachmentError("image_too_large");
  }
  return raw;
}

/**
 * 发送侧校验与归一化：文本、图片附件 ID、历史内联图片三者至少提供一个。
 * 抛出 `GroupAttachmentError`（含稳定 code 与面向用户的中文消息）。
 */
export function validateGroupSendMedia(input: {
  content?: unknown;
  attachmentIds?: unknown;
  images?: unknown;
}): GroupSendMedia {
  const content = input.content ?? "";
  if (typeof content !== "string") throw new GroupAttachmentError("invalid_content");
  const text = content.trim();

  const rawIds = input.attachmentIds ?? [];
  if (!Array.isArray(rawIds)) throw new GroupAttachmentError("invalid_attachment_id");
  const attachmentIds: string[] = [];
  for (const raw of rawIds) {
    if (typeof raw !== "string") throw new GroupAttachmentError("invalid_attachment_id");
    const id = raw.trim();
    if (!id || id.length > 128) throw new GroupAttachmentError("invalid_attachment_id");
    if (!attachmentIds.includes(id)) attachmentIds.push(id);
  }

  const rawImages = input.images ?? [];
  if (!Array.isArray(rawImages)) throw new GroupAttachmentError("invalid_image_payload");
  const images = rawImages.map(validateInlineImage);

  const imageCount = attachmentIds.length + images.length;
  if (imageCount > GROUP_IMAGE_LIMITS.maxImagesPerMessage) {
    throw new GroupAttachmentError("too_many_images");
  }
  if (imageCount === 0 && !text) throw new GroupAttachmentError("empty_message");

  return { text, attachmentIds, images, imageCount };
}

/** 非抛出式校验入口：便于 RPC 层映射为自身的错误类型。 */
export function checkGroupSendMedia(input: {
  content?: unknown;
  attachmentIds?: unknown;
  images?: unknown;
}): { ok: true; media: GroupSendMedia } | { ok: false; error: { code: GroupAttachmentErrorCode; message: string } } {
  try {
    return { ok: true, media: validateGroupSendMedia(input) };
  } catch (err) {
    if (err instanceof GroupAttachmentError) {
      return { ok: false, error: { code: err.code, message: err.message } };
    }
    throw err;
  }
}

/** 持久化到 group_messages.meta 的多媒体片段 schema（后端写入前校验，读取侧宽松兼容）。 */
export const GroupMessageMediaMetaSchema = z.object({
  attachments: z.array(GroupImageAttachmentSchema).max(GROUP_IMAGE_LIMITS.maxImagesPerMessage).optional(),
  images: z.array(z.string().min(1)).max(GROUP_IMAGE_LIMITS.maxImagesPerMessage).optional()
});
export type GroupMessageMediaMeta = z.infer<typeof GroupMessageMediaMetaSchema>;

/**
 * 构造写入 meta 的多媒体片段：顺序原样保留，未携带任何图片时返回 undefined（保持纯文本消息形状不变）。
 * 供后端落库与事件广播共用，避免两端字段名漂移。
 */
export function buildGroupMessageMediaMeta(input: {
  attachments?: readonly (AttachmentInfo | GroupImageAttachment | null | undefined)[];
  images?: readonly string[];
}): GroupMessageMediaMeta | undefined {
  const attachments = input.attachments?.length
    ? input.attachments
        .slice(0, GROUP_IMAGE_LIMITS.maxImagesPerMessage)
        .map((item) => {
          const normalized = toGroupImageAttachment(item as AttachmentInfo);
          return normalized ?? toAttachment(item);
        })
        .filter((item): item is GroupImageAttachment => item !== null)
    : [];
  const images = (input.images ?? [])
    .map((image) => (typeof image === "string" ? image.trim() : ""))
    .filter((image) => DATA_URL_RE.test(image))
    .slice(0, GROUP_IMAGE_LIMITS.maxImagesPerMessage);
  if (!attachments.length && !images.length) return undefined;
  return {
    ...(attachments.length ? { attachments } : {}),
    ...(images.length ? { images } : {})
  };
}

/** 读取侧可接受的消息形状：新字段与持久化在 meta 内的同名字段都兼容。 */
export interface GroupMessageMediaSource {
  content?: string | null;
  attachments?: readonly unknown[] | null;
  images?: readonly unknown[] | null;
  meta?: { attachments?: unknown; images?: unknown } | null;
}

export interface GroupMessageMediaView {
  text: string;
  /** 有序图片附件（新协议），无效/非图片条目被忽略，不影响其余内容。 */
  attachments: AttachmentInfo[];
  /** 历史内联 dataURL（旧版纯文本或单/多图消息）。 */
  images: string[];
}

function toAttachment(value: unknown): AttachmentInfo | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const item = value as Record<string, unknown>;
  const id = typeof item.id === "string" ? item.id.trim() : "";
  const mimeType = typeof item.mimeType === "string" ? item.mimeType.trim().toLowerCase() : "";
  if (!id || !(GROUP_IMAGE_MIME_TYPES as readonly string[]).includes(mimeType)) return null;
  const name = typeof item.name === "string" && item.name.trim() ? item.name.trim() : id;
  const size = typeof item.size === "number" && Number.isFinite(item.size) && item.size >= 0 ? item.size : 0;
  const createdAt = typeof item.createdAt === "number" && Number.isFinite(item.createdAt) ? item.createdAt : 0;
  return { id, name, mimeType, size, createdAt, kind: "image" };
}

/**
 * 历史兼容归一化：纯文本消息返回空图片数组；旧的 `images: dataURL[]`
 * 与新的 `attachments` 同时存在时两者都保留，顺序按各自数组原样。
 * 读取侧永不为脏数据抛错（迁移前的老消息可能缺少 size/name）。
 */
export function normalizeGroupMessageMedia(source: GroupMessageMediaSource): GroupMessageMediaView {
  const text = typeof source.content === "string" ? source.content : "";
  const rawAttachments = source.attachments ?? source.meta?.attachments;
  const rawImages = source.images ?? source.meta?.images;
  const attachments = Array.isArray(rawAttachments)
    ? rawAttachments.flatMap((item) => {
        const normalized = toAttachment(item);
        return normalized ? [normalized] : [];
      })
    : [];
  const images = Array.isArray(rawImages)
    ? rawImages.flatMap((item) => (typeof item === "string" && /^data:image\/[a-z0-9.+-]+;base64,/i.test(item.trim()) ? [item.trim()] : []))
    : [];
  return { text, attachments, images };
}

/** 一条群消息实际携带的图片总数（新附件 + 历史内联）。 */
export function groupMessageImageCount(source: GroupMessageMediaSource): number {
  const { attachments, images } = normalizeGroupMessageMedia(source);
  return attachments.length + images.length;
}

/** 派发时传递给执行体/识别器的有序附件 ID（新协议附件在前，历史内联图无 ID 不参与）。 */
export function groupMessageAttachmentIds(source: GroupMessageMediaSource): string[] {
  return normalizeGroupMessageMedia(source).attachments.map((item) => item.id);
}

/**
 * 构造识别结果记录（写入消息 meta.imageRecognition 或随事件下发）。
 * `attachmentIds` 顺序必须与识别输入一致；skipped/failed 也保留已收到的 ID 与原因。
 */
export function buildGroupImageRecognition(input: {
  status: GroupImageRecognition["status"];
  attachmentIds: readonly string[];
  summary?: string;
  modelId?: string;
  error?: GroupImageRecognition["error"];
  at?: number;
}): GroupImageRecognition {
  const base: GroupImageRecognition = {
    status: input.status,
    attachmentIds: input.attachmentIds.slice(0, GROUP_IMAGE_LIMITS.maxImagesPerMessage),
    summary: input.summary ?? "",
    at: input.at ?? Date.now()
  };
  return {
    ...base,
    ...(input.modelId ? { modelId: input.modelId } : {}),
    ...(input.error ? { error: input.error } : {})
  };
}
