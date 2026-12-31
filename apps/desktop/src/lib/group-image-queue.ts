import {
  GROUP_ATTACHMENT_ERROR_MESSAGES,
  GROUP_IMAGE_LIMITS,
  GROUP_IMAGE_MIME_TYPES,
  checkGroupSendMedia,
  normalizeGroupMessageMedia,
  type AttachmentInfo,
  type GroupImageMimeType,
  type GroupMessageMediaSource
} from "@myagent/protocol-sdk";

export const GROUP_IMAGE_ACCEPT = GROUP_IMAGE_MIME_TYPES.join(",");
export const GROUP_IMAGE_MAX_COUNT = GROUP_IMAGE_LIMITS.maxImagesPerMessage;
export const GROUP_IMAGE_MAX_BYTES = GROUP_IMAGE_LIMITS.maxImageBytes;

export type GroupImageQueueStatus = "reading" | "uploading" | "uploaded" | "error";

export interface GroupImageQueueItem {
  /** 队列内稳定唯一标识（顺序由数组下标决定，永远按加入顺序排列）。 */
  localId: string;
  name: string;
  mimeType: GroupImageMimeType;
  size: number;
  status: GroupImageQueueStatus;
  /** 0-100 上传进度（0-45 本地读取，50-95 引擎上传，100 完成）。 */
  progress: number;
  /** 本地预览 dataURL；读取成功后保留，失败重试与发送后预览预热均可复用。 */
  previewUrl?: string;
  /** 上传成功后的服务端附件元数据（含 att_* id）。 */
  attachment?: AttachmentInfo;
  /** 读取或上传失败原因。 */
  error?: string;
  /** 原始文件引用，便于失败时一键重试。 */
  file?: File;
}

const MIME_SET = new Set<string>(GROUP_IMAGE_MIME_TYPES);
const EXT_TO_MIME: Record<string, GroupImageMimeType> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  webp: "image/webp",
  gif: "image/gif"
};
const MIME_TO_EXT: Record<GroupImageMimeType, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/webp": "webp",
  "image/gif": "gif"
};

type InputFileLike = Pick<File, "name" | "size" | "type">;

/** 从文件 MIME 或后缀推断受支持的群聊图片类型；不支持时返回 null。 */
export function resolveGroupImageMime(file: InputFileLike): GroupImageMimeType | null {
  const rawType = String(file.type ?? "").trim().toLowerCase();
  if (rawType === "image/jpg") return "image/jpeg";
  if (MIME_SET.has(rawType)) return rawType as GroupImageMimeType;
  if (rawType.startsWith("image/")) return null;
  const ext = /\.([a-z0-9]+)$/i.exec(file.name ?? "")?.[1]?.toLowerCase() ?? "";
  return Object.hasOwn(EXT_TO_MIME, ext) ? EXT_TO_MIME[ext] : null;
}

/** 校验单张待上传图片，遵循协议层 GROUP_IMAGE_LIMITS 与错误文案。 */
export function validateGroupImageFile(
  file: InputFileLike
): { ok: true; mimeType: GroupImageMimeType } | { ok: false; error: string } {
  const mimeType = resolveGroupImageMime(file);
  if (!mimeType) {
    return {
      ok: false,
      error: file.name
        ? `「${file.name}」${GROUP_ATTACHMENT_ERROR_MESSAGES.unsupported_image_type}`
        : GROUP_ATTACHMENT_ERROR_MESSAGES.unsupported_image_type
    };
  }
  if (!Number.isFinite(file.size) || file.size <= 0) {
    return {
      ok: false,
      error: file.name ? `「${file.name}」是空文件，无法上传` : "图片文件为空，无法上传"
    };
  }
  if (file.size > GROUP_IMAGE_MAX_BYTES) {
    return {
      ok: false,
      error: file.name
        ? `「${file.name}」超出限制：${GROUP_ATTACHMENT_ERROR_MESSAGES.image_too_large}`
        : GROUP_ATTACHMENT_ERROR_MESSAGES.image_too_large
    };
  }
  return { ok: true, mimeType };
}

function defaultClipboardImageName(mimeType: string, index: number): string {
  const normalized = MIME_SET.has(mimeType) ? (mimeType as GroupImageMimeType) : "image/png";
  const ext = MIME_TO_EXT[normalized] ?? "png";
  return `clipboard-image-${index}.${ext}`;
}

export interface ClipboardDataLike {
  items?: ArrayLike<{ kind?: string; type?: string; getAsFile?: () => File | null }> | null;
  files?: ArrayLike<File> | null;
  getData?: (format: string) => string;
}

