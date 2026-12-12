import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import type { CloudAttachmentView } from "@myagent/protocol-sdk";
import { CloudApiError } from "../auth/service.js";
import type { RelayDb } from "../db/index.js";
import {
  validateObjectKey,
  validateImage,
  type ObjectStore,
  type ValidatedImage
} from "../storage/object-store.js";

/** 图片 dataURL / base64 上传；对象本体不进 Postgres。 */
export interface UploadImageInput {
  deviceId?: string;
  localId?: string;
  kind?: "chat" | "avatar" | "task";
  name?: string;
  mimeType?: string;
  data?: string;
  conversationId?: string;
  taskId?: string;
}

interface AttachmentRow {
  id: string;
  user_id: string;
  device_id: string;
  local_id: string | null;
  conversation_id: string | null;
  task_id: string | null;
  kind: string;
  object_key: string;
  original_name: string;
  mime_type: string;
  size: number | string;
  status: string;
  created_at: number | string;
}

function num(value: unknown): number {
  return Number(value ?? 0);
}

function secureEqual(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}

export class AttachmentService {
  constructor(
    private readonly db: RelayDb,
    private readonly objects: ObjectStore,
    private readonly signingSecret: string
  ) {}

  public async uploadImage(userId: string, input: UploadImageInput): Promise<CloudAttachmentView & { objectKey: string }> {
    const kind = input.kind === "avatar" || input.kind === "task" ? input.kind : "chat";
    const deviceId = String(input.deviceId ?? "").slice(0, 128);
    const localId = input.localId ? String(input.localId).slice(0, 160) : null;
    if (localId) {
      const existing = await this.db.query<AttachmentRow>(
        "SELECT * FROM cloud_attachments WHERE user_id=$1 AND device_id=$2 AND local_id=$3",
        [userId, deviceId, localId]
      );
      if (existing[0]) return this.toView(existing[0], false);
    }

    const image = this.decodeImage(input);
    if (input.conversationId) {
      const owned = await this.db.query<{ id: string }>(
        "SELECT id FROM chat_conversations WHERE id=$1 AND user_id=$2",
        [input.conversationId, userId]
      );
      if (!owned[0]) throw new CloudApiError(-32602, 404, "关联会话不存在");
    }

    const id = `att_${randomUUID().replace(/-/g, "")}`;
    const userHash = createHmac("sha256", this.signingSecret).update(`user:${userId}`).digest("base64url").slice(0, 24);
    const objectKey = `${userHash}/${kind}/${id}.${image.ext}`;
    validateObjectKey(objectKey);
    const now = Date.now();
    await this.objects.put(userId, objectKey, image.body, image.mimeType);
    const originalName = String(input.name ?? `图片.${image.ext}`).slice(0, 160);

    try {
      await this.db.query(
        `INSERT INTO cloud_attachments
           (id, user_id, device_id, local_id, conversation_id, task_id, kind, object_key,
            original_name, mime_type, size, status, created_at, updated_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,'ready',$12,$12)`,
        [
          id,
          userId,
          deviceId,
          localId,
          input.conversationId ? String(input.conversationId).slice(0, 160) : null,
          input.taskId ? String(input.taskId).slice(0, 160) : null,
          kind,
          objectKey,
          originalName,
          image.mimeType,
          image.body.length,
          now
        ]
      );
    } catch (err) {
      // 并发重试命中唯一键时复用已登记行，避免把一次网络重试变成错误。
      if (localId) {
        const existing = await this.db.query<AttachmentRow>(
          "SELECT * FROM cloud_attachments WHERE user_id=$1 AND device_id=$2 AND local_id=$3",
          [userId, deviceId, localId]
        );
        if (existing[0]) {
          await this.objects.delete(objectKey).catch(() => undefined);
          return this.toView(existing[0], false);
        }
      }
      await this.objects.delete(objectKey).catch(() => undefined);
      throw err;
    }

    const rows = await this.db.query<AttachmentRow>("SELECT * FROM cloud_attachments WHERE id=$1 AND user_id=$2", [id, userId]);
    return this.toView(rows[0], false);
  }

