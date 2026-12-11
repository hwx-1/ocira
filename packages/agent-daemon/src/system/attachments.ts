import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { daemonConfig } from "../config.js";
import { daemonDb } from "../db/sqlite.js";

/** 允许的图片类型与体积上限（base64 解码后） */
const ALLOWED_MIME: Record<string, string> = {
  "image/png": ".png",
  "image/jpeg": ".jpg",
  "image/webp": ".webp",
  "image/gif": ".gif"
};
const MAX_BYTES = 8 * 1024 * 1024;
export const MAX_TASK_ATTACHMENTS = 4;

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
export function saveAttachment(input: { name?: string; mimeType?: string; data: string }): {
  id: string;
  name: string;
  mimeType: string;
  size: number;
  createdAt: number;
} {
  let mimeType = String(input.mimeType ?? "").trim().toLowerCase();
  let base64 = String(input.data ?? "").trim();
  const dataUrl = /^data:([^;,]+);base64,([A-Za-z0-9+/=\s]*)$/s.exec(base64);
  if (dataUrl) {
    mimeType = mimeType || dataUrl[1].toLowerCase();
    base64 = dataUrl[2];
  }
  if (!ALLOWED_MIME[mimeType]) {
    throw new Error(`不支持的图片类型: ${mimeType || "(未知)"}（仅支持 PNG / JPEG / WebP / GIF）`);
  }
  if (base64.length === 0) throw new Error("图片内容为空");
  if (base64.length > Math.ceil(MAX_BYTES / 3) * 4) {
    throw new Error(`图片超过 ${MAX_BYTES / 1024 / 1024}MB 上限`);
  }
  // 只接受规范、带填充的标准 Base64；禁止 base64url、缺填充以及非规范尾部比特。
  if (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(base64)) {
    throw new Error("图片数据不是规范的 Base64 编码");
  }
  const buf = Buffer.from(base64, "base64");
  if (buf.length === 0) throw new Error("图片内容为空");
  if (buf.length > MAX_BYTES) throw new Error(`图片超过 ${MAX_BYTES / 1024 / 1024}MB 上限`);
  if (buf.toString("base64") !== base64) throw new Error("图片 Base64 编码不规范，请重新选择图片");
  if (!IMAGE_SIGNATURES[mimeType](buf)) {
    throw new Error(`图片内容与声明类型 ${mimeType} 不符，或文件已损坏`);
  }

  const id = `att_${randomUUID().slice(0, 12)}`;
  fs.mkdirSync(uploadsDir, { recursive: true });
  const filePath = path.join(uploadsDir, `${id}${ALLOWED_MIME[mimeType]}`);
  fs.writeFileSync(filePath, buf);
  const name = String(input.name ?? `图片${ALLOWED_MIME[mimeType]}`).slice(0, 120);
  daemonDb.createAttachment({ id, name, mimeType, size: buf.length, filePath });
  return { id, name, mimeType, size: buf.length, createdAt: Date.now() };
}

/** 任务轮次最多 4 张图片：去重后校验归属记录，避免重复 ID 绕过数量与视觉上下文膨胀。 */
export function parseTaskAttachmentIds(value: unknown): string[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw new Error("attachmentIds 必须是字符串数组");
  const ids = value.map((id) => {
    if (typeof id !== "string" || !id.trim()) throw new Error("图片附件 ID 非法");
    return id.trim();
  });
  const unique = [...new Set(ids)];
  if (unique.length > MAX_TASK_ATTACHMENTS) {
    throw new Error(`每轮最多添加 ${MAX_TASK_ATTACHMENTS} 张图片`);
  }
  if (unique.length > 0) requireAttachments(unique);
  return unique;
}

/** 校验附件 id 列表全部存在，返回登记信息（不存在时抛出友好错误） */
export function requireAttachments(ids: string[]) {
  return ids.map((id) => {
    const row = daemonDb.getAttachment(id);
    if (!row || !fs.existsSync(row.filePath)) throw new Error(`图片附件不存在或已被清理: ${id}`);
    return row;
  });
}

/** 读取附件为 dataURL（供视觉模型 image part 使用） */
export function attachmentDataURL(row: { filePath: string; mimeType: string }): string {
  const buf = fs.readFileSync(row.filePath);
  return `data:${row.mimeType};base64,${buf.toString("base64")}`;
}