/**
 * 从粘贴事件 clipboardData 中提取图片文件（兼容截图粘贴与文件复制粘贴）。
 * 普通纯文本粘贴返回空数组，调用方不得阻止默认粘贴行为。
 */
export function extractClipboardImageFiles(clipboardData: ClipboardDataLike | null | undefined): File[] {
  if (!clipboardData) return [];
  const rawFiles: File[] = [];

  if (clipboardData.items && clipboardData.items.length > 0) {
    for (let i = 0; i < clipboardData.items.length; i += 1) {
      const item = clipboardData.items[i];
      if (!item || item.kind !== "file") continue;
      const file = item.getAsFile?.();
      if (!file) continue;
      const type = String(file.type || item.type || "").toLowerCase();
      if (type.startsWith("image/") || resolveGroupImageMime(file) !== null) {
        rawFiles.push(file);
      }
    }
  }

  if (rawFiles.length === 0 && clipboardData.files && clipboardData.files.length > 0) {
    for (let i = 0; i < clipboardData.files.length; i += 1) {
      const file = clipboardData.files[i];
      if (!file) continue;
      const type = String(file.type || "").toLowerCase();
      if (type.startsWith("image/") || resolveGroupImageMime(file) !== null) {
        rawFiles.push(file);
      }
    }
  }

  if (rawFiles.length > 0) {
    const plain = clipboardData.getData?.("text/plain")?.trim() ?? "";
    if (plain) {
      const fileNames = new Set(rawFiles.flatMap((file) => {
        const trimmed = file.name.trim().toLowerCase();
        const stem = trimmed.replace(/\.[^.]+$/, "");
        return stem && stem !== trimmed ? [trimmed, stem] : [trimmed];
      }));
      const lines = plain.split(/\r?\n/).map((line) => line.trim().toLowerCase()).filter(Boolean);
      if (lines.length > 0 && !lines.every((line) => fileNames.has(line))) {
        return [];
      }
    }
  }

  return rawFiles.map((file, idx) => {
    const trimmedName = file.name?.trim();
    if (trimmedName) return file;
    const fallbackName = defaultClipboardImageName(file.type, idx + 1);
    try {
      return new File([file], fallbackName, {
        type: file.type || "image/png",
        lastModified: file.lastModified || Date.now()
      });
    } catch {
      return file;
    }
  });
}

