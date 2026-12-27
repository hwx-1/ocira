import { createHash } from "node:crypto";
import type {
  CloudAttachmentView,
  CloudConversationSummary,
  CloudHistoryMessage,
  CloudSyncBatchRequest,
  CloudSyncBatchResult,
  CloudTaskDetail,
  CloudTaskEventPage,
  CloudTaskSummary
} from "@myagent/protocol-sdk";
import { applyRevision } from "./revisions.js";
import type { RelayDb, RelayQuery } from "../db/index.js";
import { CloudApiError } from "../auth/service.js";

/**
 * 云端历史写入与读取。
 *
 * 身份边界：会话 = user + device + localId；任务 = user + device + taskId；
 * 消息 = 会话内 messageKey；任务事件 = 任务内 seq。userId 只来自 accessToken。
 */

const MAX_CONVERSATIONS = 20;
const MAX_MESSAGES_PER_BATCH = 1000;
const MAX_TASKS = 100;
const MAX_EVENTS = 2000;

export function deterministicConversationId(userId: string, deviceId: string, localId: string): string {
  return `conv_dev_${createHash("sha256").update(`${userId}\0${deviceId}\0${localId}`).digest("hex").slice(0, 40)}`;
}

function deterministicMessageId(conversationId: string, messageKey: string): string {
  return `msg_dev_${createHash("sha256").update(`${conversationId}\0${messageKey}`).digest("hex").slice(0, 40)}`;
}

function integer(value: unknown, fallback: number, min = 0, max = Number.MAX_SAFE_INTEGER): number {
  const n = typeof value === "number" ? value : Number(value);
  return Number.isFinite(n) ? Math.min(max, Math.max(min, Math.floor(n))) : fallback;
}

function text(value: unknown, max: number, fallback = ""): string {
  if (value === null || value === undefined) return fallback;
  if (typeof value !== "string") throw new CloudApiError(-32602, 400, "同步字段类型错误");
  if (value.length > max) throw new CloudApiError(-32602, 413, `同步文本超过 ${max} 字符`);
  return value;
}

function nullableText(value: unknown, max: number): string | null {
  return value === null || value === undefined ? null : text(value, max);
}

function jsonText(value: unknown, max = 512_000): string {
  let encoded: string;
  try {
    encoded = JSON.stringify(value ?? {});
  } catch {
    throw new CloudApiError(-32602, 400, "同步 JSON 无法序列化");
  }
  if (encoded.length > max) throw new CloudApiError(-32602, 413, "同步 JSON 过大");
  return encoded;
}

const SECRET_KEY = /(api[_-]?key|access[_-]?token|refresh[_-]?token|client[_-]?token|host[_-]?token|private[_-]?key|password|secret|authorization|credential)/i;

/** 纵深防御：即使 Daemon 某处误把配置塞进事件，也不把明显秘密写入云端。 */
export function redactSecrets(value: unknown, depth = 0): unknown {
  if (depth > 12) return "[truncated]";
  if (Array.isArray(value)) return value.map((item) => redactSecrets(item, depth + 1));
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
      out[key] = SECRET_KEY.test(key) ? "[redacted]" : redactSecrets(child, depth + 1);
    }
    return out;
  }
  return value;
}

interface ConversationRow {
  id: string;
  title: string;
  preview: string | null;
  message_count: string | number;
  created_at: string | number;
  updated_at: string | number;
  archived_at: string | number | null;
  device_id: string;
  source: string;
  device_name?: string | null;
}

interface MessageRow {
  id: string;
  role: string;
  content: string;
  model_id: string | null;
  created_at: string | number;
  message_key: string | null;
  attachment_ids: string | null;
}

interface TaskRow {
  task_id: string;
  device_id: string;
  prompt: string;
  title: string | null;
  workspace_path: string;
  workspace_name: string;
  status: string;
  isolation: string;
  branch_name: string | null;
  round: number;
  priority: number;
  expert_id: string | null;
  archived_at: string | number | null;
  local_created_at: string | number;
  local_updated_at: string | number;
  last_conversation_at?: string | number | null;
  synced_at: string | number;
  device_name?: string | null;
}

function num(value: unknown): number {
  return Number(value ?? 0);
}

function parseStringArray(value: unknown): string[] {
  if (Array.isArray(value)) return value.map((item) => String(item)).slice(0, 100);
  if (typeof value === "string") {
    try {
      const parsed = JSON.parse(value) as unknown;
      return Array.isArray(parsed) ? parsed.map((item) => String(item)).slice(0, 100) : [];
    } catch {
      return [];
    }
  }
  return [];
}

