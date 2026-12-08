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
  let base64 = String(input.data ?? "");
  const dataUrl = /^data:([^;,]+);base64,(.*)$/s.exec(base64);
  if (dataUrl) {
    mimeType = mimeType || dataUrl[1].toLowerCase();
    base64 = dataUrl[2];
  }
  if (!ALLOWED_MIME[mimeType]) {
    throw new Error(`不支持的图片类型: ${mimeType || "(未知)"}（仅支持 PNG / JPEG / WebP / GIF）`);
  }
  const buf = Buffer.from(base64, "base64");
  if (buf.length === 0) throw new Error("图片内容为空");
  if (buf.length > MAX_BYTES) throw new Error(`图片超过 ${MAX_BYTES / 1024 / 1024}MB 上限`);

  const id = `att_${randomUUID().slice(0, 12)}`;
  fs.mkdirSync(uploadsDir, { recursive: true });
  const filePath = path.join(uploadsDir, `${id}${ALLOWED_MIME[mimeType]}`);
  fs.writeFileSync(filePath, buf);
  const name = String(input.name ?? `图片${ALLOWED_MIME[mimeType]}`).slice(0, 120);
  daemonDb.createAttachment({ id, name, mimeType, size: buf.length, filePath });
  return { id, name, mimeType, size: buf.length, createdAt: Date.now() };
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