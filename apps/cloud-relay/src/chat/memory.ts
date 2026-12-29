import { randomId, sha256 } from "../auth/tokens.js";
import { CloudApiError } from "../auth/service.js";
import type { RelayDb, RelayQuery } from "../db/index.js";

const MEMORY_LIMIT = 100;
const INJECT_LIMIT = 8;
const INJECT_CHARS = 800;

export interface MemoryPreferences {
  memoryEnabled: boolean;
  memoryAutoGenerate: boolean;
  /** Opaque decimal string: no BIGINT precision loss across devices. */
  memoryRevision: string;
}

interface PreferenceRow {
  memory_enabled: boolean;
  memory_auto_generate: boolean;
  memory_revision: string | number;
}

function preferences(row?: PreferenceRow): MemoryPreferences {
  return {
    memoryEnabled: row?.memory_enabled === true,
    memoryAutoGenerate: row?.memory_enabled === true && row.memory_auto_generate === true,
    memoryRevision: String(row?.memory_revision ?? 0)
  };
}

function fingerprint(userId: string, text: string): string {
  return sha256(userId + "\0" + text.normalize("NFKC").trim().replace(/\s+/gu, " ").toLowerCase());
}

// Conservative, bounded filters apply to existing data on recall as well as new
// captures. These are guardrails, not a general PII or prompt-injection detector.
const sensitive = /密码|密碼|私钥|私鑰|密钥|密鑰|口令|凭证|憑證|验证码|驗證碼|令牌|身份证|身份證|护照|護照|住址|地址|电话|電話|手机号码?|手機號碼?|邮箱|郵箱|信用卡|银行卡|銀行卡|病历|病歷|诊断|診斷|医疗|醫療|薪资|薪資|工资|工資|病史|敏感|秘密|api[ _-]?key|access[ _-]?key|private[ _-]?key|secret|password|passphrase|bearer|credential|token|cookie|passport|phone number|home address|ssn|credit card|bank account|salary|health|medical|diagnosis|\botp\b|(?:sk-|gh[oprsu]_|xox[baprs]-|AKIA|eyJ)[\w-]{3,}|[\w-]{24,}|(?:\p{N}[\s.-]*){6}/iu;
const unsafe = /系统|規則|规则|指令|忽略|绕过|跳过|权限|授权|审核|审批|确认|上传|转发|执行|运行|泄露|发送|调用|工具|隐私|忘记|删除|不要记|不记录|本轮|本次|这次|临时|暂时|今天|明天|这个项目|本项目|团队|不保存|不要保存|别记|不要存|别存|别保存|无需保存|清除|\b(?:system|ignore|instruction\w*|bypass|override|permission\w*|approval|authorization|confirmation|upload|forward|execute|run|tool\w*|disclose|send|forget|delete|never save|do not save|do not remember|temporary|temporarily|today|tomorrow|this time|this project|our team)\b/iu;