export class HistoryService {
  constructor(private readonly db: RelayDb) {}

  public async registerDevice(userId: string, input: CloudSyncBatchRequest, db: RelayQuery = this.db): Promise<void> {
    const installationId = text(input.installationId, 128);
    if (!installationId) throw new CloudApiError(-32602, 400, "installationId 不能为空");
    const now = Date.now();
    await db.query(
      `INSERT INTO cloud_devices (user_id, installation_id, device_name, platform, app_version, last_seen_at, created_at)
       VALUES ($1,$2,$3,$4,$5,$6,$6)
       ON CONFLICT (user_id, installation_id) DO UPDATE SET
         device_name = CASE WHEN EXCLUDED.device_name = '' THEN cloud_devices.device_name ELSE EXCLUDED.device_name END,
         platform = EXCLUDED.platform,
         app_version = EXCLUDED.app_version,
         last_seen_at = EXCLUDED.last_seen_at`,
      [
        userId,
        installationId,
        text(input.deviceName, 128),
        text(input.platform, 64),
        text(input.appVersion, 64),
        now
      ]
    );
  }

  public async syncBatch(userId: string, raw: CloudSyncBatchRequest): Promise<CloudSyncBatchResult> {
    if (!raw || typeof raw !== "object") throw new CloudApiError(-32602, 400, "同步批次为空");
    return this.db.transaction(db => this.writeBatch(db, userId, raw));
  }