  private decodeImage(input: UploadImageInput): ValidatedImage & { body: Buffer } {
    let base64 = typeof input.data === "string" ? input.data.trim() : "";
    let declaredMime = typeof input.mimeType === "string" ? input.mimeType : "";
    const match = /^data:([^;,]+);base64,([A-Za-z0-9+/=\s]*)$/s.exec(base64);
    if (match) {
      declaredMime = match[1].toLowerCase();
      base64 = match[2];
    }
    if (!base64) throw new CloudApiError(-32602, 400, "图片内容为空");
    if (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(base64)) {
      throw new CloudApiError(-32602, 400, "图片不是规范的 Base64 编码");
    }
    const body = Buffer.from(base64, "base64");
    if (body.toString("base64") !== base64.replace(/\s/g, "")) {
      throw new CloudApiError(-32602, 400, "图片 Base64 编码不规范");
    }
    try {
      const image = validateImage({ mimeType: declaredMime, bytes: body });
      return { ...image, body };
    } catch (err) {
      throw new CloudApiError(-32602, 400, err instanceof Error ? err.message : "图片校验失败");
    }
  }

  public async listForUser(userId: string, ids: string[]): Promise<CloudAttachmentView[]> {
    const unique = [...new Set(ids)].filter(Boolean).slice(0, 100);
    const result: CloudAttachmentView[] = [];
    for (const id of unique) {
      const rows = await this.db.query<AttachmentRow>("SELECT * FROM cloud_attachments WHERE id=$1 AND user_id=$2", [id, userId]);
      if (rows[0] && rows[0].status === "ready") result.push(await this.toView(rows[0], true));
    }
    return result;
  }

  /** 按对象键给本人的附件签发短时 URL（用于头像展示）。 */
  public async signedUrlByObjectKey(userId: string, objectKey: string | null | undefined): Promise<string | null> {
    if (!objectKey) return null;
    const rows = await this.db.query<AttachmentRow>(
      "SELECT * FROM cloud_attachments WHERE user_id=$1 AND object_key=$2 AND status='ready'",
      [userId, objectKey]
    );
    return rows[0] ? this.signedUrl(rows[0]) : null;
  }

  public async getOwned(userId: string, id: string): Promise<AttachmentRow> {
    const rows = await this.db.query<AttachmentRow>("SELECT * FROM cloud_attachments WHERE id=$1 AND user_id=$2", [id, userId]);
    if (!rows[0] || rows[0].status !== "ready") throw new CloudApiError(-32602, 404, "附件不存在");
    return rows[0];
  }

  /** 返回短期 URL。OSS 为官方签名地址；local 为带 HMAC 的鉴权内容路由。 */
  public async signedUrl(row: AttachmentRow): Promise<string> {
    const signed = await this.objects.signGet(row.object_key, 300);
    if (!signed.startsWith("/v1/objects/")) return signed;
    const expires = Math.floor(Date.now() / 1000) + 300;
    const signature = this.localSignature(row.id, expires);
    return `/v1/attachments/${encodeURIComponent(row.id)}/content?expires=${expires}&signature=${encodeURIComponent(signature)}`;
  }

  public assertLocalSignature(id: string, expiresRaw: string | null, signature: string | null): void {
    const expires = Number(expiresRaw);
    if (!Number.isSafeInteger(expires) || expires < Math.floor(Date.now() / 1000) || expires > Math.floor(Date.now() / 1000) + 3600) {
      throw new CloudApiError(-32602, 401, "附件链接已过期");
    }
    if (!signature || !secureEqual(signature, this.localSignature(id, expires))) {
      throw new CloudApiError(-32602, 401, "附件链接签名无效");
    }
  }

  public async openBySignedId(id: string): Promise<{ body: Buffer; mimeType: string }> {
    const rows = await this.db.query<AttachmentRow>("SELECT * FROM cloud_attachments WHERE id=$1 AND status='ready'", [id]);
    const row = rows[0];
    if (!row) throw new CloudApiError(-32602, 404, "附件不存在");
    return { body: await this.objects.get(row.object_key), mimeType: row.mime_type };
  }

  public async remove(userId: string, id: string): Promise<{ deleted: true }> {
    const row = await this.getOwned(userId, id);
    await this.db.query("DELETE FROM cloud_attachments WHERE id=$1 AND user_id=$2", [id, userId]);
    await this.objects.delete(row.object_key).catch(() => undefined);
    return { deleted: true };
  }

  private localSignature(id: string, expires: number): string {
    return createHmac("sha256", this.signingSecret).update(`attachment:${id}:${expires}`).digest("base64url");
  }

  private async toView(row: AttachmentRow, withUrl: boolean): Promise<CloudAttachmentView & { objectKey: string }> {
    return {
      id: row.id,
      name: row.original_name,
      mimeType: row.mime_type,
      size: num(row.size),
      createdAt: num(row.created_at),
      objectKey: row.object_key,
      ...(withUrl ? { url: await this.signedUrl(row) } : {})
    };
  }
}