function createLocalId(): string {
  return globalThis.crypto?.randomUUID?.() ?? `gimg_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
}

/**
 * 将新选择或粘贴的图片按顺序追加到队列。
 * 保留已有项顺序，非法项或超出上限项返回清晰错误提示且不影响已入队的合法图片。
 */
export function enqueueGroupImageFiles(
  existing: readonly GroupImageQueueItem[],
  incoming: readonly File[],
  makeId: () => string = createLocalId
): { queue: GroupImageQueueItem[]; added: GroupImageQueueItem[]; errors: string[] } {
  const added: GroupImageQueueItem[] = [];
  const errors: string[] = [];
  let overflowed = false;

  for (const file of incoming) {
    if (existing.length + added.length >= GROUP_IMAGE_MAX_COUNT) {
      overflowed = true;
      break;
    }
    const checked = validateGroupImageFile(file);
    if (!checked.ok) {
      errors.push(checked.error);
      continue;
    }
    const name = file.name?.trim() || defaultClipboardImageName(checked.mimeType, existing.length + added.length + 1);
    added.push({
      localId: makeId(),
      name,
      mimeType: checked.mimeType,
      size: file.size,
      status: "reading",
      progress: 5,
      file
    });
  }

  if (overflowed) {
    errors.push(GROUP_ATTACHMENT_ERROR_MESSAGES.too_many_images);
  }

  return {
    queue: added.length > 0 ? [...existing, ...added] : [...existing],
    added,
    errors: [...new Set(errors)]
  };
}

export function patchGroupImageItem(
  queue: readonly GroupImageQueueItem[],
  localId: string,
  patch: Partial<GroupImageQueueItem>
): GroupImageQueueItem[] {
  let changed = false;
  const next = queue.map((item) => {
    if (item.localId !== localId) return item;
    changed = true;
    return { ...item, ...patch };
  });
  return changed ? next : [...queue];
}

export function removeGroupImageItem(
  queue: readonly GroupImageQueueItem[],
  localId: string
): GroupImageQueueItem[] {
  return queue.filter((item) => item.localId !== localId);
}

/** 按队列顺序提取所有已上传成功的附件 ID（与预览展示和服务端识别顺序一致）。 */
export function uploadedGroupAttachmentIds(queue: readonly GroupImageQueueItem[]): string[] {
  const ids: string[] = [];
  for (const item of queue) {
    if (item.status === "uploaded" && item.attachment?.id) {
      if (!ids.includes(item.attachment.id)) {
        ids.push(item.attachment.id);
      }
    }
  }
  return ids;
}

export interface GroupComposerSubmitState {
  canSend: boolean;
  uploadingCount: number;
  failedCount: number;
  uploadedCount: number;
  attachmentIds: string[];
  disabledReason?: string;
}

/** 统一计算群聊发送按钮与快捷键提交状态（支持纯文本、纯图片、图文混合）。 */
export function getGroupComposerSubmitState(input: {
  text: string;
  queue: readonly GroupImageQueueItem[];
  disabled?: boolean;
  busy?: boolean;
}): GroupComposerSubmitState {
  const uploadingCount = input.queue.filter((item) => item.status === "reading" || item.status === "uploading").length;
  const failedCount = input.queue.filter((item) => item.status === "error").length;
  const attachmentIds = uploadedGroupAttachmentIds(input.queue);
  const uploadedCount = attachmentIds.length;

  if (input.disabled || input.busy) {
    return { canSend: false, uploadingCount, failedCount, uploadedCount, attachmentIds };
  }
  if (uploadingCount > 0) {
    return {
      canSend: false,
      uploadingCount,
      failedCount,
      uploadedCount,
      attachmentIds,
      disabledReason: `还有 ${uploadingCount} 张图片正在上传，请稍候`
    };
  }
  if (failedCount > 0) {
    return {
      canSend: false,
      uploadingCount,
      failedCount,
      uploadedCount,
      attachmentIds,
      disabledReason: `有 ${failedCount} 张图片上传失败，请重试或移除后再发送`
    };
  }

  const checked = checkGroupSendMedia({ content: input.text, attachmentIds });
  if (!checked.ok) {
    return {
      canSend: false,
      uploadingCount,
      failedCount,
      uploadedCount,
      attachmentIds,
      disabledReason: checked.error.code === "empty_message" ? undefined : checked.error.message
    };
  }

  return {
    canSend: true,
    uploadingCount,
    failedCount,
    uploadedCount,
    attachmentIds: checked.media.attachmentIds
  };
}

/** 把浏览器 File 读取为带明确 MIME 的 Base64 dataURL，并在过程中上报 5–45% 读取进度。 */
export function readImageFileAsDataUrl(
  file: File,
  mimeType: GroupImageMimeType,
  onProgress?: (percent: number) => void
): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onprogress = (event) => {
      if (event.lengthComputable && event.total > 0) {
        const pct = Math.min(45, Math.max(10, Math.round((event.loaded / event.total) * 40) + 5));
        onProgress?.(pct);
      }
    };
    reader.onload = () => {
      const raw = String(reader.result ?? "");
      if (!raw) {
        reject(new Error(`无法读取「${file.name}」`));
        return;
      }
      onProgress?.(48);
      resolve(raw.replace(/^data:[^,]*,/, `data:${mimeType};base64,`));
    };
    reader.onerror = () => reject(new Error(`无法读取「${file.name}」`));
    reader.onabort = () => reject(new Error(`已取消读取「${file.name}」`));
    reader.readAsDataURL(file);
  });
}

/** 兼容 GroupMessageView 与协议 GroupMessageMediaSource 的读取入参，避免 TS 弱类型校验冲突。 */
export type GroupMessageMediaLike = {
  content?: string | null;
  attachments?: readonly unknown[] | null;
  images?: readonly unknown[] | null;
  meta?: Record<string, unknown> | null | unknown;
};

/** 将群消息安全转换为协议层 GroupMessageMediaSource，兼容顶层与 meta 内多媒体字段。 */
export function toGroupMessageMediaSource(source: GroupMessageMediaLike): GroupMessageMediaSource {
  const rawMeta = source.meta && typeof source.meta === "object" && !Array.isArray(source.meta)
    ? (source.meta as Record<string, unknown>)
    : null;
  return {
    content: source.content,
    attachments: source.attachments,
    images: source.images,
    meta: rawMeta ? { attachments: rawMeta.attachments, images: rawMeta.images } : null
  };
}

/** 为群聊引用回复生成友好摘要：纯图片消息展示图片计数而不是空串。 */
export function groupMessageReplySnippet(source: GroupMessageMediaLike): string {
  const media = normalizeGroupMessageMedia(toGroupMessageMediaSource(source));
  const text = media.text.trim();
  const count = media.attachments.length + media.images.length;
  if (count === 0) return text.slice(0, 120);
  const tag = count === 1 ? "[图片]" : `[${count} 张图片]`;
  return text ? `${tag} ${text}`.slice(0, 120) : tag;
}