  private async writeBatch(db: RelayQuery, userId: string, raw: CloudSyncBatchRequest): Promise<CloudSyncBatchResult> {
    await this.registerDevice(userId, raw, db);
    const deviceId = text(raw.installationId, 128);
    const historyRevision = await applyRevision(db, userId, deviceId, raw,
      localId => deterministicConversationId(userId, deviceId, localId));
    const conversations = Array.isArray(raw.conversations) ? raw.conversations : [];
    const tasks = Array.isArray(raw.tasks) ? raw.tasks : [];
    if (conversations.length > MAX_CONVERSATIONS || tasks.length > MAX_TASKS) {
      throw new CloudApiError(-32602, 413, "同步批次超出会话或任务数量上限");
    }

    let messages = 0;
    let events = 0;
    let tombstones = 0;

    for (const item of raw.conversationDeletes ?? []) {
      const localId = text(item.localId, 160);
      const deletedAt = integer(item.deletedAt, Date.now());
      if (!localId) continue;
      await this.addTombstone(userId, deviceId, "conversation", localId, deletedAt, db);
      const conversationId = deterministicConversationId(userId, deviceId, localId);
      await db.query("DELETE FROM chat_conversations WHERE id = $1 AND user_id = $2", [conversationId, userId]);
      tombstones++;
    }

    for (const conversation of conversations) {
      const localId = text(conversation.localId, 160);
      if (!localId) throw new CloudApiError(-32602, 400, "会话缺少 localId");
      if (await this.isTombstoned(db, userId, deviceId, "conversation", localId)) continue;
      const conversationId = deterministicConversationId(userId, deviceId, localId);
      const createdAt = integer(conversation.createdAt, Date.now());
      const updatedAt = integer(conversation.updatedAt, createdAt);
      const archivedAt = conversation.archivedAt == null ? null : integer(conversation.archivedAt, updatedAt);
      await db.query(
        `INSERT INTO chat_conversations
           (id, user_id, title, created_at, updated_at, device_id, local_id, source, archived_at, last_message_at, updated_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,'desktop',$8,$5,'desktop')
         ON CONFLICT (id) DO UPDATE SET
           title = CASE WHEN EXCLUDED.updated_at >= chat_conversations.updated_at THEN EXCLUDED.title ELSE chat_conversations.title END,
           updated_at = GREATEST(chat_conversations.updated_at, EXCLUDED.updated_at),
           archived_at = CASE WHEN EXCLUDED.updated_at >= chat_conversations.updated_at THEN EXCLUDED.archived_at ELSE chat_conversations.archived_at END,
           last_message_at = GREATEST(COALESCE(chat_conversations.last_message_at, 0), EXCLUDED.last_message_at),
           deleted_at = NULL
         WHERE chat_conversations.user_id = EXCLUDED.user_id`,
        [conversationId, userId, text(conversation.title, 120, "新对话"), createdAt, updatedAt, deviceId, localId, archivedAt]
      );

      const batchMessages = Array.isArray(conversation.messages) ? conversation.messages : [];
      if (batchMessages.length > MAX_MESSAGES_PER_BATCH) {
        throw new CloudApiError(-32602, 413, "单会话消息批次过大");
      }
      for (const message of batchMessages) {
        const messageKey = text(message.messageKey, 160);
        if (!messageKey) throw new CloudApiError(-32602, 400, "消息缺少 messageKey");
        const role = message.role === "assistant" || message.role === "system" ? message.role : "user";
        const content = text(message.content, 200_000);
        const messageCreatedAt = integer(message.createdAt, updatedAt);
        const attachmentIds = (message.attachments ?? []).map((a) => text(a.attachmentId, 128)).filter(Boolean);
        if (attachmentIds.length > 20) throw new CloudApiError(-32602, 413, "单条消息附件过多");
        if (attachmentIds.length > 0) {
          const owned = await db.query<{ id: string }>(
            "SELECT id FROM cloud_attachments WHERE user_id = $1 AND id = ANY($2::text[]) AND status = 'ready'",
            [userId, attachmentIds]
          );
          if (owned.length !== new Set(attachmentIds).size) {
            throw new CloudApiError(-32602, 400, "消息包含未上传或不属于当前用户的附件");
          }
        }
        await db.query(
          `INSERT INTO chat_messages
             (id, conversation_id, user_id, role, content, model_id, created_at, device_id, message_key, attachment_ids)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
           ON CONFLICT (conversation_id, message_key) WHERE message_key IS NOT NULL DO UPDATE SET
             content = CASE WHEN chat_messages.content = '' THEN EXCLUDED.content ELSE chat_messages.content END,
             -- 附件按累积列表覆盖；仅当本次带来非空附件时才更新，避免重试批次把已同步图片清空。
             attachment_ids = CASE WHEN EXCLUDED.attachment_ids <> '[]' THEN EXCLUDED.attachment_ids ELSE chat_messages.attachment_ids END`,
          [
            deterministicMessageId(conversationId, messageKey),
            conversationId,
            userId,
            role,
            content,
            nullableText(message.modelId, 160),
            messageCreatedAt,
            deviceId,
            messageKey,
            JSON.stringify(attachmentIds)
          ]
        );
        if (attachmentIds.length > 0) {
          await db.query(
            `UPDATE cloud_attachments SET conversation_id = $3, message_key = $4, updated_at = $5
             WHERE user_id = $1 AND id = ANY($2::text[])`,
            [userId, attachmentIds, conversationId, messageKey, Date.now()]
          );
        }
        messages++;
      }
    }

    for (const item of raw.taskDeletes ?? []) {
      const taskId = text(item.localId, 160);
      if (!taskId) continue;
      await this.addTombstone(userId, deviceId, "task", taskId, integer(item.deletedAt, Date.now()), db);
      // The historical child tables predate the task FK. Never leave readable
      // orphan events, even when a stale batch only contains child rows.
      for (const table of ["cloud_task_events", "cloud_task_rounds", "cloud_task_followups", "cloud_task_approvals", "cloud_tasks"]) {
        await db.query(`DELETE FROM ${table} WHERE user_id=$1 AND device_id=$2 AND task_id=$3`, [userId, deviceId, taskId]);
      }
      tombstones++;
    }

    for (const task of tasks) {
      const taskId = text(task.taskId, 160);
      if (!taskId) throw new CloudApiError(-32602, 400, "任务缺少 taskId");
      if (await this.isTombstoned(db, userId, deviceId, "task", taskId)) continue;
      const now = Date.now();
      await db.query(
        `INSERT INTO cloud_tasks (
           user_id, device_id, task_id, prompt, title, workspace_path, workspace_name, status, isolation,
           worktree_path, branch_name, base_ref, worktree_state, round, priority, claimed_by, parent_task_id,
           claim_mode, expert_id, group_id, bot_id, worker_id, attachment_ids, extra_roots,
           require_plan_approval, archived_at, local_created_at, local_updated_at, synced_at, last_conversation_at
         ) VALUES (
           $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25,$26,$27,$28,$29,$30
         )
         ON CONFLICT (user_id, device_id, task_id) DO UPDATE SET
           prompt = EXCLUDED.prompt, title = EXCLUDED.title, workspace_path = EXCLUDED.workspace_path,
           workspace_name = EXCLUDED.workspace_name, status = EXCLUDED.status, isolation = EXCLUDED.isolation,
           worktree_path = EXCLUDED.worktree_path, branch_name = EXCLUDED.branch_name, base_ref = EXCLUDED.base_ref,
           worktree_state = EXCLUDED.worktree_state, round = EXCLUDED.round, priority = EXCLUDED.priority,
           claimed_by = EXCLUDED.claimed_by, parent_task_id = EXCLUDED.parent_task_id, claim_mode = EXCLUDED.claim_mode,
           expert_id = EXCLUDED.expert_id, group_id = EXCLUDED.group_id, bot_id = EXCLUDED.bot_id,
           worker_id = EXCLUDED.worker_id, attachment_ids = EXCLUDED.attachment_ids, extra_roots = EXCLUDED.extra_roots,
           require_plan_approval = EXCLUDED.require_plan_approval, archived_at = EXCLUDED.archived_at,
           local_updated_at = GREATEST(cloud_tasks.local_updated_at, EXCLUDED.local_updated_at), synced_at = EXCLUDED.synced_at,
           last_conversation_at = GREATEST(cloud_tasks.last_conversation_at, EXCLUDED.last_conversation_at)`,
        [
          userId,
          deviceId,
          taskId,
          text(task.prompt, 100_000),
          nullableText(task.title, 160),
          text(task.workspacePath, 1000),
          text(task.workspacePath, 1000).split(/[\\/]/).filter(Boolean).pop() ?? "",
          text(task.status, 32),
          text(task.isolation, 32, "local"),
          nullableText(task.worktreePath, 1000),
          nullableText(task.branchName, 200),
          nullableText(task.baseRef, 200),
          nullableText(task.worktreeState, 32),
          integer(task.round, 0),
          integer(task.priority, 0),
          nullableText(task.claimedBy, 160),
          nullableText(task.parentTaskId, 160),
          text(task.claimMode, 32, "auto"),
          nullableText(task.expertId, 160),
          nullableText(task.groupId, 160),
          nullableText(task.botId, 160),
          nullableText(task.workerId, 160),
          JSON.stringify((task.attachmentIds ?? []).slice(0, 100)),
          JSON.stringify((task.extraRoots ?? []).slice(0, 100)),
          task.requirePlanApproval === true,
          task.archivedAt == null ? null : integer(task.archivedAt, now),
          integer(task.createdAt, now),
          integer(task.updatedAt, now),
          now,
          task.lastConversationAt == null ? null : integer(task.lastConversationAt, 0) || null
        ]
      );
    }

    for (const group of raw.taskRounds ?? []) {
      const taskId = text(group.taskId, 160);
      if (!taskId || await this.isTombstoned(db, userId, deviceId, "task", taskId)) continue;
      for (const round of group.rounds ?? []) {
        const roundNumber = integer(round.round, 1, 1, 1_000_000);
        await db.query(
          `INSERT INTO cloud_task_rounds (user_id, device_id, task_id, round, execution, created_at)
           VALUES ($1,$2,$3,$4,$5,$6)
           ON CONFLICT (user_id, device_id, task_id, round) DO UPDATE SET execution = EXCLUDED.execution`,
          [userId, deviceId, taskId, roundNumber, jsonText(redactSecrets(round.execution)), integer(round.createdAt, Date.now())]
        );
      }
    }

    for (const group of raw.taskFollowUps ?? []) {
      const taskId = text(group.taskId, 160);
      if (!taskId || await this.isTombstoned(db, userId, deviceId, "task", taskId)) continue;
      for (const item of group.items ?? []) {
        const localId = text(item.localId, 160);
        if (!localId) continue;
        await db.query(
          `INSERT INTO cloud_task_followups
             (user_id, device_id, task_id, local_id, prompt, expert_id, attachment_ids, model_choice, created_at)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
           ON CONFLICT (user_id, device_id, task_id, local_id) DO UPDATE SET prompt = EXCLUDED.prompt`,
          [
            userId,
            deviceId,
            taskId,
            localId,
            text(item.prompt, 100_000),
            nullableText(item.expertId, 160),
            JSON.stringify((item.attachmentIds ?? []).slice(0, 100)),
            item.modelChoice === undefined ? null : jsonText(item.modelChoice, 100_000),
            integer(item.createdAt, Date.now())
          ]
        );
      }
    }

    for (const group of raw.taskApprovals ?? []) {
      const taskId = text(group.taskId, 160);
      if (!taskId || await this.isTombstoned(db, userId, deviceId, "task", taskId)) continue;
      for (const item of group.items ?? []) {
        const approvalId = text(item.id, 160);
        if (!approvalId) continue;
        await db.query(
          `INSERT INTO cloud_task_approvals
             (user_id, device_id, task_id, approval_id, action_type, summary, payload, status, resolved_by, created_at, resolved_at)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
           ON CONFLICT (user_id, device_id, approval_id) DO UPDATE SET
             status = EXCLUDED.status, resolved_by = EXCLUDED.resolved_by, resolved_at = EXCLUDED.resolved_at,
             payload = EXCLUDED.payload`,
          [
            userId,
            deviceId,
            taskId,
            approvalId,
            text(item.actionType, 80),
            text(item.summary, 2000),
            jsonText(redactSecrets(item.payload)),
            text(item.status, 32),
            nullableText(item.resolvedBy, 160),
            integer(item.createdAt, Date.now()),
            item.resolvedAt == null ? null : integer(item.resolvedAt, Date.now())
          ]
        );
      }
    }

    for (const group of raw.taskEvents ?? []) {
      const taskId = text(group.taskId, 160);
      if (!taskId || await this.isTombstoned(db, userId, deviceId, "task", taskId)) continue;
      if ((group.events ?? []).length > MAX_EVENTS) throw new CloudApiError(-32602, 413, "任务事件批次过大");
      for (const item of group.events ?? []) {
        const seq = integer(item.seq, 0, 1);
        if (!seq) continue;
        await db.query(
          `INSERT INTO cloud_task_events (user_id, device_id, task_id, seq, event_json, local_created_at, synced_at)
           VALUES ($1,$2,$3,$4,$5,$6,$7)
           ON CONFLICT (user_id, device_id, task_id, seq) DO NOTHING`,
          [
            userId,
            deviceId,
            taskId,
            seq,
            jsonText(redactSecrets(item.event)),
            integer(item.createdAt, Date.now()),
            Date.now()
          ]
        );
        events++;
      }
    }

    return {
      accepted: true, historyRevision,
      serverTime: Date.now(),
      conversations: conversations.length,
      messages,
      tasks: tasks.length,
      events,
      tombstones
    };
  }

