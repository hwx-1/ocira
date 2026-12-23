import type { RelayDb } from "../db/index.js";

/** 资料响应只包含公开字段，绝不返回密码哈希、会话摘要或对象存储凭证。 */
export interface UserProfile {
  id: string;
  email: string;
  emailVerified: boolean;
  phone?: string | null;
  phoneVerified?: boolean;
  displayName: string;
  createdAt: number;
  avatarKey?: string | null;
  profileUpdatedAt?: number;
}

export type ProfileErrorCode = "USER_NOT_FOUND" | "INVALID_DISPLAY_NAME" | "INVALID_AVATAR";

/** 供 HTTP 层映射：USER_NOT_FOUND → 404，其余输入/归属错误 → 400 或 404。 */
export class ProfileValidationError extends Error {
  constructor(
    public readonly code: ProfileErrorCode,
    public readonly httpStatus: 400 | 404,
    message: string
  ) {
    super(message);
    this.name = "ProfileValidationError";
  }
}

interface ProfileRow {
  id: string;
  email: string | null;
  email_verified: boolean;
  phone: string | null;
  phone_verified: boolean;
  display_name: string;
  created_at: number | string;
  avatar_object_key: string | null;
  profile_updated_at: number | string | null;
}

const PROFILE_SELECT = `
  SELECT id, email, email_verified, phone, phone_verified, display_name, created_at,
         avatar_object_key, profile_updated_at
  FROM users
`;

function toProfile(row: ProfileRow): UserProfile {
  return {
    id: row.id,
    email: row.email ?? "",
    emailVerified: Boolean(row.email_verified),
    phone: row.phone ?? null,
    phoneVerified: Boolean(row.phone_verified),
    displayName: row.display_name,
    createdAt: Number(row.created_at),
    avatarKey: row.avatar_object_key ?? null,
    profileUpdatedAt: row.profile_updated_at == null ? 0 : Number(row.profile_updated_at)
  };
}

function userNotFound(): ProfileValidationError {
  return new ProfileValidationError("USER_NOT_FOUND", 404, "用户不存在");
}

/** 用户资料业务层；userId 必须来自已验证会话，不能信任请求体。 */
export class ProfileService {
  constructor(private db: RelayDb) {}

  public async getProfile(userId: string): Promise<UserProfile> {
    const rows = await this.db.query<ProfileRow>(`${PROFILE_SELECT} WHERE id = $1`, [userId]);
    const row = rows[0];
    if (!row) throw userNotFound();
    return toProfile(row);
  }

  /** 只更新昵称；邮箱、验证状态及其他账号字段均不可通过此方法修改。 */
  public async updateDisplayName(userId: string, displayName: unknown): Promise<UserProfile> {
    if (typeof displayName !== "string") {
      throw new ProfileValidationError("INVALID_DISPLAY_NAME", 400, "昵称必须是字符串");
    }
    const normalized = displayName.trim();
    const characterCount = Array.from(normalized).length;
    if (characterCount < 1 || characterCount > 64) {
      throw new ProfileValidationError("INVALID_DISPLAY_NAME", 400, "昵称长度必须为 1–64 个字符");
    }

    const rows = await this.db.query<{ id: string }>(
      `UPDATE users
       SET display_name = $2, profile_updated_at = $3
       WHERE id = $1
       RETURNING id`,
      [userId, normalized, Date.now()]
    );
    if (!rows[0]) throw userNotFound();
    return this.getProfile(userId);
  }

  /**
   * 设置或清除头像。非空时传入的是该用户自己登记、kind=avatar、status=ready
   * 的附件 id；对象键由服务端查询得到，客户端永远不需要知道 objectKey。
   */
  public async updateAvatar(userId: string, avatarAttachmentId: string | null): Promise<UserProfile> {
    if (avatarAttachmentId !== null) {
      if (
        typeof avatarAttachmentId !== "string" ||
        !/^att_[A-Za-z0-9]+$/.test(avatarAttachmentId) ||
        avatarAttachmentId.length > 128
      ) {
        throw new ProfileValidationError("INVALID_AVATAR", 400, "头像附件 ID 无效");
      }

      const rows = await this.db.query<{ id: string }>(
        `UPDATE users AS u
         SET avatar_object_key = v.object_key, profile_updated_at = $3
         FROM (
           SELECT object_key FROM cloud_attachments
           WHERE user_id = $1 AND id = $2 AND kind = 'avatar' AND status = 'ready'
         ) AS v
         WHERE u.id = $1
         RETURNING u.id`,
        [userId, avatarAttachmentId, Date.now()]
      );

      if (!rows[0]) {
        // 区分“账号不存在”和“头像不可用”；后者不泄露其他用户的对象是否存在。
        const users = await this.db.query<{ id: string }>("SELECT id FROM users WHERE id = $1", [userId]);
        if (!users[0]) throw userNotFound();
        throw new ProfileValidationError(
          "INVALID_AVATAR",
          400,
          "头像不存在、尚未上传完成或不属于当前用户"
        );
      }
      return this.getProfile(userId);
    }

    const rows = await this.db.query<{ id: string }>(
      `UPDATE users
       SET avatar_object_key = NULL, profile_updated_at = $2
       WHERE id = $1
       RETURNING id`,
      [userId, Date.now()]
    );
    if (!rows[0]) throw userNotFound();
    return this.getProfile(userId);
  }
}