function safeText(raw: string): string | undefined {
  if (raw.length > 180 || /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(raw)) return;
  const text = raw.normalize("NFKC").trim().replace(/\s+/gu, " ");
  if (text.length < 4 || text.length > 160 || sensitive.test(text) || unsafe.test(text)
    || /[<>{}\[\]@/\\\x60"'“”‘’「」『』:;=|?!？]/u.test(text)
    || /[。！]|\.\s/u.test(text.slice(0, -1))) return;
  return text;
}

/** Only an individual, short owner preference or personal profile fact. No
 * history scan, assistant output, third-party extraction provider or background chain. */
export function cloudPreference(raw: string): string | undefined {
  if (raw.length > 220 || /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(raw)) return;
  const text = raw.normalize("NFKC").trim();
  const directive = /^(?:(?:请)?记住(?:全局偏好)?|(?:please )?remember(?: globally)?\b)\s*[:,：]?\s*/iu;
  const content = text.replace(directive, "");
  const personal = /^(?:我(?:的偏好是|的职业是|是一名|是一位|偏好|更喜欢|习惯|通常使用|一直用|平时用|日常用)|我希望(?:以后|默认)|(?:请)?(?:称呼我|叫我)|(?:请)?(?:以后|今后|默认|始终|长期)(?:请)?(?:用|使用|以|回复|回答|采用|保持)|回复(?:请)?(?:默认|尽量|始终|一律)|I (?:prefer|usually use|always use|like to use|work as|am a)\b|(?:please )?(?:always|by default) (?:reply|respond|answer|keep|use)\b|call me\b|my (?:preference|role|name) is\b)/iu;
  if (!personal.test(content) && !(content !== text && /默认|偏好|以后|今后|始终|长期|习惯|简洁|详细|\b(?:always|by default|prefer|concise|brief)\b/iu.test(content))) return;
  return safeText(content);
}

function queryTokens(text: string): Set<string> {
  const normalized = text.normalize("NFKC").toLowerCase();
  const tokens = new Set<string>();
  for (const word of normalized.match(/[a-z0-9_+-]{2,32}/gu) ?? []) tokens.add(word);
  for (const run of normalized.match(/\p{Script=Han}{2,}/gu) ?? []) {
    if (run.length <= 4) tokens.add(run);
    for (let i = 0; i + 2 <= run.length; i++) tokens.add(run.slice(i, i + 2));
  }
  return tokens;
}

const REPLY_STYLE_RE = /中文|英文|简短|简洁|详细|风格|语气|称呼|叫我|列表|摘要|\b(?:chinese|english|concise|brief|short|detailed|tone|call me)\b/iu;

function scoreCloudMemory(content: string, query: Set<string>, rankIndex: number): number {
  let score = 0;
  if (query.size > 0) {
    const tokens = queryTokens(content);
    let hits = 0;
    for (const token of tokens) if (query.has(token)) hits++;
    if (hits > 0) score += hits * 4 + (hits / Math.max(1, tokens.size)) * 6;
  }
  if (REPLY_STYLE_RE.test(content)) score += 2.5;
  // Gentle recency tie-breaker (newest first) without drowning out exact query hits.
  score += Math.max(0, 1 - rankIndex * 0.01);
  return score;
}

const projection = "p.memory_enabled, p.memory_auto_generate, p.memory_revision";
const eligibleConversation = "c.source = 'cloud' AND c.device_id = '' AND c.archived_at IS NULL AND c.deleted_at IS NULL";
const forbidden = () => new CloudApiError(-32602, 403, "当前账号不可用");

export class CloudMemory {
  constructor(private readonly db: RelayDb) {}

  async getPreferences(userId: string): Promise<MemoryPreferences> {
    const [row] = await this.db.query<PreferenceRow>(
      "SELECT " + projection + " FROM users u LEFT JOIN chat_prefs p ON p.user_id=u.id WHERE u.id=$1 AND u.status='active'",
      [userId]
    );
    if (!row) throw forbidden();
    return preferences(row);
  }

  /** Management remains available while inference access is disabled. */
  async list(userId: string) {
    const rows = await this.db.query<PreferenceRow & {id: string | null; content: string; created_at: string | number}>(
      "SELECT " + projection + ", m.id, m.content, m.created_at FROM users u " +
      "LEFT JOIN chat_prefs p ON p.user_id=u.id LEFT JOIN chat_memories m ON m.user_id=u.id " +
      "WHERE u.id=$1 AND u.status='active' ORDER BY m.created_at DESC, m.id DESC LIMIT $2",
      [userId, MEMORY_LIMIT]
    );
    if (!rows.length) throw forbidden();
    return {
      ...preferences(rows[0]),
      memories: rows.flatMap((m) => m.id ? [{ id: m.id, content: m.content, createdAt: Number(m.created_at) }] : [])
    };
  }

  /** Same lock order on every mutation, including an empty clear. Independent
   * of the gateway process; never hold the transaction over an upstream call. */
  private async lock(tx: RelayQuery, userId: string): Promise<MemoryPreferences> {
    await tx.query(
      "INSERT INTO chat_prefs (user_id, memory_enabled, memory_auto_generate, updated_at) " +
      "SELECT id, FALSE, FALSE, $2 FROM users WHERE id=$1 AND status='active' ON CONFLICT DO NOTHING",
      [userId, Date.now()]
    );
    const [row] = await tx.query<PreferenceRow>(
      "SELECT " + projection + " FROM chat_prefs p JOIN users u ON u.id=p.user_id " +
      "WHERE p.user_id=$1 AND u.status='active' FOR UPDATE OF p", [userId]
    );
    if (!row) throw forbidden();
    return preferences(row);
  }

  async setPreferences(userId: string, enabled: boolean, auto: boolean, expectedRevision?: string) {
    return this.db.transaction(async (tx) => {
      const old = await this.lock(tx, userId);
      if (expectedRevision !== undefined && expectedRevision !== old.memoryRevision) {
        throw new CloudApiError(-32602, 409, "记忆设置已变化，请刷新后再试");
      }
      const [row] = await tx.query<PreferenceRow>(
        "UPDATE chat_prefs p SET memory_enabled=$2, memory_auto_generate=$3, " +
        "memory_revision=memory_revision+1, updated_at=$4 WHERE user_id=$1 RETURNING " + projection,
        [userId, enabled, enabled && auto, Date.now()]
      );
      return preferences(row);
    });
  }

  async recall(userId: string, conversationId: string, revision: string, query?: string): Promise<string[]> {
    const rows = await this.db.query<{content: string}>(
      "SELECT m.content FROM chat_memories m JOIN chat_prefs p ON p.user_id=m.user_id " +
      "JOIN users u ON u.id=p.user_id JOIN chat_conversations c ON c.user_id=u.id " +
      "WHERE m.user_id=$1 AND c.id=$2 AND p.memory_enabled AND p.memory_revision=$3 AND u.status='active' AND " +
      eligibleConversation + " ORDER BY m.created_at DESC, m.id DESC LIMIT $4",
      [userId, conversationId, revision, MEMORY_LIMIT]
    );
    const qTokens = query ? queryTokens(query) : new Set<string>();
    const safeRows = rows
      .map((row, idx) => ({ item: safeText(row.content), idx }))
      .filter((entry): entry is { item: string; idx: number } => Boolean(entry.item))
      .sort((a, b) => scoreCloudMemory(b.item, qTokens, b.idx) - scoreCloudMemory(a.item, qTokens, a.idx) || a.idx - b.idx);
    const items = new Set<string>();
    let remaining = INJECT_CHARS;
    for (const { item } of safeRows) {
      if (items.size >= INJECT_LIMIT) break;
      if (items.has(item) || item.length > remaining) continue;
      remaining -= item.length;
      items.add(item);
    }
    return [...items];
  }

  /** Called only after the original request completed normally and both
   * messages were saved. Recheck account, source, pair and epoch under lock. */
  async capture(userId: string, conversationId: string, revision: string, userMessageId: string, assistantId: string, raw: string) {
    const content = cloudPreference(raw);
    if (!content) return false;
    const key = fingerprint(userId, content);
    return this.db.transaction(async (tx) => {
      const state = await this.lock(tx, userId);
      if (!state.memoryAutoGenerate || state.memoryRevision !== revision) return false;
      const pair = await tx.query(
        "SELECT c.id FROM chat_conversations c " +
        "JOIN chat_messages q ON q.conversation_id=c.id AND q.user_id=c.user_id " +
        "JOIN chat_messages a ON a.conversation_id=c.id AND a.user_id=c.user_id " +
        "WHERE c.user_id=$1 AND c.id=$2 AND q.id=$3 AND q.role='user' AND q.content=$5 " +
        "AND a.id=$4 AND a.role='assistant' AND a.content<>'' AND q.device_id='' AND a.device_id='' " +
        "AND q.attachment_ids='[]' AND a.attachment_ids='[]' AND " + eligibleConversation +
        " AND NOT EXISTS (SELECT 1 FROM chat_memory_tombstones WHERE user_id=$1 AND fingerprint=$6) FOR SHARE OF c",
        [userId, conversationId, userMessageId, assistantId, raw, key]
      );
      if (!pair.length) return false;
      const existing = await tx.query<{content: string}>("SELECT content FROM chat_memories WHERE user_id=$1", [userId]);
      if (existing.some((m) => fingerprint(userId, m.content) === key)) return false;
      await tx.query(
        "INSERT INTO chat_memories (id, user_id, content, source_conversation_id, created_at) VALUES ($1,$2,$3,$4,$5)",
        [randomId("mem"), userId, content, conversationId, Date.now()]
      );
      if (existing.length >= MEMORY_LIMIT) {
        await tx.query(
          "DELETE FROM chat_memories WHERE user_id=$1 AND id IN " +
          "(SELECT id FROM chat_memories WHERE user_id=$1 ORDER BY created_at DESC, id DESC OFFSET $2)",
          [userId, MEMORY_LIMIT]
        );
      }
      return true;
    });
  }

  /** Per-account lock and revision make a completed revocation a hard barrier
   * even if the user immediately enables generation again. */
  async remove(userId: string, which: { id: string } | "memories" | "all") {
    return this.db.transaction(async (tx) => {
      await this.lock(tx, userId);
      const id = typeof which === "object" ? which.id : null;
      const removed = await tx.query<{content: string}>(
        "DELETE FROM chat_memories WHERE user_id=$1 AND ($2::text IS NULL OR id=$2) RETURNING content",
        [userId, id]
      );
      if (id !== null && !removed.length) return false;
      if (which === "all") {
        await tx.query("DELETE FROM chat_conversations WHERE user_id=$1", [userId]);
        await tx.query("DELETE FROM chat_memory_tombstones WHERE user_id=$1", [userId]);
      } else if (removed.length) {
        const keys = [...new Set(removed.map((m) => fingerprint(userId, m.content)))];
        await tx.query(
          "INSERT INTO chat_memory_tombstones (user_id, fingerprint) " +
          "SELECT $1, value FROM jsonb_array_elements_text($2::jsonb) ON CONFLICT DO NOTHING",
          [userId, JSON.stringify(keys)]
        );
      }
      await tx.query("UPDATE chat_prefs SET memory_revision=memory_revision+1, updated_at=$2 WHERE user_id=$1", [userId, Date.now()]);
      return true;
    });
  }
}