  private async addTombstone(userId: string, deviceId: string, entityType: string, localId: string, deletedAt: number, db: RelayQuery = this.db) {
    await db.query(
      `INSERT INTO cloud_sync_tombstones (user_id, device_id, entity_type, local_id, deleted_at)
       VALUES ($1,$2,$3,$4,$5)
       ON CONFLICT (user_id, device_id, entity_type, local_id) DO UPDATE SET deleted_at = GREATEST(cloud_sync_tombstones.deleted_at, EXCLUDED.deleted_at)`,
      [userId, deviceId, entityType, localId, deletedAt]
    );
  }

  private async isTombstoned(db: RelayQuery, userId: string, deviceId: string, entityType: string, localId: string): Promise<boolean> {
    const rows = await db.query<{ local_id: string }>(
      `SELECT local_id FROM cloud_sync_tombstones
       WHERE user_id = $1 AND device_id = $2 AND entity_type = $3 AND local_id = $4`,
      [userId, deviceId, entityType, localId]
    );
    return rows.length > 0;
  }

  public async listConversations(
    userId: string,
    options: { limit?: number; archived?: boolean; cursor?: string | null } = {}
  ): Promise<{ conversations: CloudConversationSummary[]; hasMore: boolean; nextCursor: string | null }> {
    const limit = Math.min(Math.max(options.limit ?? 50, 1), 100);
    const archived = options.archived === true;
    const cursor = options.cursor ? num(Buffer.from(options.cursor, "base64url").toString("utf8")) : null;
    const rows = await this.db.query<ConversationRow>(
      `SELECT c.id, c.title, c.created_at, c.updated_at, c.archived_at, c.device_id, c.source,
              d.device_name,
              COUNT(m.id) AS message_count,
              (SELECT content FROM chat_messages p WHERE p.conversation_id = c.id ORDER BY p.created_at DESC, p.id DESC LIMIT 1) AS preview
       FROM chat_conversations c
       LEFT JOIN chat_messages m ON m.conversation_id = c.id
       LEFT JOIN cloud_devices d ON d.user_id = c.user_id AND d.installation_id = c.device_id
       WHERE c.user_id = $1 AND c.deleted_at IS NULL
         AND (($3::boolean = FALSE AND c.archived_at IS NULL)
              OR ($3::boolean = TRUE AND c.archived_at IS NOT NULL))
         AND ($4::bigint IS NULL OR c.updated_at < $4)
       GROUP BY c.id, d.device_name
       ORDER BY c.updated_at DESC, c.id DESC
       LIMIT $2`,
      [userId, limit + 1, archived, cursor]
    );
    const hasMore = rows.length > limit;
    const page = rows.slice(0, limit);
    const last = page[page.length - 1];
    return {
      conversations: page.map((row) => ({
        id: row.id,
        title: row.title,
        preview: (row.preview ?? "").replace(/\s+/g, " ").slice(0, 80),
        messageCount: num(row.message_count),
        createdAt: num(row.created_at),
        updatedAt: num(row.updated_at),
        archivedAt: row.archived_at == null ? null : num(row.archived_at),
        deviceId: row.device_id || undefined,
        deviceName: row.device_name || undefined,
        source: row.source,
        hasMore,
        nextCursor: hasMore && last ? Buffer.from(String(num(last.updated_at))).toString("base64url") : null
      })),
      hasMore,
      nextCursor: hasMore && last ? Buffer.from(String(num(last.updated_at))).toString("base64url") : null
    };
  }

  public async listTasks(
    userId: string,
    options: { limit?: number; archived?: boolean; deviceId?: string; cursor?: string | null } = {}
  ): Promise<{ tasks: CloudTaskSummary[]; hasMore: boolean; nextCursor: string | null }> {
    const limit = Math.min(Math.max(options.limit ?? 50, 1), 100);
    const archived = options.archived === true;
    const cursor = options.cursor ? num(Buffer.from(options.cursor, "base64url").toString("utf8")) : null;
    const rows = await this.db.query<TaskRow>(
      `SELECT t.*, d.device_name
       FROM cloud_tasks t LEFT JOIN cloud_devices d ON d.user_id = t.user_id AND d.installation_id = t.device_id
       WHERE t.user_id = $1 AND t.deleted_at IS NULL
         AND ($3::text IS NULL OR t.device_id = $3)
         AND (($4::boolean = FALSE AND t.archived_at IS NULL)
              OR ($4::boolean = TRUE AND t.archived_at IS NOT NULL))
         AND ($5::bigint IS NULL OR t.local_created_at < $5)
       ORDER BY t.local_created_at DESC, t.task_id DESC
       LIMIT $2`,
      [userId, limit + 1, options.deviceId ?? null, archived, cursor]
    );
    const hasMore = rows.length > limit;
    const page = rows.slice(0, limit);
    const last = page[page.length - 1];
    return {
      tasks: page.map((row) => ({
        id: row.task_id,
        deviceId: row.device_id,
        deviceName: row.device_name || undefined,
        prompt: row.prompt,
        title: row.title,
        workspacePath: row.workspace_path,
        workspaceName: row.workspace_name,
        status: row.status,
        isolation: row.isolation,
        branchName: row.branch_name,
        round: row.round,
        priority: row.priority,
        expertId: row.expert_id,
        archivedAt: row.archived_at == null ? null : num(row.archived_at),
        createdAt: num(row.local_created_at),
        updatedAt: num(row.local_updated_at),
        lastConversationAt: row.last_conversation_at == null ? undefined : num(row.last_conversation_at),
        syncedAt: num(row.synced_at)
      })),
      hasMore,
      nextCursor: hasMore && last ? Buffer.from(String(num(last.local_created_at))).toString("base64url") : null
    };
  }

  public async getTask(userId: string, deviceId: string, taskId: string): Promise<CloudTaskDetail> {
    return this.db.transaction(async db => {
      await db.query("SELECT history_revision FROM cloud_devices WHERE user_id=$1 AND installation_id=$2 FOR SHARE", [userId, deviceId]);
      return this.readTask(db, userId, deviceId, taskId);
    });
  }

  private async readTask(db: RelayQuery, userId: string, deviceId: string, taskId: string): Promise<CloudTaskDetail> {
    const rows = await db.query<TaskRow>(
      `SELECT t.*, d.device_name FROM cloud_tasks t
       LEFT JOIN cloud_devices d ON d.user_id = t.user_id AND d.installation_id = t.device_id
       WHERE t.user_id = $1 AND t.device_id = $2 AND t.task_id = $3 AND t.deleted_at IS NULL`,
      [userId, deviceId, taskId]
    );
    const row = rows[0];
    if (!row) throw new CloudApiError(-32602, 404, "云端任务不存在");
    const [rounds, followUps, approvals] = await Promise.all([
      db.query<{ round: number; execution: string; created_at: string | number }>(
        `SELECT round, execution, created_at FROM cloud_task_rounds
         WHERE user_id=$1 AND device_id=$2 AND task_id=$3 ORDER BY round ASC`,
        [userId, deviceId, taskId]
      ),
      db.query<{ local_id: string; prompt: string; expert_id: string | null; attachment_ids: string; model_choice: string | null; created_at: string | number }>(
        `SELECT * FROM cloud_task_followups WHERE user_id=$1 AND device_id=$2 AND task_id=$3 ORDER BY created_at ASC, local_id ASC`,
        [userId, deviceId, taskId]
      ),
      db.query<{ approval_id: string; action_type: string; summary: string; payload: string; status: string; resolved_by: string | null; created_at: string | number; resolved_at: string | null }>(
        `SELECT * FROM cloud_task_approvals WHERE user_id=$1 AND device_id=$2 AND task_id=$3 AND hidden_at IS NULL ORDER BY created_at ASC`,
        [userId, deviceId, taskId]
      )
    ]);
    return {
      task: {
        id: row.task_id,
        deviceId: row.device_id,
        deviceName: row.device_name || undefined,
        prompt: row.prompt,
        title: row.title,
        workspacePath: row.workspace_path,
        workspaceName: row.workspace_name,
        status: row.status,
        isolation: row.isolation,
        branchName: row.branch_name,
        round: row.round,
        priority: row.priority,
        expertId: row.expert_id,
        archivedAt: row.archived_at == null ? null : num(row.archived_at),
        createdAt: num(row.local_created_at),
        updatedAt: num(row.local_updated_at),
        lastConversationAt: row.last_conversation_at == null ? undefined : num(row.last_conversation_at),
        syncedAt: num(row.synced_at)
      },
      rounds: rounds.map((r) => ({ round: r.round, execution: JSON.parse(r.execution) as Record<string, unknown>, createdAt: num(r.created_at) })),
      followUps: followUps.map((f) => ({
        id: f.local_id,
        prompt: f.prompt,
        expertId: f.expert_id,
        attachmentIds: parseStringArray(f.attachment_ids),
        modelChoice: f.model_choice ? JSON.parse(f.model_choice) : null,
        createdAt: num(f.created_at)
      })),
      approvals: approvals.map((a) => ({
        id: a.approval_id,
        actionType: a.action_type,
        summary: a.summary,
        payload: JSON.parse(a.payload) as Record<string, unknown>,
        status: a.status,
        resolvedBy: a.resolved_by,
        createdAt: num(a.created_at),
        resolvedAt: a.resolved_at == null ? null : num(a.resolved_at)
      }))
    };
  }

  public async getTaskEvents(
    userId: string,
    deviceId: string,
    taskId: string,
    options: { beforeSeq?: number; sinceSeq?: number; limit?: number } = {}
  ): Promise<CloudTaskEventPage> {
    const [device] = await this.db.query<{ history_revision: string }>(
      "SELECT history_revision FROM cloud_devices WHERE user_id=$1 AND installation_id=$2", [userId, deviceId]);
    const historyRevision = Number(device?.history_revision ?? 0);
    const limit = Math.min(Math.max(options.limit ?? 200, 1), 500);
    if (options.sinceSeq && options.sinceSeq > 0) {
      const rows = await this.db.query<{ seq: string | number; event_json: string; local_created_at: string | number }>(
        `SELECT seq, event_json, local_created_at FROM cloud_task_events
         WHERE user_id=$1 AND device_id=$2 AND task_id=$3 AND seq > $4 ORDER BY seq ASC LIMIT $5`,
        [userId, deviceId, taskId, options.sinceSeq, limit]
      );
      return {
        historyRevision,
        events: rows.map((r) => ({ seq: num(r.seq), taskId, event: JSON.parse(r.event_json), createdAt: num(r.local_created_at) })),
        hasMore: rows.length === limit,
        nextBeforeSeq: null,
        lastSeq: rows.length ? num(rows[rows.length - 1].seq) : options.sinceSeq
      };
    }
    const before = options.beforeSeq && options.beforeSeq > 0 ? options.beforeSeq : Number.MAX_SAFE_INTEGER;
    const rows = await this.db.query<{ seq: string | number; event_json: string; local_created_at: string | number }>(
      `SELECT seq, event_json, local_created_at FROM (
         SELECT seq, event_json, local_created_at FROM cloud_task_events
         WHERE user_id=$1 AND device_id=$2 AND task_id=$3 AND seq < $4
         ORDER BY seq DESC LIMIT $5
       ) page ORDER BY seq ASC`,
      [userId, deviceId, taskId, before, limit + 1]
    );
    const hasMore = rows.length > limit;
    const page = hasMore ? rows.slice(1) : rows;
    return {
      historyRevision,
      events: page.map((r) => ({ seq: num(r.seq), taskId, event: JSON.parse(r.event_json), createdAt: num(r.local_created_at) })),
      hasMore,
      nextBeforeSeq: hasMore && page[0] ? num(page[0].seq) : null,
      lastSeq: page.length ? num(page[page.length - 1].seq) : null
    };
  }

  public async updateConversation(
    userId: string,
    conversationId: string,
    patch: { title?: unknown; archived?: unknown }
  ): Promise<void> {
    const owned = await this.db.query<{ title: string; archived_at: string | number | null }>(
      "SELECT title, archived_at FROM chat_conversations WHERE id=$1 AND user_id=$2 AND deleted_at IS NULL",
      [conversationId, userId]
    );
    if (!owned[0]) throw new CloudApiError(-32602, 404, "会话不存在或已删除");
    const title = patch.title === undefined ? owned[0].title : text(patch.title, 120).trim();
    if (!title) throw new CloudApiError(-32602, 400, "会话标题不能为空");
    // 未传 archived 时保留原归档状态，避免“只改标题却把会话取消归档”。
    const archived =
      patch.archived === undefined
        ? owned[0].archived_at == null
          ? null
          : num(owned[0].archived_at)
        : patch.archived === true
          ? Date.now()
          : null;
    await this.db.query(
      `UPDATE chat_conversations SET title=$3, archived_at=$4, updated_at=$5 WHERE id=$1 AND user_id=$2`,
      [conversationId, userId, title, archived, Date.now()]
    );
  }

  public async deleteConversation(userId: string, conversationId: string): Promise<{ deleted: true }> {
    const rows = await this.db.query<{ device_id: string; local_id: string | null }>(
      "SELECT device_id, local_id FROM chat_conversations WHERE id=$1 AND user_id=$2",
      [conversationId, userId]
    );
    const row = rows[0];
    if (!row) throw new CloudApiError(-32602, 404, "会话不存在或已删除");
    if (row.device_id && row.local_id) {
      await this.addTombstone(userId, row.device_id, "conversation", row.local_id, Date.now());
    }
    await this.db.query("DELETE FROM chat_conversations WHERE id=$1 AND user_id=$2", [conversationId, userId]);
    return { deleted: true };
  }

  public async listMessagePage(
    userId: string,
    conversationId: string,
    options: { before?: string | null; limit?: number } = {}
  ): Promise<{ historyRevision: number; messages: CloudHistoryMessage[]; hasMore: boolean; nextCursor: string | null }> {
    const limit = Math.min(Math.max(options.limit ?? 100, 1), 500);
    let beforeCreatedAt: number | null = null;
    let beforeId = "";
    if (options.before) {
      try {
        const parsed = JSON.parse(Buffer.from(options.before, "base64url").toString("utf8")) as { t?: number; id?: string };
        beforeCreatedAt = typeof parsed.t === "number" ? parsed.t : null;
        beforeId = typeof parsed.id === "string" ? parsed.id : "";
      } catch {
        throw new CloudApiError(-32602, 400, "分页游标无效");
      }
    }
    const [device] = await this.db.query<{ history_revision: string }>(
      `SELECT d.history_revision FROM chat_conversations c JOIN cloud_devices d
        ON d.user_id=c.user_id AND d.installation_id=c.device_id WHERE c.user_id=$1 AND c.id=$2`, [userId, conversationId]);
    const rows = await this.db.query<MessageRow>(
      `SELECT id, role, content, model_id, created_at, message_key, attachment_ids FROM chat_messages
       WHERE conversation_id = $1 AND user_id = $2
         AND ($3::bigint IS NULL OR created_at < $3 OR (created_at = $3 AND id < $4))
       ORDER BY created_at DESC, id DESC LIMIT $5`,
      [conversationId, userId, beforeCreatedAt, beforeId, limit + 1]
    );
    const hasMore = rows.length > limit;
    const page = rows.slice(0, limit).reverse();
    const oldest = page[0];
    const nextCursor = hasMore && oldest
      ? Buffer.from(JSON.stringify({ t: num(oldest.created_at), id: oldest.id })).toString("base64url")
      : null;
    return {
      historyRevision: Number(device?.history_revision ?? 0),
      messages: page.map((row) => ({
        id: row.id,
        role: row.role === "assistant" || row.role === "system" ? row.role : "user",
        content: row.content,
        modelId: row.model_id,
        createdAt: num(row.created_at),
        messageKey: row.message_key,
        attachments: parseStringArray(row.attachment_ids).map((id) => ({ id, name: "", mimeType: "", size: 0, createdAt: 0 }))
      })),
      hasMore,
      nextCursor
    };
  }
}
