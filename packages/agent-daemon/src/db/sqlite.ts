import type Database from "better-sqlite3";
import { createHash, randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import path from "node:path";
import type { RunTaskContract, ProjectConversation, ProjectConversationSnapshot, ProjectConversationSummary, ProjectConversationMessage,
  ProjectConversationImportResult, ProjectMemoryProvenance, MemorySummaryInsight } from "@myagent/protocol-sdk";
import type { GroupBoardProposal, GroupBoardTaskView, GroupBoardTaskProgress, GroupBoardTaskStatus, GroupSendResult } from "@myagent/protocol-sdk";
export type { GroupBoardTaskStatus, GroupBoardTaskProgress } from "@myagent/protocol-sdk";
import type { NamedAgentRun, ReasoningEffort, BotApprovalMode, BotRunStatus, BotTriggerType, BotWebhookFilter, ChatSessionInfo, TaskModelChoice } from "@myagent/protocol-sdk";
import { formatMemorySummaryInsight, isMemorySummaryInsight, memorySummaryFactText, MEMORY_SUMMARY_CHOICES, MEMORY_SUMMARY_INCIDENTS, MEMORY_SUMMARY_RATIONALES, MEMORY_SUMMARY_REASONS } from "@myagent/protocol-sdk";
import { daemonConfig } from "../config.js";
import type { TaskTurnIntent } from "../orchestrator/prompt-intent.js";
import { wasLegacyDefault } from "../system/bot-identity.js";
import type { TaskModelSelection } from "../orchestrator/dag-engine.js";
import { PluginRegistryStore } from "../plugin-registry/store.js";
import { createPluginMigrationBackup } from "../plugin-registry/backup.js";
import {
  MAX_PROJECT_MEMORY_RULES, MEMORY_PROJECT_RULE_KEY, MEMORY_REPLY_KEY, MEMORY_SEARCH_BUCKET, memoryIndexKeys, memorySearchQuery
} from "../system/memory-search.js";

const nodeRequire = createRequire(import.meta.url);

// Bun 单文件编译（bun build --compile）产物中，better-sqlite3 的原生 bindings
// 无法在 /$bunfs/ 虚拟路径下解析模块根目录，构造时直接崩溃。
// 因此 Bun 运行时改用内置 bun:sqlite，并补齐本文件用到的 better-sqlite3 API
// （exec / pragma / prepare().run/get/all / transaction）的最小兼容层；
// Node/tsx 开发环境仍走 better-sqlite3，行为不变。
function openDatabase(dbPath: string): Database.Database {
  if (process.versions.bun) {
    const { Database: BunDatabase } = nodeRequire("bun:sqlite");
    const raw = new BunDatabase(dbPath);
    // better-sqlite3 不允许绑定 undefined，调用方均以 null 表达空值；
    // bun:sqlite 遇 undefined 会抛错，这里统一归一化，保持两侧语义一致。
    const normalizeArgs = (args: unknown[]) => args.map((a) => (a === undefined ? null : a));
    const adapter = {
      exec: (sql: string) => raw.exec(sql),
      pragma: (source: string) => raw.query(`PRAGMA ${source}`).all(),
      prepare: (sql: string) => {
        const stmt = raw.prepare(sql);
        return {
          run: (...args: unknown[]) => stmt.run(...normalizeArgs(args)),
          // better-sqlite3 无结果时返回 undefined，bun:sqlite 返回 null，对齐前者
          get: (...args: unknown[]) => stmt.get(...normalizeArgs(args)) ?? undefined,
          all: (...args: unknown[]) => stmt.all(...normalizeArgs(args)),
          iterate: (...args: unknown[]) => stmt.iterate(...normalizeArgs(args))
        };
      },
      transaction: (fn: (...args: unknown[]) => unknown) => raw.transaction(fn),
      close: () => raw.close()
    };
    return adapter as unknown as Database.Database;
  }
  const BetterSqlite3 = nodeRequire("better-sqlite3");
  return new BetterSqlite3(dbPath);
}

export interface UsageLogInput {
  traceId: string;
  expertId: string;
  logicalModelId: string;
  endpointId: string;
  inputTokens: number;
  cachedInputTokens?: number;
  outputTokens: number;
  latencyMs: number;
  isSuccess: boolean;
}

interface NewChatMessage {
  role: "user" | "assistant";
  content: string;
  images?: string[];
  attachmentIds?: string[];
  artifactIds?: string[];
  taskId?: string;
}

type ChatSessionRow = Omit<ChatSessionInfo, "messageCount" | "botId"> & {
  groupId: string | null;
  botId: string | null;
  projectPath: string | null;
  archivedAt: number | null;
};

type ChatMessageRow = Omit<NewChatMessage, "images" | "taskId" | "attachmentIds" | "artifactIds"> & {
  id: number;
  sessionId: string;
  images: string | null;
  attachmentIds: string | null;
  artifactIds: string | null;
  taskId: string | null;
  createdAt: number;
};

/** 用量来源（用量分析「按入口」）：由 traceId 前缀推断，避免在每个调用点手写 */
export function usageSourceOf(traceId: string): "task" | "chat" | "git" | "vision" | "memory" | "other" {
  if (traceId.startsWith("task_")) return "task";
  if (traceId.startsWith("chat_")) return "chat";
  if (traceId.startsWith("git-")) return "git";
  if (traceId.startsWith("vision_")) return "vision";
  if (traceId.startsWith("memory-")) return "memory";
  return "other";
}

export interface PersistedEndpointRow {
  endpoint_id: string;
  logical_model_id: string;
  provider_type: "anthropic" | "openai-compatible" | "google" | "azure" | "bedrock" | "local-cli" | "official-cloud";
  base_url: string | null;
  actual_model_name: string;
  api_key: string;
  weight: number;
  enabled: number;
  extra_config: string | null;
  created_at: number;
}

export interface PersistedLogicalModelRow {
  id: string;
  display_name: string;
  capabilities: string;
  context_window: number;
  fallback_ids: string;
  created_at: number;
}

export interface TaskRoundExecution {
  prompt: string;
  /** Daemon-only provenance for resuming a question from the same desktop owner. Never an approval. */
  desktopOwner?: string;
  /** Clean user input for this round (without injected memory/directives/history). */
  rawPrompt?: string;
  /** Daemon-owned public message boundary, never derived from model output. */
  groupBeforeMessageId?: number;
  groupBoardMode?: boolean;
  disableDocumentOutput?: boolean;
  /** Persist the decision made before mixing in memory and history, including across queue recovery. */
  turnIntent?: TaskTurnIntent;
  expertId?: string;
  attachmentIds: string[];
  modelChoice?: TaskModelChoice;
  modelSelection?: TaskModelSelection;
}

export interface TaskTranscriptEntry {
  id: number;
  taskId: string;
  round: number;
  role: "user" | "assistant";
  content: string;
  toolSummary?: string | null;
  status?: string | null;
  createdAt: number;
}

/** 每轮视觉模型产出的图片分析：持久化后供后续轮次继续引用 */
export interface TaskVisionEntry {
  round: number;
  summary: string;
  attachmentIds: string[];
}

/** 执行中追问的排队记录（本轮结束后按入队顺序自动续跑） */
export interface QueuedFollowUp {
  /** Internal only. Do not expose expanded prompts in user messages or queue RPCs. */
  context?: Pick<TaskRoundExecution, "desktopOwner"> & { botPrompt?: string; skillPrompt?: string; disableDocumentOutput?: boolean; modelSelection?: TaskModelSelection;
    /** Local desktop only. Not derived from prompts or from client-supplied options. */
    guidanceOwner?: string };
  id: number;
  taskId: string;
  prompt: string;
  expertId?: string;
  attachmentIds: string[];
  modelChoice?: TaskModelChoice;
  createdAt: number;
}

interface FollowUpRow {
  prompt_context: string | null;
  id: number;
  task_id: string;
  prompt: string;
  expert_id: string | null;
  attachment_ids: string;
  model_choice: string | null;
  created_at: number;
}

// The first page and history pruning use the same definition of unresolved work.
const BOT_RUN_PRIORITY = `CASE
  WHEN status IN ('waiting_input','waiting_approval') THEN 0
  WHEN status IN ('running','queued') THEN 1
  WHEN status='completed' AND EXISTS (
    SELECT 1 FROM bot_run_receipts r
    JOIN task_checkpoints c ON c.attempt_id=r.attempt_id
    JOIN tasks t ON t.id=c.task_id AND t.round=c.round
    WHERE r.run_id=bot_runs.id AND r.decision IS NULL AND t.status='completed'
      AND t.id=bot_runs.task_id AND t.bot_id=bot_runs.bot_id
      AND NOT EXISTS (SELECT 1 FROM github_check_sources g WHERE g.run_id=r.run_id AND g.superseded=1)
  ) THEN 2 ELSE 3 END`;

export class DaemonDatabase {
  public db: Database.Database;

  constructor(dbPath: string) {
    this.db = openDatabase(dbPath);
    try {
      const pluginTable = this.db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='plugin_v2_records'").get();
      if (!pluginTable) {
        const backup = createPluginMigrationBackup({ dbPath, homeDir: daemonConfig.homeDir });
        if (backup) console.log("[Plugins] 首次迁移前已备份数据库");
      }
      // Changing journal mode writes to the source DB. A failed backup must
      // leave even a legacy rollback-journal database untouched.
      this.db.pragma("journal_mode = WAL");
      this.initSchema();
    } catch (error) {
      try { this.db.close(); } catch { /* preserve the migration error */ }
      throw error;
    }
  }

  private initSchema() {
    // 所有 CREATE/ALTER/回填与 plugin_v2 建表在同一事务内：任一步失败都回到旧 schema。
    // 注意：VACUUM、PRAGMA journal_mode 等事务外操作不得放入 initSchemaInTransaction。
    this.db.transaction(() => this.initSchemaInTransaction())();
  }

  private initSchemaInTransaction() {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS sessions (
        id TEXT PRIMARY KEY,
        workspace_path TEXT NOT NULL,
        title TEXT,
        created_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS dag_nodes (
        id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL,
        expert_id TEXT NOT NULL,
        status TEXT NOT NULL,
        input_payload TEXT,
        output_payload TEXT,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS approvals (
        id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL,
        action_type TEXT NOT NULL,
        summary TEXT NOT NULL,
        payload TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending',
        resolved_by TEXT,
        created_at INTEGER NOT NULL,
        resolved_at INTEGER
      );

      CREATE TABLE IF NOT EXISTS usage_logs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        trace_id TEXT NOT NULL,
        expert_id TEXT NOT NULL,
        logical_model_id TEXT NOT NULL,
        endpoint_id TEXT NOT NULL,
        input_tokens INTEGER NOT NULL,
        cached_input_tokens INTEGER NOT NULL DEFAULT 0,
        output_tokens INTEGER NOT NULL,
        latency_ms INTEGER NOT NULL,
        is_success INTEGER NOT NULL,
        created_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS model_endpoints (
        endpoint_id TEXT PRIMARY KEY,
        logical_model_id TEXT NOT NULL,
        provider_type TEXT NOT NULL,
        base_url TEXT,
        actual_model_name TEXT NOT NULL,
        api_key TEXT NOT NULL,
        weight INTEGER NOT NULL DEFAULT 10,
        enabled INTEGER NOT NULL DEFAULT 1,
        created_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS logical_models (
        id TEXT PRIMARY KEY,
        display_name TEXT NOT NULL,
        capabilities TEXT NOT NULL,
        context_window INTEGER NOT NULL DEFAULT 128000,
        fallback_ids TEXT NOT NULL DEFAULT '[]',
        created_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS tasks (
        id TEXT PRIMARY KEY,
        prompt TEXT NOT NULL DEFAULT '',
        workspace_path TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'running',
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS task_events (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        task_id TEXT NOT NULL,
        event_json TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS task_attempts (
        id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
        round INTEGER NOT NULL,
        instruction_id INTEGER,
        status TEXT NOT NULL DEFAULT 'running',
        intent TEXT,
        receipt_seq INTEGER,
        operation_id TEXT UNIQUE,
        receipt_json TEXT,
        updated_at INTEGER NOT NULL
      );
      CREATE UNIQUE INDEX IF NOT EXISTS idx_live_attempt ON task_attempts(task_id) WHERE status = 'running';
      CREATE INDEX IF NOT EXISTS idx_attempt_history ON task_attempts(task_id, round);
      CREATE TABLE IF NOT EXISTS task_checkpoints (
        task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
        round INTEGER NOT NULL,
        attempt_id TEXT NOT NULL UNIQUE REFERENCES task_attempts(id) ON DELETE CASCADE,
        scope TEXT NOT NULL,
        total INTEGER NOT NULL DEFAULT 0,
        completed INTEGER NOT NULL DEFAULT 0,
        failed INTEGER NOT NULL DEFAULT 0,
        verified INTEGER NOT NULL DEFAULT 0,
        possible_changes INTEGER NOT NULL DEFAULT 0,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY(task_id, round)
      );
      CREATE TABLE IF NOT EXISTS worktree_applications (
        task_id TEXT PRIMARY KEY REFERENCES tasks(id) ON DELETE CASCADE,
        operation_id TEXT NOT NULL UNIQUE,
        request TEXT NOT NULL,
        result TEXT,
        receipt_seq INTEGER
      );
      CREATE TABLE IF NOT EXISTS task_event_watermarks (
        task_id TEXT PRIMARY KEY,
        pruned_to INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS task_rounds (
        task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
        round INTEGER NOT NULL,
        execution TEXT NOT NULL,
        PRIMARY KEY (task_id, round)
      );

      CREATE TABLE IF NOT EXISTS task_transcript (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
        round INTEGER NOT NULL,
        role TEXT NOT NULL,
        content TEXT NOT NULL,
        tool_summary TEXT,
        status TEXT,
        created_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_task_transcript_task ON task_transcript(task_id, round, id);
      CREATE INDEX IF NOT EXISTS idx_task_transcript_time ON task_transcript(task_id, created_at DESC) WHERE content <> '';

      CREATE TABLE IF NOT EXISTS task_vision (
        task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
        round INTEGER NOT NULL,
        summary TEXT NOT NULL,
        attachment_ids TEXT NOT NULL DEFAULT '[]',
        created_at INTEGER NOT NULL,
        PRIMARY KEY (task_id, round)
      );

      CREATE INDEX IF NOT EXISTS idx_task_events_task ON task_events(task_id, seq);
      CREATE INDEX IF NOT EXISTS idx_task_events_delegation
        ON task_events(task_id, CASE WHEN json_valid(event_json) THEN json_extract(event_json, '$.boardTaskId') END, seq)
        WHERE CASE WHEN json_valid(event_json) THEN
          (json_extract(event_json, '$.type') GLOB 'ephemeral.task_*' OR json_extract(event_json, '$.type') = 'ephemeral.progress') ELSE 0 END;

      CREATE TABLE IF NOT EXISTS auth_credential (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        password_hash TEXT NOT NULL,
        salt TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS auth_sessions (
        token_hash TEXT PRIMARY KEY,
        device_name TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL,
        last_seen_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS jobs (
        id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL,
        workspace_path TEXT NOT NULL,
        command TEXT NOT NULL,
        pid INTEGER,
        status TEXT NOT NULL DEFAULT 'running',
        exit_code INTEGER,
        log_path TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS projects (
        path TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS task_artifacts (
        task_id TEXT NOT NULL,
        round INTEGER NOT NULL,
        attachment_id TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        PRIMARY KEY (task_id, attachment_id)
      );

      CREATE TABLE IF NOT EXISTS attachments (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        mime_type TEXT NOT NULL,
        size INTEGER NOT NULL,
        file_path TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS plugins (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        version TEXT NOT NULL DEFAULT '0.0.0',
        description TEXT NOT NULL DEFAULT '',
        expert_ids TEXT NOT NULL DEFAULT '[]',
        files TEXT NOT NULL DEFAULT '[]',
        source TEXT NOT NULL DEFAULT '',
        created_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS chat_sessions (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL DEFAULT '新对话',
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS task_memory_policy (
        task_id TEXT PRIMARY KEY REFERENCES tasks(id) ON DELETE CASCADE,
        read_memory INTEGER NOT NULL DEFAULT 1 CHECK(read_memory IN (0,1)),
        contribute INTEGER CHECK(contribute IN (0,1)),
        contribution_version INTEGER NOT NULL DEFAULT 0 CHECK(contribution_version >= 0)
      );

      CREATE TABLE IF NOT EXISTS chat_memory_policy (
        session_id TEXT PRIMARY KEY REFERENCES chat_sessions(id) ON DELETE CASCADE,
        read_memory INTEGER NOT NULL DEFAULT 1 CHECK(read_memory IN (0,1)),
        contribute INTEGER CHECK(contribute IN (0,1)),
        contribution_version INTEGER NOT NULL DEFAULT 0 CHECK(contribution_version >= 0)
      );

      CREATE TABLE IF NOT EXISTS chat_messages (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        session_id TEXT NOT NULL,
        role TEXT NOT NULL,
        content TEXT NOT NULL,
        images TEXT,
        created_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_chat_messages_session ON chat_messages(session_id, id);

      CREATE TABLE IF NOT EXISTS named_agent_runs (
        id TEXT PRIMARY KEY,
        owner TEXT NOT NULL,
        session_id TEXT NOT NULL,
        request_id TEXT NOT NULL,
        user_message_id INTEGER NOT NULL UNIQUE,
        message_id INTEGER NOT NULL UNIQUE,
        status TEXT NOT NULL CHECK(status IN ('queued','running','completed','failed','cancelled','interrupted')),
        payload TEXT NOT NULL,
        UNIQUE(owner, request_id)
      );
      CREATE INDEX IF NOT EXISTS idx_named_agent_session ON named_agent_runs(session_id, owner, message_id);
      CREATE TRIGGER IF NOT EXISTS drop_named_agent_run AFTER DELETE ON chat_messages
        BEGIN
          DELETE FROM named_agent_runs WHERE message_id = OLD.id OR user_message_id = OLD.id;
        END;

      CREATE TABLE IF NOT EXISTS memories (
        id TEXT PRIMARY KEY,
        scope TEXT NOT NULL DEFAULT 'global',
        project_path TEXT,
        content TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS bots (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        avatar TEXT NOT NULL DEFAULT '🤖',
        expert_id TEXT NOT NULL DEFAULT '',
        legacy_expert_id TEXT,
        persona TEXT NOT NULL DEFAULT '',
        preferred_model_id TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS groups (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        project_path TEXT NOT NULL,
        isolation TEXT NOT NULL DEFAULT 'worktree',
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS group_members (
        group_id TEXT NOT NULL,
        bot_id TEXT NOT NULL,
        added_at INTEGER NOT NULL,
        PRIMARY KEY (group_id, bot_id)
      );

      CREATE TABLE IF NOT EXISTS group_messages (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        group_id TEXT NOT NULL,
        sender TEXT NOT NULL,
        bot_id TEXT,
        kind TEXT NOT NULL DEFAULT 'text',
        content TEXT NOT NULL,
        task_id TEXT,
        meta TEXT,
        created_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_group_messages_group ON group_messages(group_id, id);

      CREATE TABLE IF NOT EXISTS group_handoffs (
        group_id TEXT PRIMARY KEY,
        revision INTEGER NOT NULL,
        entries TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_group_public_results ON group_messages(group_id,id) WHERE kind = 'result';
      CREATE INDEX IF NOT EXISTS idx_group_dialogue ON group_messages(group_id,id) WHERE kind IN ('text','result');

      CREATE TABLE IF NOT EXISTS group_board_tasks (
        id TEXT PRIMARY KEY,
        group_id TEXT NOT NULL,
        title TEXT NOT NULL,
        instruction TEXT NOT NULL,
        publisher TEXT NOT NULL DEFAULT 'user',
        status TEXT NOT NULL DEFAULT 'open',
        claimed_by_bot_id TEXT,
        task_id TEXT,
        progress TEXT NOT NULL DEFAULT '[]',
        output TEXT,
        error TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        completed_at INTEGER
      );

      CREATE INDEX IF NOT EXISTS idx_group_board_tasks_group ON group_board_tasks(group_id, created_at);

      CREATE TABLE IF NOT EXISTS decision_gates (
        id TEXT PRIMARY KEY,
        group_id TEXT NOT NULL,
        task_id TEXT,
        board_task_id TEXT,
        bot_id TEXT,
        question TEXT NOT NULL,
        options TEXT NOT NULL DEFAULT '[]',
        status TEXT NOT NULL DEFAULT 'pending',
        selected_option TEXT,
        note TEXT,
        resolved_by TEXT,
        created_at INTEGER NOT NULL,
        resolved_at INTEGER
      );

      CREATE INDEX IF NOT EXISTS idx_decision_gates_group ON decision_gates(group_id, created_at);
      CREATE TABLE IF NOT EXISTS task_followups (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        task_id TEXT NOT NULL,
        prompt TEXT NOT NULL,
        expert_id TEXT,
        attachment_ids TEXT NOT NULL DEFAULT '[]',
        model_choice TEXT,
        prompt_context TEXT,
        sort_order INTEGER,
        created_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_task_followups_task ON task_followups(task_id, id);

      CREATE TABLE IF NOT EXISTS tool_calls (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        task_id TEXT NOT NULL,
        tool_name TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_tool_calls_task ON tool_calls(task_id, id);

      CREATE TABLE IF NOT EXISTS workers (
        id TEXT PRIMARY KEY,
        agent_kind TEXT NOT NULL DEFAULT 'builtin',
        bot_id TEXT,
        group_id TEXT,
        project_path TEXT NOT NULL,
        task_id TEXT,
        worktree_path TEXT,
        branch_name TEXT,
        base_ref TEXT,
        keep_open INTEGER NOT NULL DEFAULT 0,
        paused INTEGER NOT NULL DEFAULT 0,
        terminal_id TEXT,
        released_at INTEGER,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_workers_group ON workers(group_id, created_at);

      CREATE TABLE IF NOT EXISTS worker_instructions (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        worker_id TEXT NOT NULL,
        prompt TEXT NOT NULL,
        source TEXT NOT NULL DEFAULT 'user',
        state TEXT NOT NULL DEFAULT 'queued',
        request_id TEXT,
        expert_id TEXT,
        attachment_ids TEXT NOT NULL DEFAULT '[]',
        model_choice TEXT,
        round INTEGER,
        created_at INTEGER NOT NULL,
        started_at INTEGER,
        finished_at INTEGER,
        overridden_by TEXT,
        overridden_at INTEGER
      );

      CREATE INDEX IF NOT EXISTS idx_worker_instructions_worker ON worker_instructions(worker_id, id);
      CREATE UNIQUE INDEX IF NOT EXISTS idx_worker_instructions_request ON worker_instructions(worker_id, request_id) WHERE request_id IS NOT NULL;

      CREATE TABLE IF NOT EXISTS mailbox_messages (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        worker_id TEXT,
        to_addr TEXT NOT NULL,
        type TEXT NOT NULL,
        subject TEXT NOT NULL DEFAULT '',
        body TEXT NOT NULL DEFAULT '',
        priority INTEGER NOT NULL DEFAULT 0,
        delivery TEXT NOT NULL DEFAULT 'queue',
        reply_to INTEGER,
        request_id TEXT,
        state TEXT NOT NULL DEFAULT 'pending',
        created_at INTEGER NOT NULL,
        handled_at INTEGER
      );

      CREATE INDEX IF NOT EXISTS idx_mailbox_to ON mailbox_messages(to_addr, id);
      CREATE UNIQUE INDEX IF NOT EXISTS idx_mailbox_request ON mailbox_messages(to_addr, request_id) WHERE request_id IS NOT NULL;

      CREATE TABLE IF NOT EXISTS worker_audit (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        worker_id TEXT NOT NULL,
        action TEXT NOT NULL,
        actor TEXT NOT NULL DEFAULT 'user',
        original_instruction_id INTEGER,
        original_prompt TEXT,
        new_prompt TEXT,
        reason TEXT,
        created_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_worker_audit_worker ON worker_audit(worker_id, id);

      CREATE TABLE IF NOT EXISTS runs (
        id TEXT PRIMARY KEY,
        objective TEXT NOT NULL,
        project_path TEXT,
        status TEXT NOT NULL DEFAULT 'active',
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS run_candidate_manifests (
        task_id TEXT PRIMARY KEY,
        run_task_id TEXT NOT NULL,
        manifest TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS run_tasks (
        contract_json TEXT,
        baseline_json TEXT,
        id TEXT PRIMARY KEY,
        run_id TEXT NOT NULL,
        spec TEXT NOT NULL,
        deps TEXT NOT NULL DEFAULT '[]',
        status TEXT NOT NULL DEFAULT 'pending',
        expert_id TEXT,
        preferred_model_id TEXT,
        worker_id TEXT,
        task_id TEXT,
        retry_of TEXT,
        attempts INTEGER NOT NULL DEFAULT 0,
        note TEXT,
        result TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_run_tasks_run ON run_tasks(run_id, created_at);
      CREATE INDEX IF NOT EXISTS idx_run_tasks_retry ON run_tasks(retry_of);

      CREATE TABLE IF NOT EXISTS bot_automations (
        id TEXT PRIMARY KEY,
        bot_id TEXT NOT NULL,
        name TEXT NOT NULL,
        prompt TEXT NOT NULL,
        enabled INTEGER NOT NULL DEFAULT 1,
        trigger_type TEXT NOT NULL,
        project_path TEXT,
        group_id TEXT,
        isolation TEXT NOT NULL DEFAULT 'worktree',
        schedule TEXT,
        timezone TEXT NOT NULL DEFAULT 'Asia/Shanghai',
        next_run_at INTEGER,
        last_run_at INTEGER,
        last_run_status TEXT,
        webhook_token TEXT UNIQUE,
        webhook_signing_key TEXT,
        webhook_filter TEXT NOT NULL DEFAULT '{}',
        require_signature INTEGER NOT NULL DEFAULT 1,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_bot_automations_bot ON bot_automations(bot_id, created_at);
      CREATE INDEX IF NOT EXISTS idx_bot_automations_due ON bot_automations(enabled, trigger_type, next_run_at);

      CREATE TABLE IF NOT EXISTS bot_runs (
        id TEXT PRIMARY KEY,
        automation_id TEXT NOT NULL,
        bot_id TEXT NOT NULL,
        trigger_type TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'queued',
        scheduled_key TEXT,
        scheduled_at INTEGER,
        scheduled_timezone TEXT,
        delivery_id TEXT,
        event_name TEXT,
        task_id TEXT,
        worker_id TEXT,
        project_path TEXT,
        prompt TEXT NOT NULL,
        result TEXT,
        error TEXT,
        created_at INTEGER NOT NULL,
        started_at INTEGER,
        finished_at INTEGER,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_bot_runs_bot ON bot_runs(bot_id, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_bot_runs_automation ON bot_runs(automation_id, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_bot_runs_task ON bot_runs(task_id);
      CREATE UNIQUE INDEX IF NOT EXISTS idx_bot_runs_schedule
        ON bot_runs(automation_id, scheduled_key) WHERE scheduled_key IS NOT NULL;
      CREATE UNIQUE INDEX IF NOT EXISTS idx_bot_runs_delivery
        ON bot_runs(automation_id, delivery_id) WHERE delivery_id IS NOT NULL;

      CREATE TABLE IF NOT EXISTS bot_run_receipts (
        id INTEGER PRIMARY KEY,
        run_id TEXT NOT NULL REFERENCES bot_runs(id) ON DELETE CASCADE,
        attempt_id TEXT NOT NULL UNIQUE,
        checkpoint TEXT NOT NULL,
        decision TEXT CHECK(decision IN ('accepted', 'returned')),
        decided_at INTEGER
      );
      CREATE INDEX IF NOT EXISTS idx_bot_run_receipts_run ON bot_run_receipts(run_id, id DESC);

      -- No lock-screen content, command, push token or account details are copied here.
      CREATE TABLE IF NOT EXISTS bot_reminders (
        id INTEGER PRIMARY KEY,
        run_id TEXT NOT NULL REFERENCES bot_runs(id) ON DELETE CASCADE,
        task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
        attempt_id TEXT NOT NULL REFERENCES task_attempts(id) ON DELETE CASCADE,
        source_seq INTEGER NOT NULL,
        kind TEXT NOT NULL CHECK (kind IN ('approval','input','review','failure','interrupted')),
        approval_id TEXT,
        owner TEXT NOT NULL,
        channel TEXT NOT NULL,
        state TEXT NOT NULL CHECK (state IN ('pending','reserved','sending','submitted','unknown','cancelled','exhausted')),
        tries INTEGER NOT NULL DEFAULT 0,
        claim TEXT,
        next_at INTEGER NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        UNIQUE (run_id, attempt_id, kind, source_seq, channel)
      );
      CREATE INDEX IF NOT EXISTS idx_bot_reminders_due ON bot_reminders(channel, next_at) WHERE state='pending';
      CREATE UNIQUE INDEX IF NOT EXISTS idx_bot_reminders_claim ON bot_reminders(claim) WHERE claim IS NOT NULL;
      CREATE INDEX IF NOT EXISTS idx_bot_reminders_run ON bot_reminders(run_id, attempt_id, source_seq);
      CREATE INDEX IF NOT EXISTS idx_bot_reminders_pending ON bot_reminders(next_at) WHERE state='pending';

      CREATE TABLE IF NOT EXISTS github_check_sources (
        run_id TEXT PRIMARY KEY,
        automation_id TEXT NOT NULL,
        task_id TEXT UNIQUE REFERENCES tasks(id) ON DELETE SET NULL,
        superseded INTEGER NOT NULL DEFAULT 0,
        source TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS bot_webhook_deliveries (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        automation_id TEXT NOT NULL,
        delivery_id TEXT NOT NULL,
        request_hash TEXT,
        content_hash TEXT,
        run_id TEXT,
        status TEXT NOT NULL,
        received_at INTEGER NOT NULL,
        UNIQUE(automation_id, delivery_id)
      );
    `);

    // 老任务保持 open / claimed 语义；不回扫历史聊天，也不把老任务自动转成待派发任务。
    for (const [table, columns] of [
      ["bot_runs", ["scheduled_timezone"]],
      ["bot_webhook_deliveries", ["content_hash"]],
      ["approvals", ["attempt_id", "file_result"]],
      ["task_checkpoints", ["continuity"]],
      ["group_messages", ["request_id", "send_result"]],
      ["worker_instructions", ["return_attempt_id"]],
      ["group_board_tasks", ["proposal", "proposal_key", "prerequisite_id", "assignee_bot_id"]]
    ] as const) {
      const existing = this.db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[];
      for (const column of columns) {
        if (!existing.some(c => c.name === column)) this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} TEXT`);
      }
    }
    this.db.exec(`
      CREATE INDEX IF NOT EXISTS idx_attempt_approvals ON approvals(attempt_id) WHERE attempt_id IS NOT NULL;
      CREATE UNIQUE INDEX IF NOT EXISTS idx_group_send_request ON group_messages(group_id, request_id) WHERE request_id IS NOT NULL;
      CREATE UNIQUE INDEX IF NOT EXISTS idx_worker_return_attempt ON worker_instructions(return_attempt_id) WHERE return_attempt_id IS NOT NULL;
      CREATE UNIQUE INDEX IF NOT EXISTS idx_group_proposal_source
        ON group_board_tasks(group_id, json_extract(proposal, '$.sourceMessageId')) WHERE proposal IS NOT NULL;
      CREATE UNIQUE INDEX IF NOT EXISTS idx_group_proposal_key ON group_board_tasks(group_id, proposal_key)
        WHERE proposal_key IS NOT NULL AND status NOT IN ('completed','failed','cancelled');
      CREATE INDEX IF NOT EXISTS idx_group_board_prerequisite ON group_board_tasks(group_id,prerequisite_id)
        WHERE prerequisite_id IS NOT NULL;
      CREATE INDEX IF NOT EXISTS idx_group_board_worker ON group_board_tasks(task_id) WHERE task_id IS NOT NULL;
    `);

    // 迁移：老库的 model_endpoints 补充 extra_config 列（Azure/Bedrock 附加凭据 JSON）
    const cols = this.db.prepare("PRAGMA table_info(model_endpoints)").all() as { name: string }[];
    if (!cols.some((c) => c.name === "extra_config")) {
      this.db.exec("ALTER TABLE model_endpoints ADD COLUMN extra_config TEXT");
    }

    // 迁移：tasks 补充 worktree 隔离与续跑轮次字段
    const taskCols = this.db.prepare("PRAGMA table_info(tasks)").all() as { name: string }[];
    if (!taskCols.some((c) => c.name === "isolation")) {
      this.db.exec(`
        ALTER TABLE tasks ADD COLUMN isolation TEXT NOT NULL DEFAULT 'local';
        ALTER TABLE tasks ADD COLUMN worktree_path TEXT;
        ALTER TABLE tasks ADD COLUMN branch_name TEXT;
        ALTER TABLE tasks ADD COLUMN base_ref TEXT;
        ALTER TABLE tasks ADD COLUMN worktree_state TEXT;
        ALTER TABLE tasks ADD COLUMN round INTEGER NOT NULL DEFAULT 1;
      `);
    }

    // 迁移：tasks 补充共享队列字段（优先级 / 认领者 / 父任务 / 认领模式）
    if (!taskCols.some((c) => c.name === "claimed_by")) {
      this.db.exec(`
        ALTER TABLE tasks ADD COLUMN priority INTEGER NOT NULL DEFAULT 0;
        ALTER TABLE tasks ADD COLUMN claimed_by TEXT;
        ALTER TABLE tasks ADD COLUMN parent_task_id TEXT;
        ALTER TABLE tasks ADD COLUMN claim_mode TEXT NOT NULL DEFAULT 'auto';
      `);
    }
    // 迁移：本地任务认领租约字段（租约令牌 / 过期时间 / 单调 fencing epoch）
    if (!taskCols.some((c) => c.name === "lease_token")) {
      this.db.exec(`
        ALTER TABLE tasks ADD COLUMN lease_token TEXT;
        ALTER TABLE tasks ADD COLUMN lease_expires_at INTEGER;
        ALTER TABLE tasks ADD COLUMN lease_epoch INTEGER NOT NULL DEFAULT 0;
      `);
    }
    // 迁移：定向派发的子任务需持久化指定专家，派发泵启动时才能按指定专家执行
    if (!taskCols.some((c) => c.name === "expert_id")) {
      this.db.exec("ALTER TABLE tasks ADD COLUMN expert_id TEXT");
    }
    // 迁移：任务图片附件引用（JSON 数组字符串）
    if (!taskCols.some((c) => c.name === "attachment_ids")) {
      this.db.exec("ALTER TABLE tasks ADD COLUMN attachment_ids TEXT");
    }
    // 迁移：群聊派发的任务归属（群 id + 执行机器人 id）
    if (!taskCols.some((c) => c.name === "group_id")) {
      this.db.exec(`
        ALTER TABLE tasks ADD COLUMN group_id TEXT;
        ALTER TABLE tasks ADD COLUMN bot_id TEXT;
      `);
    }
    // 老记录的来源不可可靠回溯，按手工记录保留原文与时间，不将其当成自动生成。
    const memoryColumns = new Set((this.db.prepare("PRAGMA table_info(memories)").all() as { name: string }[]).map((c) => c.name));
    const memoryMigrations: [string, string][] = [
      ["bot_id", "TEXT"],
      ["source", "TEXT NOT NULL DEFAULT 'manual' CHECK (source IN ('manual', 'automatic'))"],
      ["pinned", "INTEGER NOT NULL DEFAULT 0 CHECK (pinned IN (0, 1))"],
      ["source_task_id", "TEXT"],
      ["source_session_id", "TEXT"],
      ["content_key", "TEXT"]
    ];
    for (const [name, declaration] of memoryMigrations) {
      if (!memoryColumns.has(name)) this.db.exec(`ALTER TABLE memories ADD COLUMN ${name} ${declaration}`);
    }
    this.db.exec(`
      CREATE INDEX IF NOT EXISTS idx_memories_context_pinned
        ON memories(scope, project_path, bot_id, pinned, updated_at DESC, id);
      CREATE INDEX IF NOT EXISTS idx_memories_context_source
        ON memories(scope, project_path, bot_id, pinned, source, updated_at DESC, id);
      CREATE INDEX IF NOT EXISTS idx_memories_scope_content
        ON memories(scope, project_path, bot_id, content_key);

      CREATE TABLE IF NOT EXISTS memory_tombstones (
        scope TEXT NOT NULL,
        scope_id TEXT NOT NULL,
        content_key TEXT NOT NULL,
        PRIMARY KEY (scope, scope_id, content_key)
      );
      CREATE TABLE IF NOT EXISTS memory_capture_operations (
        scope TEXT NOT NULL,
        scope_id TEXT NOT NULL,
        operation_id TEXT NOT NULL,
        PRIMARY KEY (scope, scope_id, operation_id)
      );
    `);
    const legacyMemories = this.db.prepare("SELECT id, content FROM memories WHERE content_key IS NULL").all() as { id: string; content: string }[];
    const setContentKey = this.db.prepare("UPDATE memories SET content_key = ? WHERE id = ?");
    for (const row of legacyMemories) setContentKey.run(memoryContentKey(row.content), row.id);
    this.initMemorySearch();
    // 极旧/受损副本可能只有 id/trace_id；逐列补齐，避免 models.snapshot 的用量查询令 Daemon 启动崩溃。
    // 旧行没有的计量字段使用 0/unknown，不虚构 token 或费用。
    const usageCols = new Set(
      (this.db.prepare("PRAGMA table_info(usage_logs)").all() as { name: string }[]).map((column) => column.name)
    );
    const usageMigrations: Array<[string, string]> = [
      ["expert_id", "TEXT NOT NULL DEFAULT 'legacy'"],
      ["logical_model_id", "TEXT NOT NULL DEFAULT 'unknown'"],
      ["endpoint_id", "TEXT NOT NULL DEFAULT 'legacy'"],
      ["input_tokens", "INTEGER NOT NULL DEFAULT 0"],
      ["cached_input_tokens", "INTEGER NOT NULL DEFAULT 0"],
      ["output_tokens", "INTEGER NOT NULL DEFAULT 0"],
      ["latency_ms", "INTEGER NOT NULL DEFAULT 0"],
      ["is_success", "INTEGER NOT NULL DEFAULT 1"],
      ["created_at", "INTEGER NOT NULL DEFAULT 0"],
      ["source", "TEXT"]
    ];
    const sourceWasMissing = !usageCols.has("source");
    for (const [name, declaration] of usageMigrations) {
      if (usageCols.has(name)) continue;
      this.db.exec(`ALTER TABLE usage_logs ADD COLUMN ${name} ${declaration}`);
      usageCols.add(name);
    }
    if (sourceWasMissing) {
      const rows = this.db.prepare("SELECT id, trace_id FROM usage_logs WHERE source IS NULL").all() as { id: number; trace_id: string }[];
      const update = this.db.prepare("UPDATE usage_logs SET source = ? WHERE id = ?");
      for (const row of rows) update.run(usageSourceOf(row.trace_id), row.id);
    }
    // 迁移：归档（任务 / 对话会话）
    if (!taskCols.some((c) => c.name === "archived_at")) {
      this.db.exec("ALTER TABLE tasks ADD COLUMN archived_at INTEGER");
    }
    const chatCols = this.db.prepare("PRAGMA table_info(chat_sessions)").all() as { name: string }[];
    if (!chatCols.some((c) => c.name === "archived_at")) {
      this.db.exec("ALTER TABLE chat_sessions ADD COLUMN archived_at INTEGER");
    }
    if (!chatCols.some((c) => c.name === "bot_id")) {
      this.db.exec("ALTER TABLE chat_sessions ADD COLUMN bot_id TEXT");
    }
    if (!chatCols.some((c) => c.name === "cli_sessions")) {
      this.db.exec("ALTER TABLE chat_sessions ADD COLUMN cli_sessions TEXT");
    }
    if (!chatCols.some((c) => c.name === "group_id")) {
      this.db.exec("ALTER TABLE chat_sessions ADD COLUMN group_id TEXT");
    }
    if (!chatCols.some((c) => c.name === "project_path")) {
      // Historical chat ownership cannot be inferred from the user's latest workspace or a mutable Bot profile.
      this.db.exec("ALTER TABLE chat_sessions ADD COLUMN project_path TEXT");
    }
    const groupCols = this.db.prepare("PRAGMA table_info(groups)").all() as { name: string }[];
    if (!groupCols.some((c) => c.name === "group_soul")) {
      this.db.exec("ALTER TABLE groups ADD COLUMN group_soul TEXT NOT NULL DEFAULT ''");
    }
    const autoCols = this.db.prepare("PRAGMA table_info(bot_automations)").all() as { name: string }[];
    if (!autoCols.some((c) => c.name === "precheck_command")) {
      this.db.exec("ALTER TABLE bot_automations ADD COLUMN precheck_command TEXT");
    }
    if (!autoCols.some((c) => c.name === "precheck_timeout_sec")) {
      this.db.exec("ALTER TABLE bot_automations ADD COLUMN precheck_timeout_sec INTEGER NOT NULL DEFAULT 60");
    }
    if (!autoCols.some((c) => c.name === "run_at")) {
      this.db.exec("ALTER TABLE bot_automations ADD COLUMN run_at INTEGER");
    }
    const botRunnerCols = this.db.prepare("PRAGMA table_info(bots)").all() as { name: string }[];
    if (!botRunnerCols.some((c) => c.name === "agent_runner")) {
      this.db.exec("ALTER TABLE bots ADD COLUMN agent_runner TEXT NOT NULL DEFAULT 'builtin'");
    }
    this.db.exec(`
      CREATE INDEX IF NOT EXISTS idx_chat_sessions_project ON chat_sessions(project_path, id) WHERE group_id IS NULL;
      CREATE INDEX IF NOT EXISTS idx_groups_project ON groups(project_path, id);
      CREATE INDEX IF NOT EXISTS idx_tasks_workspace ON tasks(workspace_path, id);

      -- Editor migration is local-only. Never join these rows with live chat, plugin or sync data.
      CREATE TABLE IF NOT EXISTS editor_migration_batches (
        id TEXT PRIMARY KEY,
        preview_hash TEXT NOT NULL UNIQUE,
        selection_hash TEXT NOT NULL,
        receipt TEXT NOT NULL,
        effects TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS editor_migration_review (
        id TEXT PRIMARY KEY,
        fingerprint TEXT NOT NULL UNIQUE,
        source TEXT NOT NULL,
        kind TEXT NOT NULL CHECK(kind IN ('rule', 'skill')),
        title TEXT NOT NULL,
        project_path TEXT,
        content TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS project_conversation_snapshots (
        id TEXT PRIMARY KEY,
        project_path TEXT NOT NULL,
        fingerprint TEXT NOT NULL,
        kind TEXT NOT NULL CHECK (kind IN ('task', 'chat', 'group')),
        title TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        archived INTEGER NOT NULL CHECK (archived IN (0, 1)),
        message_count INTEGER NOT NULL,
        messages_json TEXT NOT NULL,
        imported_at INTEGER NOT NULL,
        UNIQUE(project_path, fingerprint)
      );
      CREATE INDEX IF NOT EXISTS idx_project_conversation_snapshots_project
        ON project_conversation_snapshots(project_path);
    `);
    this.db.exec("CREATE UNIQUE INDEX IF NOT EXISTS idx_chat_sessions_group_bot ON chat_sessions(group_id, bot_id) WHERE group_id IS NOT NULL");
    const chatMessageCols = this.db.prepare("PRAGMA table_info(chat_messages)").all() as { name: string }[];
    for (const column of ["attachment_ids", "artifact_ids", "named_agent_owner"] as const) {
      if (!chatMessageCols.some((c) => c.name === column)) this.db.exec(`ALTER TABLE chat_messages ADD COLUMN ${column} TEXT`);
    }
    const attachmentCols = this.db.prepare("PRAGMA table_info(attachments)").all() as { name: string }[];
    if (!attachmentCols.some((c) => c.name === "kind")) this.db.exec("ALTER TABLE attachments ADD COLUMN kind TEXT");
    if (!chatMessageCols.some((c) => c.name === "task_id")) {
      this.db.exec("ALTER TABLE chat_messages ADD COLUMN task_id TEXT");
    }
    this.db.exec("CREATE INDEX IF NOT EXISTS idx_chat_sessions_bot ON chat_sessions(bot_id, archived_at, updated_at)");
    // 迁移：插件启用开关
    const pluginCols = this.db.prepare("PRAGMA table_info(plugins)").all() as { name: string }[];
    if (!pluginCols.some((c) => c.name === "enabled")) {
      this.db.exec("ALTER TABLE plugins ADD COLUMN enabled INTEGER NOT NULL DEFAULT 1");
    }
    // 迁移：追问队列支持移动端置顶（独立排序键，旧记录回落到自增 id）
    const followUpCols = this.db.prepare("PRAGMA table_info(task_followups)").all() as { name: string }[];
    if (followUpCols.length > 0 && !followUpCols.some((c) => c.name === "prompt_context")) {
      this.db.exec("ALTER TABLE task_followups ADD COLUMN prompt_context TEXT");
    }
    if (followUpCols.length > 0 && !followUpCols.some((c) => c.name === "sort_order")) {
      this.db.exec("ALTER TABLE task_followups ADD COLUMN sort_order INTEGER");
      this.db.exec("UPDATE task_followups SET sort_order = id WHERE sort_order IS NULL");
    }

    // 迁移：多根工作区（附加根 JSON 数组，NULL = 单根）
    if (!taskCols.some((c) => c.name === "extra_roots")) {
      this.db.exec("ALTER TABLE tasks ADD COLUMN extra_roots TEXT");
    }
    // 迁移：任务归属 worker（worker 为一等实体，task 退化为执行记录 / 轮次载体）
    if (!taskCols.some((c) => c.name === "worker_id")) {
      this.db.exec("ALTER TABLE tasks ADD COLUMN worker_id TEXT");
    }
    // 迁移：移动端展示标题与执行前计划批准开关（原始 prompt 永不被标题覆盖）
    if (!taskCols.some((c) => c.name === "title")) {
      this.db.exec("ALTER TABLE tasks ADD COLUMN title TEXT");
    }
    if (!taskCols.some((c) => c.name === "require_plan_approval")) {
      this.db.exec("ALTER TABLE tasks ADD COLUMN require_plan_approval INTEGER NOT NULL DEFAULT 0");
    }
    if (!taskCols.some((c) => c.name === "untrusted_event")) {
      this.db.exec("ALTER TABLE tasks ADD COLUMN untrusted_event INTEGER NOT NULL DEFAULT 0");
    }
    // 迁移：老库补齐 worker 队列暂停标记（interrupt 之后保留排队指令）
    const workerCols = this.db.prepare("PRAGMA table_info(workers)").all() as { name: string }[];
    if (workerCols.length > 0 && !workerCols.some((c) => c.name === "paused")) {
      this.db.exec("ALTER TABLE workers ADD COLUMN paused INTEGER NOT NULL DEFAULT 0");
    }
    // 迁移：worker 补齐 cli 运行时与 DAG 归属字段（二期）
    if (workerCols.length > 0 && !workerCols.some((c) => c.name === "agent")) {
      this.db.exec("ALTER TABLE workers ADD COLUMN agent TEXT");
    }
    if (workerCols.length > 0 && !workerCols.some((c) => c.name === "run_id")) {
      this.db.exec(`
        ALTER TABLE workers ADD COLUMN run_id TEXT;
        ALTER TABLE workers ADD COLUMN run_task_id TEXT;
      `);
    }
    // 迁移：Run / RunTask 补齐项目目录与指定专家（二期 DAG）
    const runCols = this.db.prepare("PRAGMA table_info(runs)").all() as { name: string }[];
    if (runCols.length > 0 && !runCols.some((c) => c.name === "project_path")) {
      this.db.exec("ALTER TABLE runs ADD COLUMN project_path TEXT");
    }
    const runTaskCols = this.db.prepare("PRAGMA table_info(run_tasks)").all() as { name: string }[];
    for (const column of ["contract_json", "baseline_json"]) {
      if (runTaskCols.length > 0 && !runTaskCols.some(c => c.name === column)) {
        this.db.exec("ALTER TABLE run_tasks ADD COLUMN " + column + " TEXT");
      }
    }
    if (runTaskCols.length > 0 && !runTaskCols.some((c) => c.name === "expert_id")) {
      this.db.exec("ALTER TABLE run_tasks ADD COLUMN expert_id TEXT");
    }
    if (runTaskCols.length > 0 && !runTaskCols.some((c) => c.name === "preferred_model_id")) {
      this.db.exec("ALTER TABLE run_tasks ADD COLUMN preferred_model_id TEXT");
    }
    // 迁移：Orca 式 Bot 档案扩展（目录 / 默认项目 / 开关 / 自动任务审批模式）
    const botCols = this.db.prepare("PRAGMA table_info(bots)").all() as { name: string }[];
    const botAdditions: Array<[string, string]> = [
      ["reasoning_effort", "TEXT NOT NULL DEFAULT 'default'"],
      ["directory", "TEXT"],
      ["project_path", "TEXT"],
      ["enabled", "INTEGER NOT NULL DEFAULT 1"],
      ["approval_mode", "TEXT NOT NULL DEFAULT 'manual'"],
      ["created_by", "TEXT NOT NULL DEFAULT 'owner'"]
    ];
    for (const [name, decl] of botAdditions) {
      if (!botCols.some((c) => c.name === name)) this.db.exec(`ALTER TABLE bots ADD COLUMN ${name} ${decl}`);
    }
    // Re-enabling an automation must not resurrect old, unsent lock-screen alerts.
    // An in-flight submission can already have reached the OS: never reset its key.
    this.db.exec(`
      CREATE TRIGGER IF NOT EXISTS mute_bot_alerts AFTER UPDATE OF enabled ON bots
      WHEN NEW.enabled=0 AND OLD.enabled<>0 BEGIN
        UPDATE bot_reminders SET state='cancelled',claim=NULL,updated_at=NEW.updated_at
          WHERE state IN ('pending','reserved') AND run_id IN (SELECT id FROM bot_runs WHERE bot_id=NEW.id);
      END;
      CREATE TRIGGER IF NOT EXISTS mute_automation_alerts AFTER UPDATE OF enabled ON bot_automations
      WHEN NEW.enabled=0 AND OLD.enabled<>0 BEGIN
        UPDATE bot_reminders SET state='cancelled',claim=NULL,updated_at=NEW.updated_at
          WHERE state IN ('pending','reserved') AND run_id IN (SELECT id FROM bot_runs WHERE automation_id=NEW.id);
      END;
    `);
    const botRunCols = this.db.prepare("PRAGMA table_info(bot_runs)").all() as { name: string }[];
    if (!botRunCols.some(c => c.name === "scheduled_at")) this.db.exec("ALTER TABLE bot_runs ADD COLUMN scheduled_at INTEGER");
    const automationCols = this.db.prepare("PRAGMA table_info(bot_automations)").all() as { name: string }[];
    if (!automationCols.some((c) => c.name === "group_id")) {
      this.db.exec("ALTER TABLE bot_automations ADD COLUMN group_id TEXT");
    }
    // Webhook 请求指纹是 R1 后加列：已建表的旧库必须 ALTER，不能只依赖 CREATE TABLE IF NOT EXISTS。
    const deliveryCols = this.db.prepare("PRAGMA table_info(bot_webhook_deliveries)").all() as { name: string }[];
    if (deliveryCols.length > 0 && !deliveryCols.some((c) => c.name === "request_hash")) {
      this.db.exec("ALTER TABLE bot_webhook_deliveries ADD COLUMN request_hash TEXT");
    }
    this.db.exec("CREATE INDEX IF NOT EXISTS idx_bot_webhook_request ON bot_webhook_deliveries(automation_id, request_hash)");
    this.db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_bot_check_delivery
      ON bot_webhook_deliveries(automation_id, request_hash) WHERE status='github-check'`);
    // 旧 Bot 没有目录：使用稳定 id 生成路径，读取档案时再惰性创建 SOUL/MEMORY。
    const botsWithoutDir = this.db.prepare("SELECT id, name FROM bots WHERE directory IS NULL OR directory = ''").all() as { id: string; name: string }[];
    const updateBotDir = this.db.prepare("UPDATE bots SET directory = ? WHERE id = ?");
    for (const bot of botsWithoutDir) {
      const slug = String(bot.name).toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 32) || "bot";
      updateBotDir.run(path.join(daemonConfig.homeDir, "bots", `${slug}-${bot.id.replace(/^bot_/, "").slice(0, 12)}`), bot.id);
    }
    // 只在升级旧表时识别一次。保留旧 ID 供恢复，避免把用户再次手选的同一专家误判为默认值。
    if (!botCols.some((c) => c.name === "legacy_expert_id")) {
      this.db.exec("ALTER TABLE bots ADD COLUMN legacy_expert_id TEXT");
      const retire = this.db.prepare("UPDATE bots SET legacy_expert_id = expert_id, expert_id = '' WHERE id = ?");
      for (const bot of this.listBots()) {
        if (wasLegacyDefault(bot)) {
          retire.run(bot.id);
          this.clearBotCliSessions(bot.id);
        }
      }
    }

    // 迁移：邮箱幂等键从全局 request_id 改为「收件地址 + request_id」（群组地址一次投递多个收件人）
    this.db.exec("DROP INDEX IF EXISTS idx_mailbox_request");
    this.db.exec(
      "CREATE UNIQUE INDEX IF NOT EXISTS idx_mailbox_request ON mailbox_messages(to_addr, request_id) WHERE request_id IS NOT NULL"
    );
    // 插件内核 2.0：只新增独立表，不修改旧 plugins 表，旧版本仍可读取自己的数据。
    this.pluginRegistry = new PluginRegistryStore(this.db);
  }

  public pluginRegistry!: PluginRegistryStore;

  public listLogicalModels(): PersistedLogicalModelRow[] {
    return this.db.prepare("SELECT * FROM logical_models ORDER BY created_at ASC").all() as PersistedLogicalModelRow[];
  }

  public upsertLogicalModel(row: Omit<PersistedLogicalModelRow, "created_at">) {
    this.db
      .prepare(
        `INSERT INTO logical_models (id, display_name, capabilities, context_window, fallback_ids, created_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           display_name = excluded.display_name,
           capabilities = excluded.capabilities,
           context_window = excluded.context_window,
           fallback_ids = excluded.fallback_ids`
      )
      .run(row.id, row.display_name, row.capabilities, row.context_window, row.fallback_ids, Date.now());
  }

  public deleteLogicalModel(id: string) {
    this.db.prepare("DELETE FROM logical_models WHERE id = ?").run(id);
  }

  public saveModelWithEndpoint(
    model: Omit<PersistedLogicalModelRow, "created_at">,
    endpoint: Omit<PersistedEndpointRow, "created_at">
  ) {
    this.db.transaction(() => {
      this.upsertLogicalModel(model);
      this.upsertEndpoint(endpoint);
    })();
  }

  public listPersistedEndpoints(): PersistedEndpointRow[] {
    return this.db.prepare("SELECT * FROM model_endpoints ORDER BY created_at ASC").all() as PersistedEndpointRow[];
  }

  public upsertEndpoint(row: Omit<PersistedEndpointRow, "created_at">) {
    const stmt = this.db.prepare(`
      INSERT INTO model_endpoints (
        endpoint_id, logical_model_id, provider_type, base_url, actual_model_name, api_key, weight, enabled, extra_config, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(endpoint_id) DO UPDATE SET
        logical_model_id = excluded.logical_model_id,
        provider_type = excluded.provider_type,
        base_url = excluded.base_url,
        actual_model_name = excluded.actual_model_name,
        api_key = excluded.api_key,
        weight = excluded.weight,
        enabled = excluded.enabled,
        extra_config = excluded.extra_config
    `);
    stmt.run(
      row.endpoint_id,
      row.logical_model_id,
      row.provider_type,
      row.base_url,
      row.actual_model_name,
      row.api_key,
      row.weight,
      row.enabled,
      row.extra_config,
      Date.now()
    );
  }

  public setEndpointEnabled(endpointId: string, enabled: boolean) {
    this.db.prepare("UPDATE model_endpoints SET enabled = ? WHERE endpoint_id = ?").run(enabled ? 1 : 0, endpointId);
  }

  public deleteEndpoint(endpointId: string) {
    this.db.prepare("DELETE FROM model_endpoints WHERE endpoint_id = ?").run(endpointId);
  }

  public getUsageStats() {
    const totalRow = this.db
      .prepare(
        "SELECT COUNT(*) as calls, COALESCE(SUM(input_tokens), 0) as inTok, COALESCE(SUM(output_tokens), 0) as outTok FROM usage_logs"
      )
      .get() as { calls: number; inTok: number; outTok: number };

    const perEndpoint = this.db
      .prepare(
        "SELECT endpoint_id as endpointId, COUNT(*) as calls, COALESCE(AVG(latency_ms), 0) as avgLatency FROM usage_logs GROUP BY endpoint_id"
      )
      .all() as { endpointId: string; calls: number; avgLatency: number }[];

    return {
      totalCalls: totalRow?.calls ?? 0,
      totalInputTokens: totalRow?.inTok ?? 0,
      totalOutputTokens: totalRow?.outTok ?? 0,
      perEndpoint: new Map(perEndpoint.map((r) => [r.endpointId, r]))
    };
  }

  public upsertDagNode(record: {
    id: string;
    taskId: string;
    expertId: string;
    status: string;
    inputPayload?: string;
    outputPayload?: string;
  }) {
    const stmt = this.db.prepare(`
      INSERT INTO dag_nodes (id, task_id, expert_id, status, input_payload, output_payload, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        status = excluded.status,
        output_payload = COALESCE(excluded.output_payload, dag_nodes.output_payload),
        updated_at = excluded.updated_at
    `);
    stmt.run(
      record.id,
      record.taskId,
      record.expertId,
      record.status,
      record.inputPayload ?? null,
      record.outputPayload ?? null,
      Date.now()
    );
  }

  /** 自动运行结果：优先取最后完成节点的输出，避免 planner 的长计划淹没最终交付。 */
  public getLatestTaskOutput(taskId: string): string | null {
    const row = this.db.prepare(`SELECT output_payload as output FROM dag_nodes
      WHERE task_id = ? AND output_payload IS NOT NULL AND output_payload <> ''
      ORDER BY updated_at DESC LIMIT 1`).get(taskId) as { output: string } | undefined;
    return row?.output ?? null;
  }

  public recordUsage(log: UsageLogInput) {
    const stmt = this.db.prepare(`
      INSERT INTO usage_logs (
        trace_id, expert_id, logical_model_id, endpoint_id,
        input_tokens, cached_input_tokens, output_tokens, latency_ms, is_success, created_at, source
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    // 部分 OpenAI 兼容网关不回传 usage，SDK 会算出 NaN；better-sqlite3 把非有限数绑成 NULL 触发 NOT NULL 报错
    const tokens = (v: number | undefined) => (Number.isFinite(v) ? Math.max(0, Math.trunc(v as number)) : 0);
    stmt.run(
      log.traceId,
      log.expertId,
      log.logicalModelId,
      log.endpointId,
      tokens(log.inputTokens),
      tokens(log.cachedInputTokens),
      tokens(log.outputTokens),
      tokens(log.latencyMs),
      log.isSuccess ? 1 : 0,
      Date.now(),
      usageSourceOf(log.traceId)
    );
  }

  /** 记录一次工具调用（用量分析「工具活动」） */
  public recordToolCall(taskId: string, toolName: string) {
    this.db.prepare("INSERT INTO tool_calls (task_id, tool_name, created_at) VALUES (?, ?, ?)").run(taskId, toolName, Date.now());
  }

  public createApproval(record: { id: string; taskId: string; attemptId?: string; actionType: string; summary: string; payload: unknown }) {
    const stmt = this.db.prepare(`
      INSERT INTO approvals (id, task_id, attempt_id, action_type, summary, payload, status, created_at)
      VALUES (?, ?, ?, ?, ?, ?, 'pending', ?)
    `);
    stmt.run(record.id, record.taskId, record.attemptId ?? null, record.actionType, record.summary, JSON.stringify(record.payload), Date.now());
  }

  public resolveApproval(id: string, approved: boolean, resolvedBy = "user") {
    const stmt = this.db.prepare(`
      UPDATE approvals SET status = ?, resolved_by = ?, resolved_at = ? WHERE id = ? AND status = 'pending'
    `);
    return stmt.run(approved ? "approved" : "rejected", resolvedBy, Date.now(), id).changes === 1;
  }

  // ---------- 任务生命周期 & 断线续传回放缓冲 ----------

  public createTask(record: {
    id: string;
    prompt: string;
    workspacePath: string;
    /** 附加根（多根工作区）：各自独立 Git 仓库，直接访问原目录 */
    extraRoots?: string[];
    status?: "queued" | "running";
    isolation?: "local" | "worktree";
    worktreePath?: string;
    branchName?: string;
    baseRef?: string;
    worktreeState?: "active" | "applied" | "discarded";
    priority?: number;
    claimedBy?: string;
    parentTaskId?: string;
    claimMode?: "auto" | "manual";
    expertId?: string;
    attachmentIds?: string[];
    title?: string | null;
    requirePlanApproval?: boolean;
    untrustedEvent?: boolean;
    groupId?: string;
    botId?: string;
    /** 归属 worker（worker 为一等实体；缺省 = 普通任务，不受 worker 指令队列驱动） */
    workerId?: string;
    execution?: TaskRoundExecution;
  }) {
    this.db.transaction(() => {
      const now = Date.now();
      this.db
        .prepare(
          `INSERT INTO tasks (id, prompt, workspace_path, status, isolation, worktree_path, branch_name, base_ref, worktree_state, priority, claimed_by, parent_task_id, claim_mode, expert_id, attachment_ids, group_id, bot_id, worker_id, extra_roots, title, require_plan_approval, untrusted_event, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          record.id,
          record.prompt,
          record.workspacePath,
          record.status ?? "running",
          record.isolation ?? "local",
          record.worktreePath ?? null,
          record.branchName ?? null,
          record.baseRef ?? null,
          record.worktreeState ?? null,
          record.priority ?? 0,
          record.claimedBy ?? null,
          record.parentTaskId ?? null,
          record.claimMode ?? "auto",
          record.expertId ?? null,
          record.attachmentIds && record.attachmentIds.length > 0 ? JSON.stringify(record.attachmentIds) : null,
          record.groupId ?? null,
          record.botId ?? null,
          record.workerId ?? null,
          record.extraRoots && record.extraRoots.length > 0 ? JSON.stringify(record.extraRoots) : null,
          record.title ?? null,
          record.requirePlanApproval ? 1 : 0,
          record.untrustedEvent ? 1 : 0,
          now,
          now
        );
      if (record.execution) this.saveTaskRound(record.id, 1, record.execution);
    })();
  }

  public getTask(id: string): TaskRow | undefined {
    return this.db.prepare(`${TASK_SELECT} WHERE id = ?`).get(id) as TaskRow | undefined;
  }

  public setTaskWorktreeState(id: string, state: "active" | "applied" | "discarded") {
    this.db.prepare("UPDATE tasks SET worktree_state = ?, updated_at = ? WHERE id = ?").run(state, Date.now(), id);
  }

  /** 延迟到计划批准后创建的工作树：补齐任务执行位置与分支信息 */
  public attachTaskWorktree(id: string, info: { worktreePath: string; branch: string; baseRef: string }) {
    this.db
      .prepare("UPDATE tasks SET worktree_path = ?, branch_name = ?, base_ref = ?, worktree_state = 'active', updated_at = ? WHERE id = ?")
      .run(info.worktreePath, info.branch, info.baseRef, Date.now(), id);
  }

  public renameTask(id: string, title: string | null): boolean {
    return this.db.prepare("UPDATE tasks SET title = ?, updated_at = ? WHERE id = ?").run(title, Date.now(), id).changes > 0;
  }

  public setTaskPlanApproval(id: string, required: boolean): boolean {
    return this.db
      .prepare("UPDATE tasks SET require_plan_approval = ?, updated_at = ? WHERE id = ?")
      .run(required ? 1 : 0, Date.now(), id).changes > 0;
  }

  private saveTaskRound(id: string, round: number, execution: TaskRoundExecution) {
    this.db.prepare("INSERT INTO task_rounds (task_id, round, execution) VALUES (?, ?, ?)")
      .run(id, round, JSON.stringify(execution));
  }

  public getTaskRound(id: string, round: number): TaskRoundExecution | undefined {
    const row = this.db.prepare("SELECT execution FROM task_rounds WHERE task_id = ? AND round = ?")
      .get(id, round) as { execution: string } | undefined;
    return row ? JSON.parse(row.execution) as TaskRoundExecution : undefined;
  }

  /** 结构化多轮对话记录（对标 Codex 线程消息历史，供续跑构建真实 user/assistant 消息） */
  public appendTaskTranscript(entry: {
    taskId: string;
    round: number;
    role: "user" | "assistant";
    content: string;
    toolSummary?: string | null;
    status?: string | null;
  }) {
    this.db
      .prepare(
        "INSERT INTO task_transcript (task_id, round, role, content, tool_summary, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)"
      )
      .run(
        entry.taskId,
        entry.round,
        entry.role,
        entry.content,
        entry.toolSummary ?? null,
        entry.status ?? null,
        Date.now()
      );
  }

  public listTaskTranscript(taskId: string): TaskTranscriptEntry[] {
    const rows = this.db
      .prepare(
        "SELECT id, task_id, round, role, content, tool_summary, status, created_at FROM task_transcript WHERE task_id = ? ORDER BY round ASC, id ASC"
      )
      .all(taskId) as Array<{
        id: number;
        task_id: string;
        round: number;
        role: "user" | "assistant";
        content: string;
        tool_summary: string | null;
        status: string | null;
        created_at: number;
      }>;
    return rows.map((row) => ({
      id: row.id,
      taskId: row.task_id,
      round: row.round,
      role: row.role,
      content: row.content,
      toolSummary: row.tool_summary,
      status: row.status,
      createdAt: row.created_at
    }));
  }

  /** 记录每轮图片分析，供后续轮次继续引用（同一轮重跑时覆盖） */
  public saveTaskVision(entry: { taskId: string; round: number; summary: string; attachmentIds: string[] }): void {
    this.db
      .prepare(
        `INSERT INTO task_vision (task_id, round, summary, attachment_ids, created_at) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(task_id, round) DO UPDATE SET summary = excluded.summary, attachment_ids = excluded.attachment_ids, created_at = excluded.created_at`
      )
      .run(entry.taskId, entry.round, entry.summary, JSON.stringify(entry.attachmentIds), Date.now());
  }

  public listTaskVision(taskId: string): TaskVisionEntry[] {
    const rows = this.db
      .prepare("SELECT round, summary, attachment_ids FROM task_vision WHERE task_id = ? ORDER BY round ASC")
      .all(taskId) as Array<{ round: number; summary: string; attachment_ids: string }>;
    return rows.map((row) => ({
      round: row.round,
      summary: row.summary,
      attachmentIds: JSON.parse(row.attachment_ids) as string[]
    }));
  }

  /** Publish the edit only after the replacement transcript and replay boundary have committed. */
  public editTaskTurn(taskId: string, round: number, boundary: number, execution: TaskRoundExecution) {
    return this.db.transaction(() => {
      const prompt = execution.rawPrompt ?? execution.prompt;
      this.rewindTask(taskId, round, boundary, execution, round === 1 ? prompt : undefined);
      this.appendTaskTranscript({ taskId, round, role: "user", content: prompt });
      const task = this.getTask(taskId)!;
      const events: Record<string, unknown>[] = [];
      if (round === 1 && task.isolation === "worktree" && task.worktreePath && task.branchName && task.baseRef) {
        events.push({ type: "worktree.created", taskId, worktreePath: task.worktreePath, branch: task.branchName, baseRef: task.baseRef });
      }
      if (round > 1) events.push({ type: "task.follow_up", taskId, prompt, round, attachmentIds: execution.attachmentIds });
      events.push({ type: "task.turn_edited", taskId, round });
      return events.map(event => ({ event, seq: this.appendTaskEvent(taskId, event) }));
    })();
  }

  /**
   * 编辑某一轮：删除该轮及之后的轮次、事件与对话记录，把任务回退到这一轮重新执行。
   * `eventBoundarySeq` 是该轮起始事件的 seq（第 1 轮传 0）；第 1 轮同时更新任务原文。
   */
  public rewindTask(
    id: string,
    round: number,
    eventBoundarySeq: number,
    execution: TaskRoundExecution,
    prompt?: string
  ): void {
    this.db.transaction(() => {
      const changed = this.db
        .prepare(
          "UPDATE tasks SET round = ?, status = 'queued', claimed_by = NULL, prompt = COALESCE(?, prompt), updated_at = ? WHERE id = ? AND status NOT IN ('running', 'queued')"
        )
        .run(round, prompt ?? null, Date.now(), id);
      if (!changed.changes) throw new Error("任务状态已变化，请刷新后再编辑");
      this.db.prepare("DELETE FROM task_rounds WHERE task_id = ? AND round >= ?").run(id, round);
      this.db.prepare("DELETE FROM task_checkpoints WHERE task_id = ? AND round >= ?").run(id, round);
      // Editing chat must never erase proof of an already executed Git operation.
      if (this.db.prepare("SELECT 1 FROM task_attempts WHERE task_id = ? AND status = 'running' AND intent IS NOT NULL").get(id)) {
        throw new Error("任务结算尚未完成，请先核对结果");
      }
      this.resetGroupBoardSubmission(id);
      this.db.prepare("DELETE FROM task_transcript WHERE task_id = ? AND round >= ?").run(id, round);
      this.db.prepare("DELETE FROM task_events WHERE task_id = ? AND seq >= ?").run(id, eventBoundarySeq);
      this.db.prepare("DELETE FROM task_followups WHERE task_id = ?").run(id);
      this.db.prepare("DELETE FROM task_vision WHERE task_id = ? AND round >= ?").run(id, round);
      this.db.prepare("DELETE FROM task_artifacts WHERE task_id = ? AND round >= ?").run(id, round);
      this.db
        .prepare("INSERT OR REPLACE INTO task_rounds (task_id, round, execution) VALUES (?, ?, ?)")
        .run(id, round, JSON.stringify(execution));
    })();
  }

  /** 云端历史同步：读取任务全部轮次；execution 由同步层做字段白名单与脱敏。 */
  public listTaskRoundsForSync(taskId: string): Array<{ round: number; execution: string }> {
    return this.db
      .prepare("SELECT round, execution FROM task_rounds WHERE task_id = ? ORDER BY round ASC")
      .all(taskId) as Array<{ round: number; execution: string }>;
  }

  public queueTaskFollowUp(id: string, previousRound: number, execution: TaskRoundExecution): number {
    return this.db.transaction(() => {
      const changed = this.db.prepare(
        "UPDATE tasks SET round = round + 1, status = 'queued', claimed_by = NULL, updated_at = ? WHERE id = ? AND round = ? AND status NOT IN ('running', 'queued')"
      ).run(Date.now(), id, previousRound);
      if (!changed.changes) throw new Error("任务状态已变化，请刷新后续跑");
      this.resetGroupBoardSubmission(id);
      const round = previousRound + 1;
      this.saveTaskRound(id, round, execution);
      return round;
    })();
  }

  public updateTaskStatus(id: string, status: TaskRow["status"]) {
    this.db.prepare("UPDATE tasks SET status = ?, updated_at = ? WHERE id = ?").run(status, Date.now(), id);
  }

  // ---------- 执行中追问排队 ----------

  private followUpRow(row: FollowUpRow): QueuedFollowUp {
    return {
      context: row.prompt_context ? JSON.parse(row.prompt_context) : undefined,
      id: row.id,
      taskId: row.task_id,
      prompt: row.prompt,
      expertId: row.expert_id ?? undefined,
      attachmentIds: JSON.parse(row.attachment_ids) as string[],
      modelChoice: row.model_choice ? (JSON.parse(row.model_choice) as TaskModelChoice) : undefined,
      createdAt: row.created_at
    };
  }

  /** 入队一条追问，返回队列记录（id 供移动端编辑 / 删除 / 置顶） */
  public enqueueFollowUp(taskId: string, input: Omit<QueuedFollowUp, "id" | "taskId" | "createdAt">): QueuedFollowUp {
    const result = this.db.prepare(
      "INSERT INTO task_followups (task_id, prompt, prompt_context, expert_id, attachment_ids, model_choice, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)"
    ).run(
      taskId,
      input.prompt,
      input.context ? JSON.stringify(input.context) : null,
      input.expertId ?? null,
      JSON.stringify(input.attachmentIds ?? []),
      input.modelChoice ? JSON.stringify(input.modelChoice) : null,
      Date.now()
    );
    return this.getQueuedFollowUp(taskId, Number(result.lastInsertRowid))!;
  }

  public countQueuedFollowUps(taskId: string): number {
    const row = this.db.prepare("SELECT COUNT(*) AS n FROM task_followups WHERE task_id = ?").get(taskId) as { n: number };
    return row.n;
  }

  /** 取出并删除最早的一条排队追问 */
  public shiftQueuedFollowUp(taskId: string): QueuedFollowUp | undefined {
    const row = this.db.prepare(
      "SELECT id, task_id, prompt, prompt_context, expert_id, attachment_ids, model_choice, created_at FROM task_followups WHERE task_id = ? ORDER BY COALESCE(sort_order, id) ASC, id ASC LIMIT 1"
    ).get(taskId) as FollowUpRow | undefined;
    if (!row) return undefined;
    this.db.prepare("DELETE FROM task_followups WHERE id = ?").run(row.id);
    return this.followUpRow(row);
  }

  public clearQueuedFollowUps(taskId: string) {
    this.db.prepare("DELETE FROM task_followups WHERE task_id = ?").run(taskId);
  }

  public listQueuedFollowUps(taskId: string): QueuedFollowUp[] {
    const rows = this.db
      .prepare("SELECT id, task_id, prompt, prompt_context, expert_id, attachment_ids, model_choice, created_at FROM task_followups WHERE task_id = ? ORDER BY COALESCE(sort_order, id) ASC, id ASC")
      .all(taskId) as FollowUpRow[];
    return rows.map((row) => this.followUpRow(row));
  }

  public getQueuedFollowUp(taskId: string, id: number): QueuedFollowUp | undefined {
    const row = this.db
      .prepare("SELECT id, task_id, prompt, prompt_context, expert_id, attachment_ids, model_choice, created_at FROM task_followups WHERE task_id = ? AND id = ?")
      .get(taskId, id) as FollowUpRow | undefined;
    return row ? this.followUpRow(row) : undefined;
  }

  public updateQueuedFollowUp(taskId: string, id: number, prompt: string): boolean {
    return this.db
      .prepare("UPDATE task_followups SET prompt = ? WHERE task_id = ? AND id = ?")
      .run(prompt, taskId, id).changes > 0;
  }

  public deleteQueuedFollowUp(taskId: string, id: number): boolean {
    return this.db.prepare("DELETE FROM task_followups WHERE task_id = ? AND id = ?").run(taskId, id).changes > 0;
  }

  /** 将当前任务的所有排队追问合并为一条（保留最新元数据），便于「一键发送」时让 AI 一次性处理最新消息队列 */
  public collapseQueuedFollowUps(taskId: string): QueuedFollowUp | undefined {
    return this.db.transaction(() => {
      const items = this.listQueuedFollowUps(taskId);
      if (items.length <= 1) return items[0];
      const latest = items[items.length - 1];
      // Never let the last local message upgrade an earlier remote, Bot, or differently owned prompt.
      const context = latest.context && { ...latest.context };
      if (context && items.some(item => item.context?.guidanceOwner !== context.guidanceOwner)) {
        delete context.guidanceOwner;
      }
      if (context && items.some(item => item.context?.desktopOwner !== context.guidanceOwner)) {
        delete context.desktopOwner;
      }
      const mergedPrompt = items.map((item) => item.prompt.trim()).filter(Boolean).join("\n\n");
      const mergedAttachments = [...new Set(items.flatMap((item) => item.attachmentIds ?? []))].slice(0, 4);
      this.db.prepare("DELETE FROM task_followups WHERE task_id = ?").run(taskId);
      return this.enqueueFollowUp(taskId, {
        prompt: mergedPrompt,
        context,
        expertId: latest.expertId,
        attachmentIds: mergedAttachments,
        modelChoice: latest.modelChoice
      });
    })();
  }

  /** 移到队首：重排独立 sort_order，不改自增 id、不影响已取出的历史记录 */
  public prioritizeQueuedFollowUp(taskId: string, id: number): boolean {
    return this.db.transaction(() => {
      const items = this.listQueuedFollowUps(taskId);
      const index = items.findIndex((item) => item.id === id);
      if (index < 0) return false;
      if (index === 0) return true;
      const reordered = [items[index], ...items.slice(0, index), ...items.slice(index + 1)];
      const update = this.db.prepare("UPDATE task_followups SET sort_order = ? WHERE task_id = ? AND id = ?");
      reordered.forEach((item, position) => update.run(position + 1, taskId, item.id));
      return true;
    })();
  }

  public listTasks(limit = 50) {
    // 最近活跃优先：老会话里再发一条消息（updated_at 被刷新）也会排回最前面，
    // 同时也避免续跑过的老任务因为 created_at 太早被 limit 截掉。
    return this.db
      .prepare(
        `${TASK_SELECT} WHERE archived_at IS NULL ORDER BY (CASE WHEN updated_at > created_at THEN updated_at ELSE created_at END) DESC, created_at DESC LIMIT ?`
      )
      .all(limit);
  }

  /** Cleanup must not mistake a task outside the sidebar's existing limit for an orphan. */
  public listTaskWorktrees(): Pick<TaskRow, "id" | "status" | "worktreePath" | "worktreeState" | "updatedAt">[] {
    return this.db.prepare(
      "SELECT id, status, worktree_path as worktreePath, worktree_state as worktreeState, updated_at as updatedAt FROM tasks WHERE worktree_path IS NOT NULL"
    ).all() as Pick<TaskRow, "id" | "status" | "worktreePath" | "worktreeState" | "updatedAt">[];
  }

  /** Select candidate IDs only. The paired client still needs a live scope and matching receipt. */
  public listBotReviewCandidates() {
    return this.db.prepare(`SELECT t.id AS taskId
      FROM bot_run_receipts r JOIN bot_runs b ON b.id=r.run_id
      JOIN task_checkpoints c ON c.attempt_id=r.attempt_id AND c.task_id=b.task_id
      JOIN tasks t ON t.id=c.task_id AND t.round=c.round AND t.bot_id=b.bot_id
      WHERE t.archived_at IS NULL AND t.group_id IS NULL AND t.status='completed' AND b.status='completed'
        AND NOT EXISTS (SELECT 1 FROM github_check_sources g WHERE g.run_id=b.id AND g.superseded=1)
      ORDER BY r.decision IS NULL DESC, b.updated_at DESC, r.id DESC LIMIT 200`).all() as { taskId: string }[];
  }

  /** 已归档任务（设置页「已归档会话」）；按归档时间倒序 */
  public listArchivedTasks(limit = 100) {
    return this.db
      .prepare(`${TASK_SELECT} WHERE archived_at IS NOT NULL ORDER BY archived_at DESC LIMIT ?`)
      .all(limit);
  }

  /** 归档 / 取消归档（archived = false 时同时清掉归档时间） */
  public setTaskArchived(id: string, archived: boolean): boolean {
    return (
      this.db
        .prepare("UPDATE tasks SET archived_at = ?, updated_at = ? WHERE id = ?")
        .run(archived ? Date.now() : null, Date.now(), id).changes > 0
    );
  }

  /**
   * 进程重启后的任务恢复语义：
   * - running → interrupted（执行现场已丢失）
   * - queued 且已被认领 → 释放认领、保留 queued（回到共享队列等待重新派发）
   * - queued 未认领 → 原样保留（持久化积压任务跨重启存活，由派发泵恢复消化）
   */
  public listRunningTaskIds(): string[] {
    return (this.db.prepare("SELECT id FROM tasks WHERE status = 'running'").all() as Array<{ id: string }>).map((row) => row.id);
  }

  public markRunningTasksInterrupted(): number {
    this.db.prepare("UPDATE tasks SET claimed_by = NULL, updated_at = ? WHERE status = 'queued' AND claimed_by IS NOT NULL").run(Date.now());
    return this.db.prepare("UPDATE tasks SET status = 'interrupted', updated_at = ? WHERE status = 'running'").run(Date.now()).changes;
  }

  // ---------- 共享任务队列：入队 / 原子认领 / 释放 ----------

  /** 待认领队列：queued 且未被认领，按优先级降序、入队时间升序 */
  public listQueueTasks(limit = 100): TaskRow[] {
    return this.db
      .prepare(
        `${TASK_SELECT} WHERE status = 'queued' AND claimed_by IS NULL AND archived_at IS NULL ORDER BY priority DESC, created_at ASC LIMIT ?`
      )
      .all(limit) as TaskRow[];
  }

  /**
   * 原子认领下一个可执行任务（单条 UPDATE 的条件即互斥锁，better-sqlite3 同步执行保证无竞态）。
   * 若指定 leaseTtlMs，则为本次认领授予租约与递增 lease_epoch（到期自动可被重新认领）。
   */
  public claimNextTask(
    workerId: string,
    excludeIds: string[],
    onlyAuto: boolean,
    leaseOpts?: { leaseToken?: string; leaseTtlMs?: number }
  ): TaskRow | undefined {
    const placeholders = excludeIds.map(() => "?").join(",");
    const notIn = excludeIds.length > 0 ? `AND id NOT IN (${placeholders})` : "";
    const modeCond = onlyAuto ? "AND claim_mode = 'auto'" : "";
    const now = Date.now();
    const leaseToken = leaseOpts?.leaseToken ?? null;
    const leaseExpiresAt = leaseOpts?.leaseTtlMs ? now + leaseOpts.leaseTtlMs : null;
    const tx = this.db.transaction((): TaskRow | undefined => {
      // 先回收已过期但尚未开跑的本地认领租约
      this.db
        .prepare(
          "UPDATE tasks SET claimed_by = NULL, lease_token = NULL, lease_expires_at = NULL, updated_at = ? WHERE status = 'queued' AND lease_expires_at IS NOT NULL AND lease_expires_at <= ?"
        )
        .run(now, now);
      const next = this.db
        .prepare(
          `SELECT id FROM tasks WHERE status = 'queued' AND claimed_by IS NULL ${modeCond} ${notIn}
           ORDER BY priority DESC, created_at ASC LIMIT 1`
        )
        .get(...excludeIds) as { id: string } | undefined;
      if (!next) return undefined;
      const changed = this.db
        .prepare(
          "UPDATE tasks SET claimed_by = ?, lease_token = ?, lease_expires_at = ?, lease_epoch = lease_epoch + 1, updated_at = ? WHERE id = ? AND status = 'queued' AND claimed_by IS NULL"
        )
        .run(workerId, leaseToken, leaseExpiresAt, now, next.id).changes;
      return changed === 1 ? this.getTask(next.id) : undefined;
    });
    return tx();
  }

  /** 定向认领指定任务（Web 队列卡片点选认领），条件更新保证原子性 */
  public claimTaskById(
    id: string,
    workerId: string,
    leaseOpts?: { leaseToken?: string; leaseTtlMs?: number }
  ): boolean {
    const now = Date.now();
    const leaseToken = leaseOpts?.leaseToken ?? null;
    const leaseExpiresAt = leaseOpts?.leaseTtlMs ? now + leaseOpts.leaseTtlMs : null;
    return (
      this.db
        .prepare(
          `UPDATE tasks
           SET claimed_by = ?, lease_token = ?, lease_expires_at = ?, lease_epoch = lease_epoch + 1, updated_at = ?
           WHERE id = ? AND status = 'queued'
             AND (claimed_by IS NULL OR (lease_expires_at IS NOT NULL AND lease_expires_at <= ?))`
        )
        .run(workerId, leaseToken, leaseExpiresAt, now, id, now).changes === 1
    );
  }

  /** 本地租约续租（fencing 校验 leaseToken，防过期认领者误续） */
  public renewTaskLease(id: string, leaseToken: string, leaseTtlMs: number): { renewed: boolean; leaseExpiresAt?: number; leaseEpoch?: number } {
    const now = Date.now();
    const nextExpiresAt = now + leaseTtlMs;
    const changed = this.db
      .prepare(
        `UPDATE tasks
         SET lease_expires_at = ?, updated_at = ?
         WHERE id = ? AND lease_token = ? AND status IN ('queued', 'running')
           AND (lease_expires_at IS NULL OR lease_expires_at > ?)`
      )
      .run(nextExpiresAt, now, id, leaseToken, now).changes;
    if (changed !== 1) return { renewed: false };
    const row = this.getTask(id);
    return { renewed: true, leaseExpiresAt: nextExpiresAt, leaseEpoch: row?.leaseEpoch ?? 0 };
  }

  /** 回收所有过期的本地 queued 认领租约，返回被回收的任务列表 */
  public reapExpiredLocalLeases(now = Date.now()): Array<{ id: string; previousWorkerId: string | null; leaseEpoch: number }> {
    const tx = this.db.transaction(() => {
      const expired = this.db
        .prepare(
          `SELECT id, claimed_by as previousWorkerId, lease_epoch as leaseEpoch
           FROM tasks
           WHERE status = 'queued' AND claimed_by IS NOT NULL
             AND lease_expires_at IS NOT NULL AND lease_expires_at <= ?`
        )
        .all(now) as Array<{ id: string; previousWorkerId: string | null; leaseEpoch: number }>;
      if (expired.length === 0) return [];
      this.db
        .prepare(
          `UPDATE tasks
           SET claimed_by = NULL, lease_token = NULL, lease_expires_at = NULL, updated_at = ?
           WHERE status = 'queued' AND claimed_by IS NOT NULL
             AND lease_expires_at IS NOT NULL AND lease_expires_at <= ?`
        )
        .run(now, now);
      return expired;
    });
    return tx();
  }

  /** 释放认领回队列（仅限尚未开跑的 queued 任务） */
  public releaseClaim(id: string): boolean {
    return this.db
      .prepare(
        "UPDATE tasks SET claimed_by = NULL, lease_token = NULL, lease_expires_at = NULL, updated_at = ? WHERE id = ? AND status = 'queued' AND claimed_by IS NOT NULL"
      )
      .run(Date.now(), id).changes === 1;
  }

  /** 某任务派生的子任务列表（task.query 无参时按父任务聚合） */
  public listChildTasks(parentTaskId: string): TaskRow[] {
    return this.db.prepare(`${TASK_SELECT} WHERE parent_task_id = ? ORDER BY created_at ASC`).all(parentTaskId) as TaskRow[];
  }

  /** 追加任务事件到回放缓冲，返回全局递增 seq */
  public appendTaskEvent(taskId: string, event: Record<string, unknown>): number {
    const res = this.db
      .prepare("INSERT INTO task_events (task_id, event_json, created_at) VALUES (?, ?, ?)")
      .run(taskId, JSON.stringify(event), Date.now());
    return Number(res.lastInsertRowid);
  }

  /** Read just the latest lifecycle marker. Renames, queue updates and timing events must not erase a question. */
  public lastInputEvent(taskId: string): Record<string, unknown> | undefined {
    const row = this.db.prepare(`SELECT event_json FROM task_events WHERE task_id = ?
      AND json_extract(event_json, '$.type') IN ('task.finished','task.started','task.follow_up','task.round_recalled','task.turn_edited')
      ORDER BY seq DESC LIMIT 1`).get(taskId) as { event_json: string } | undefined;
    return row ? JSON.parse(row.event_json) : undefined;
  }

  /** 最近事件 / 向更早翻页：内部倒序取 limit+1，返回仍按 seq 升序，避免客户端再猜测顺序 */
  public getTaskEventPage(params: { taskId: string; beforeSeq?: number; limit?: number }) {
    const limit = Math.max(1, Math.min(params.limit ?? 200, 500));
    const beforeSeq = params.beforeSeq && params.beforeSeq > 0 ? params.beforeSeq : Number.MAX_SAFE_INTEGER;
    const rows = this.db
      .prepare(
        "SELECT seq, task_id, event_json, created_at FROM task_events WHERE task_id = ? AND seq < ? ORDER BY seq DESC LIMIT ?"
      )
      .all(params.taskId, beforeSeq, limit + 1) as { seq: number; task_id: string; event_json: string; created_at: number }[];
    const hasMore = rows.length > limit;
    const page = rows.slice(0, limit).reverse();
    const events = page.map((r) => ({
      seq: r.seq,
      taskId: r.task_id,
      event: JSON.parse(r.event_json) as Record<string, unknown>,
      createdAt: r.created_at
    }));
    return {
      events,
      hasMore,
      nextBeforeSeq: hasMore && events.length > 0 ? events[0].seq : null,
      firstSeq: events[0]?.seq ?? null,
      lastSeq: events[events.length - 1]?.seq ?? null
    };
  }

  public getTaskEvents(params: { taskId?: string; sinceSeq?: number; limit?: number }) {
    const sinceSeq = params.sinceSeq ?? 0;
    const limit = Math.min(params.limit ?? 500, 2000);
    const rows = params.taskId
      ? this.db
          .prepare("SELECT seq, task_id, event_json, created_at FROM task_events WHERE task_id = ? AND seq > ? ORDER BY seq ASC LIMIT ?")
          .all(params.taskId, sinceSeq, limit)
      : this.db
          .prepare("SELECT seq, task_id, event_json, created_at FROM task_events WHERE seq > ? ORDER BY seq ASC LIMIT ?")
          .all(sinceSeq, limit);
    return (rows as { seq: number; task_id: string; event_json: string; created_at: number }[]).map((r) => ({
      seq: r.seq,
      taskId: r.task_id,
      event: JSON.parse(r.event_json) as Record<string, unknown>,
      createdAt: r.created_at
    }));
  }

  /** 分页读取单个任务的全部事件（供续跑上下文与子任务结果汇总，避免超过 2000 条被截断） */
  public getAllTaskEvents(taskId: string, maxRows = 50_000) {
    const all: Array<{ seq: number; taskId: string; event: Record<string, unknown>; createdAt: number }> = [];
    let sinceSeq = 0;
    while (all.length < maxRows) {
      const batch = this.getTaskEvents({ taskId, sinceSeq, limit: Math.min(2000, maxRows - all.length) });
      if (batch.length === 0) break;
      all.push(...batch);
      if (batch.length < 2000) break;
      const nextSeq = batch[batch.length - 1].seq;
      if (nextSeq <= sinceSeq) break;
      sinceSeq = nextSeq;
    }
    return all;
  }

  /** A filtered-out event still consumes its cursor. Only an explicit pruning watermark indicates a gap. */
  public getTaskEventWindow(params: { taskId?: string; sinceSeq?: number; limit?: number }) {
    const sinceSeq = Math.max(0, Math.trunc(params.sinceSeq || 0));
    const limit = Math.max(1, Math.min(Math.trunc(params.limit || 500), 2000));
    const rows = this.getTaskEvents({ ...params, sinceSeq, limit });
    const nextSinceSeq = rows.at(-1)?.seq ?? sinceSeq;
    const hasMore = rows.length === limit && this.getTaskEvents({ taskId: params.taskId, sinceSeq: nextSinceSeq, limit: 1 }).length > 0;
    const watermark = (params.taskId
      ? this.db.prepare("SELECT pruned_to AS floor FROM task_event_watermarks WHERE task_id = ?").get(params.taskId)
      : this.db.prepare("SELECT MAX(pruned_to) AS floor FROM task_event_watermarks").get()) as { floor: number | null } | undefined;
    const historyPruned = sinceSeq < (watermark?.floor ?? 0);
    const task = historyPruned && params.taskId ? this.getTask(params.taskId) : undefined;
    return { events: rows, hasMore, nextSinceSeq, historyPruned,
      snapshot: task ? { taskId: task.id, status: task.status, round: task.round, headSeq: this.getMaxTaskEventSeq() } : undefined };
  }

  /** Bound stream text without dropping the current question, terminal receipt, or unresolved approval. */
  public pruneTaskEvents(maxRows: number) {
    this.db.transaction(() => {
      const cutoff = this.getMaxTaskEventSeq() - Math.max(1, maxRows);
      if (cutoff < 1) return;
      this.db.exec("CREATE TEMP TABLE IF NOT EXISTS prune_events(seq INTEGER PRIMARY KEY, task_id TEXT NOT NULL)");
      this.db.prepare(`INSERT INTO prune_events(seq,task_id)
        SELECT seq,task_id FROM task_events WHERE seq <= ?
          AND seq NOT IN (
            SELECT MAX(e.seq) FROM task_events e JOIN tasks t ON t.id = e.task_id
            WHERE json_extract(e.event_json,'$.type') IN (
              'task.finished','task.started','task.follow_up','task.turn_edited','task.round_recalled',
              'worktree.committed','worktree.applied','worktree.discarded')
            GROUP BY e.task_id, CASE json_extract(e.event_json,'$.type')
              WHEN 'task.turn_edited' THEN 'edit' WHEN 'task.round_recalled' THEN 'recall'
              WHEN 'worktree.committed' THEN 'commit' WHEN 'worktree.applied' THEN 'delivery'
              WHEN 'worktree.discarded' THEN 'delivery' ELSE 'state' END
          )
          AND NOT EXISTS (SELECT 1 FROM approvals a WHERE a.id = json_extract(task_events.event_json,'$.approvalId')
            AND a.status = 'pending')`).run(cutoff);
      this.db.exec(`INSERT INTO task_event_watermarks(task_id, pruned_to)
          SELECT task_id,MAX(seq) FROM prune_events GROUP BY task_id
          ON CONFLICT(task_id) DO UPDATE SET pruned_to = MAX(pruned_to,excluded.pruned_to);
        DELETE FROM task_events WHERE seq IN (SELECT seq FROM prune_events);
        DELETE FROM prune_events;`);
    })();
  }

  /** 当前回放缓冲的最大 seq（远控订阅返回 headSeq 用；空表为 0） */
  public getMaxTaskEventSeq(): number {
    const row = this.db.prepare("SELECT MAX(seq) AS seq FROM task_events").get() as { seq: number | null } | undefined;
    return row?.seq === null || row?.seq === undefined ? 0 : Number(row.seq);
  }

  public getApproval(approvalId: string): { taskId: string; actionType: string; status: string } | undefined {
    const row = this.db
      .prepare("SELECT task_id as taskId, action_type as actionType, status FROM approvals WHERE id = ?")
      .get(approvalId) as { taskId: string; actionType: string; status: string } | undefined;
    return row;
  }

  public listPendingApprovals() {
    const rows = this.db
      .prepare("SELECT id, task_id, action_type, summary, payload, created_at FROM approvals WHERE status = 'pending' ORDER BY created_at ASC")
      .all() as { id: string; task_id: string; action_type: string; summary: string; payload: string; created_at: number }[];
    return rows.map((r) => ({
      approvalId: r.id,
      taskId: r.task_id,
      actionType: r.action_type,
      summary: r.summary,
      payload: JSON.parse(r.payload),
      createdAt: r.created_at
    }));
  }

  /** 进程重启后，过期上一进程遗留的挂起审批（内存 Promise 已丢失，无法再被唤醒），返回被过期的审批。 */
  public expireStaleApprovalRecords(): Array<{ approvalId: string; taskId: string; actionType: string; payload: Record<string, unknown> }> {
    const pending = this.listPendingApprovals();
    const result = this.db
      .prepare("UPDATE approvals SET status = 'expired', resolved_by = 'daemon-restart', resolved_at = ? WHERE status = 'pending'")
      .run(Date.now());
    if (result.changes === 0) return [];
    return pending.map((approval) => ({
      approvalId: approval.approvalId,
      taskId: approval.taskId,
      actionType: approval.actionType,
      payload: approval.payload
    }));
  }

  public expireStaleApprovals(): number {
    return this.expireStaleApprovalRecords().length;
  }

  // ---------- 访问鉴权（本机密码 + 会话 Token） ----------

  public getAuthCredential(): { password_hash: string; salt: string } | undefined {
    return this.db
      .prepare("SELECT password_hash, salt FROM auth_credential WHERE id = 1")
      .get() as { password_hash: string; salt: string } | undefined;
  }

  public setAuthCredential(passwordHash: string, salt: string) {
    const now = Date.now();
    this.db
      .prepare(
        `INSERT INTO auth_credential (id, password_hash, salt, created_at, updated_at)
         VALUES (1, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           password_hash = excluded.password_hash,
           salt = excluded.salt,
           updated_at = excluded.updated_at`
      )
      .run(passwordHash, salt, now, now);
  }

  public createAuthSession(row: { tokenHash: string; deviceName: string; expiresAt: number }) {
    const now = Date.now();
    this.db
      .prepare(
        "INSERT INTO auth_sessions (token_hash, device_name, created_at, expires_at, last_seen_at) VALUES (?, ?, ?, ?, ?)"
      )
      .run(row.tokenHash, row.deviceName, now, row.expiresAt, now);
  }

  public getAuthSession(tokenHash: string): { device_name: string; expires_at: number } | undefined {
    return this.db
      .prepare("SELECT device_name, expires_at FROM auth_sessions WHERE token_hash = ?")
      .get(tokenHash) as { device_name: string; expires_at: number } | undefined;
  }

  public touchAuthSession(tokenHash: string) {
    this.db.prepare("UPDATE auth_sessions SET last_seen_at = ? WHERE token_hash = ?").run(Date.now(), tokenHash);
  }

  public deleteAuthSession(tokenHash: string): number {
    return this.db.prepare("DELETE FROM auth_sessions WHERE token_hash = ?").run(tokenHash).changes;
  }

  public deleteAllAuthSessions(): number {
    return this.db.prepare("DELETE FROM auth_sessions").run().changes;
  }

  public pruneExpiredAuthSessions(): number {
    return this.db.prepare("DELETE FROM auth_sessions WHERE expires_at <= ?").run(Date.now()).changes;
  }

  // ---------- 后台长命令 Job ----------

  public createJob(record: { id: string; taskId: string; workspacePath: string; command: string; pid: number | null; logPath: string }) {
    const now = Date.now();
    this.db
      .prepare("INSERT INTO jobs (id, task_id, workspace_path, command, pid, status, log_path, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 'running', ?, ?, ?)")
      .run(record.id, record.taskId, record.workspacePath, record.command, record.pid, record.logPath, now, now);
  }

  public updateJob(id: string, status: string, exitCode: number | null) {
    this.db.prepare("UPDATE jobs SET status = ?, exit_code = ?, updated_at = ? WHERE id = ?").run(status, exitCode, Date.now(), id);
  }

  public getJob(id: string): JobRow | undefined {
    return this.db.prepare(`${JOB_SELECT} WHERE id = ?`).get(id) as JobRow | undefined;
  }

  public listJobs(taskId?: string, limit = 50): JobRow[] {
    return (taskId
      ? this.db.prepare(`${JOB_SELECT} WHERE task_id = ? ORDER BY created_at DESC LIMIT ?`).all(taskId, limit)
      : this.db.prepare(`${JOB_SELECT} ORDER BY created_at DESC LIMIT ?`).all(limit)) as JobRow[];
  }

  public listRunningJobs(): JobRow[] {
    return this.db.prepare(`${JOB_SELECT} WHERE status IN ('running', 'terminating')`).all() as JobRow[];
  }

  // ---------- 多文件夹项目注册 ----------

  public addProject(path: string, name: string) {
    this.db
      .prepare("INSERT INTO projects (path, name, created_at) VALUES (?, ?, ?) ON CONFLICT(path) DO UPDATE SET name = excluded.name")
      .run(path, name, Date.now());
  }

  public removeProject(path: string): boolean {
    return this.db.prepare("DELETE FROM projects WHERE path = ?").run(path).changes > 0;
  }

  public listProjects(): { path: string; name: string; createdAt: number }[] {
    return this.db
      .prepare("SELECT path, name, created_at as createdAt FROM projects ORDER BY created_at ASC")
      .all() as { path: string; name: string; createdAt: number }[];
  }

  public getProject(projectPath: string): { path: string; name: string; createdAt: number } | undefined {
    return this.db.prepare("SELECT path, name, created_at AS createdAt FROM projects WHERE path = ?").get(projectPath) as
      { path: string; name: string; createdAt: number } | undefined;
  }

  // ---------- Inert, read-only project conversation snapshots ----------

  public readProjectConversationSources(projectPath: string, maxConversations: number, maxMessages: number): ProjectConversation[] {
    // Never materialize tool logs, paths, prompt envelopes, group progress, approvals or attachment payloads.
    // Native sessions without recorded ownership (including private group-member chats) are intentionally excluded.
    const limitError = () => new Error("项目对话超过本次导出的大小限制，未导出不完整副本");
    type Source = Omit<ProjectConversation, "messages" | "archived"> & { id: string; archived: number };
    const present = "content <> '' AND role IN ('user', 'assistant')";
    const groupPresent = `content <> '' AND kind = 'text' AND sender IN ('user', 'bot', 'system')
      AND NOT EXISTS (SELECT 1 FROM tasks WHERE id = group_messages.task_id AND untrusted_event <> 0)`;
    const tasks = this.db.prepare(`
      SELECT id, 'task' AS kind, COALESCE(NULLIF(TRIM(title), ''), '任务对话') AS title,
        created_at AS createdAt, updated_at AS updatedAt, archived_at IS NOT NULL AS archived
      FROM tasks WHERE workspace_path = ? AND untrusted_event = 0
        AND EXISTS (SELECT 1 FROM task_transcript WHERE task_id = tasks.id AND ${present})
      ORDER BY id LIMIT ?
    `).all(projectPath, maxConversations + 1) as Source[];
    const chats = this.db.prepare(`
      SELECT id, 'chat' AS kind, title, created_at AS createdAt, updated_at AS updatedAt,
        archived_at IS NOT NULL AS archived
      FROM chat_sessions WHERE project_path = ? AND group_id IS NULL
        AND EXISTS (SELECT 1 FROM chat_messages WHERE session_id = chat_sessions.id AND named_agent_owner IS NULL AND ${present})
      ORDER BY id LIMIT ?
    `).all(projectPath, Math.max(1, maxConversations + 1 - tasks.length)) as Source[];
    const groups = this.db.prepare(`
      SELECT id, 'group' AS kind, name AS title, created_at AS createdAt, updated_at AS updatedAt, 0 AS archived
      FROM groups WHERE project_path = ?
        AND EXISTS (SELECT 1 FROM group_messages WHERE group_id = groups.id AND ${groupPresent})
      ORDER BY id LIMIT ?
    `).all(projectPath, Math.max(1, maxConversations + 1 - tasks.length - chats.length)) as Source[];
    const sources = [...tasks, ...chats, ...groups];
    if (sources.length > maxConversations) throw limitError();
    const exportText = "CASE WHEN length(CAST(content AS BLOB)) <= 262144 THEN content END";
    const readMessages = {
      task: this.db.prepare(`SELECT role, ${exportText} AS text, created_at AS createdAt FROM task_transcript
        WHERE task_id = ? AND ${present} ORDER BY round, id LIMIT ?`),
      chat: this.db.prepare(`SELECT role, ${exportText} AS text, created_at AS createdAt FROM chat_messages
        WHERE session_id = ? AND named_agent_owner IS NULL AND ${present} ORDER BY id LIMIT ?`),
      group: this.db.prepare(`SELECT CASE WHEN sender = 'bot' THEN 'assistant' ELSE sender END AS role,
        CASE WHEN sender = 'bot' THEN NULLIF(SUBSTR(TRIM((SELECT name FROM bots WHERE id = group_messages.bot_id)), 1, 60), '') END AS author,
        ${exportText} AS text, created_at AS createdAt FROM group_messages
        WHERE group_id = ? AND ${groupPresent} ORDER BY id LIMIT ?`)
    };
    let remainingMessages = maxMessages;
    let totalBytes = 0;
    const textByteLimit = 4 * 1024 * 1024;
    const snapshot: ProjectConversation[] = [];
    for (const { id, archived, ...source } of sources) {
      const messages = [];
      for (const row of readMessages[source.kind].iterate(id, remainingMessages + 1) as Iterable<ProjectConversationMessage>) {
        if (typeof row.text !== "string") throw limitError();
        totalBytes += Buffer.byteLength(row.text, "utf8");
        if (--remainingMessages < 0 || totalBytes > textByteLimit) throw limitError();
        const { author, ...message } = row;
        messages.push(author ? { ...message, author } : message);
      }
      snapshot.push({ ...source, archived: archived === 1, messages });
    }
    return snapshot;
  }

  public projectConversationFingerprints(projectPath: string, records: readonly { fingerprint: string }[]): Set<string> {
    const select = this.db.prepare("SELECT 1 FROM project_conversation_snapshots WHERE project_path = ? AND fingerprint = ?");
    return new Set(records.filter(({ fingerprint }) => select.get(projectPath, fingerprint)).map(({ fingerprint }) => fingerprint));
  }

  public storeProjectConversationSnapshots(projectPath: string, records: readonly {
    fingerprint: string; conversation: ProjectConversation;
  }[]): ProjectConversationImportResult {
    return this.db.transaction(() => {
      if (!this.getProject(projectPath)) throw new Error("只能导入到已登记项目");
      const now = Date.now();
      const insert = this.db.prepare(`
        INSERT INTO project_conversation_snapshots
          (id, project_path, fingerprint, kind, title, created_at, updated_at, archived, message_count, messages_json, imported_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(project_path, fingerprint) DO NOTHING
      `);
      let added = 0;
      for (const { fingerprint, conversation } of records) {
        added += insert.run(`pc_${randomUUID()}`, projectPath, fingerprint, conversation.kind,
          conversation.title, conversation.createdAt, conversation.updatedAt, conversation.archived ? 1 : 0,
          conversation.messages.length, JSON.stringify(conversation.messages), now).changes;
      }
      return { added, skipped: records.length - added };
    }).immediate();
  }

  public listImportedProjectConversations(projectPath: string, limit: number, before?: number): ProjectConversationSummary[] {
    const where = before === undefined ? "project_path = ?" : "project_path = ? AND rowid < ?";
    const args = before === undefined ? [projectPath, limit] : [projectPath, before, limit];
    return (this.db.prepare(`${PROJECT_CONVERSATION_SELECT} FROM project_conversation_snapshots
      WHERE ${where} ORDER BY rowid DESC LIMIT ?`).all(...args) as StoredProjectConversation[])
      .map(({ archived, ...row }) => ({ ...row, archived: archived === 1 }));
  }

  public readImportedProjectConversation(projectPath: string, id: string): ProjectConversationSnapshot | undefined {
    const row = this.db.prepare(`${PROJECT_CONVERSATION_SELECT}, messages_json AS messagesJson
      FROM project_conversation_snapshots WHERE project_path = ? AND id = ?`).get(projectPath, id) as
      (StoredProjectConversation & { messagesJson: string }) | undefined;
    if (!row) return;
    const { archived, messagesJson, ...summary } = row;
    return { ...summary, archived: archived === 1, messages: JSON.parse(messagesJson) as ProjectConversationMessage[] };
  }

  public deleteImportedProjectConversation(projectPath: string, id: string): boolean {
    return this.db.prepare("DELETE FROM project_conversation_snapshots WHERE project_path = ? AND id = ?").run(projectPath, id).changes > 0;
  }

  // ---------- 图片附件 ----------

  public createAttachment(row: { id: string; name: string; mimeType: string; size: number; filePath: string; kind?: "image" | "document" | "artifact" }) {
    this.db
      .prepare("INSERT INTO attachments (id, name, mime_type, size, file_path, created_at, kind) VALUES (?, ?, ?, ?, ?, ?, ?)")
      .run(row.id, row.name, row.mimeType, row.size, row.filePath, Date.now(), row.kind ?? null);
  }

  public getAttachment(id: string): { id: string; name: string; mimeType: string; size: number; filePath: string; createdAt: number; kind?: "image" | "document" | "artifact" | null } | undefined {
    return this.db
      .prepare("SELECT id, name, mime_type as mimeType, size, file_path as filePath, created_at as createdAt, kind FROM attachments WHERE id = ?")
      .get(id) as { id: string; name: string; mimeType: string; size: number; filePath: string; createdAt: number; kind?: "image" | "document" | "artifact" | null } | undefined;
  }

  public linkTaskArtifact(taskId: string, round: number, attachmentId: string) {
    this.db.prepare("INSERT INTO task_artifacts (task_id, round, attachment_id, created_at) VALUES (?, ?, ?, ?)")
      .run(taskId, round, attachmentId, Date.now());
  }

  public listTaskArtifacts(taskId: string): Array<{ id: string; round: number }> {
    return this.db.prepare("SELECT attachment_id AS id, round FROM task_artifacts WHERE task_id = ? ORDER BY created_at, rowid")
      .all(taskId) as Array<{ id: string; round: number }>;
  }

  public listTaskArtifactIds(taskId: string): string[] {
    return this.listTaskArtifacts(taskId).map(({ id }) => id);
  }

  // ---------- 插件（专家技能包） ----------

  public upsertPlugin(row: { id: string; name: string; version: string; description: string; expertIds: string[]; files: string[]; source: string }) {
    this.db
      .prepare(
        `INSERT INTO plugins (id, name, version, description, expert_ids, files, source, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           name = excluded.name, version = excluded.version, description = excluded.description,
           expert_ids = excluded.expert_ids, files = excluded.files, source = excluded.source`
      )
      .run(row.id, row.name, row.version, row.description, JSON.stringify(row.expertIds), JSON.stringify(row.files), row.source, Date.now());
  }

  public getPlugin(id: string): PluginRow | undefined {
    return this.db.prepare("SELECT * FROM plugins WHERE id = ?").get(id) as PluginRow | undefined;
  }

  public listPlugins(): PluginRow[] {
    return this.db.prepare("SELECT * FROM plugins ORDER BY created_at ASC").all() as PluginRow[];
  }

  public setPluginEnabled(id: string, enabled: boolean): boolean {
    return this.db.prepare("UPDATE plugins SET enabled = ? WHERE id = ?").run(enabled ? 1 : 0, id).changes > 0;
  }

  public deletePlugin(id: string): boolean {
    return this.db.prepare("DELETE FROM plugins WHERE id = ?").run(id).changes > 0;
  }

  // ---------- 多轮对话会话 ----------

  public createChatSession(id: string, title: string, botId: string | null = null, projectPath?: string) {
    const now = Date.now();
    const registeredPath = projectPath && path.isAbsolute(projectPath) && !projectPath.includes("\0")
      ? this.getProject(path.resolve(projectPath))?.path : undefined;
    this.db.prepare("INSERT INTO chat_sessions (id, title, bot_id, project_path, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)")
      .run(id, title, botId, registeredPath ?? null, now, now);
  }

  public getOrCreateGroupBotChat(groupId: string, botId: string, title: string, newId: string): string {
    const now = Date.now();
    this.db.prepare(
      "INSERT OR IGNORE INTO chat_sessions (id, title, bot_id, group_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)"
    ).run(newId, title, botId, groupId, now, now);
    const row = this.db.prepare(
      "SELECT id FROM chat_sessions WHERE group_id = ? AND bot_id = ?"
    ).get(groupId, botId) as { id: string } | undefined;
    if (!row) throw new Error("无法打开群内 Bot 单聊");
    return row.id;
  }

  public getChatSession(id: string): ChatSessionRow | undefined {
    return this.db
      .prepare("SELECT id, title, bot_id as botId, group_id as groupId, project_path as projectPath, archived_at as archivedAt, created_at as createdAt, updated_at as updatedAt FROM chat_sessions WHERE id = ?")
      .get(id) as ChatSessionRow | undefined;
  }

  public getChatCliSession(sessionId: string, cliKind: string): string | undefined {
    const row = this.db.prepare("SELECT cli_sessions FROM chat_sessions WHERE id = ?").get(sessionId) as { cli_sessions?: string | null } | undefined;
    if (!row?.cli_sessions) return undefined;
    try {
      const map = JSON.parse(row.cli_sessions) as Record<string, unknown>;
      return typeof map[cliKind] === "string" && map[cliKind] ? map[cliKind] : undefined;
    } catch {
      return undefined;
    }
  }

  public setChatCliSession(sessionId: string, cliKind: string, cliSessionId: string): void {
    const clean = cliSessionId.trim();
    if (!clean) return;
    const row = this.db.prepare("SELECT cli_sessions FROM chat_sessions WHERE id = ?").get(sessionId) as { cli_sessions?: string | null } | undefined;
    if (!row) return;
    let map: Record<string, string> = {};
    if (row.cli_sessions) {
      try {
        map = JSON.parse(row.cli_sessions) as Record<string, string>;
      } catch {
        map = {};
      }
    }
    if (map[cliKind] === clean) return;
    map[cliKind] = clean;
    this.db.prepare("UPDATE chat_sessions SET cli_sessions = ? WHERE id = ?").run(JSON.stringify(map), sessionId);
  }

  public appendChatTurn(input: {
    sessionId: string;
    botId?: string;
    newTitle?: string;
    projectPath?: string;
    messages: NewChatMessage[];
  }) {
    return this.db.transaction(() => {
      if (input.newTitle !== undefined) this.createChatSession(input.sessionId, input.newTitle, input.botId, input.projectPath);
      return input.messages.map((message) => this.appendChatMessage({ sessionId: input.sessionId, ...message }));
    })();
  }

  public renameChatSession(id: string, title: string): boolean {
    return this.db.prepare("UPDATE chat_sessions SET title = ?, updated_at = ? WHERE id = ?").run(title, Date.now(), id).changes > 0;
  }

  public deleteChatSession(id: string): boolean {
    return this.db.transaction(() => {
      this.db.prepare("DELETE FROM chat_messages WHERE session_id = ?").run(id);
      return this.db.prepare("DELETE FROM chat_sessions WHERE id = ?").run(id).changes > 0;
    })();
  }

  /** 撤回会话中从指定消息 ID 起（含该条及之后的所有回复）的消息记录 */
  public recallChatMessagesFrom(sessionId: string, messageId: number): number {
    return this.db.transaction(() => {
      // A named-agent turn is indivisible. Recalling either half removes both.
      const pair = this.db.prepare("SELECT user_message_id FROM named_agent_runs WHERE session_id = ? AND message_id = ?")
        .get(sessionId, messageId) as { user_message_id: number } | undefined;
      const deleted = this.db
        .prepare("DELETE FROM chat_messages WHERE session_id = ? AND id >= ?")
        .run(sessionId, pair?.user_message_id ?? messageId).changes;
      if (deleted > 0) {
        this.db.prepare("UPDATE chat_sessions SET updated_at = ? WHERE id = ?").run(Date.now(), sessionId);
      }
      return deleted;
    })();
  }

  public listChatSessions(limit = 100, botId: string | null = null, owner?: string): ChatSessionInfo[] {
    return this.db
      .prepare(
        `SELECT s.id, s.title, s.bot_id as botId, s.created_at as createdAt, s.updated_at as updatedAt,
                s.project_path as projectPath, (SELECT COUNT(*) FROM chat_messages m WHERE m.session_id = s.id) as messageCount
         FROM chat_sessions s WHERE s.archived_at IS NULL AND s.group_id IS NULL AND s.bot_id IS ?
           AND NOT EXISTS (SELECT 1 FROM named_agent_runs a WHERE a.session_id = s.id AND a.owner IS NOT ?)
         ORDER BY s.updated_at DESC, s.rowid DESC LIMIT ?`
      )
      .all(botId, owner ?? null, limit) as ChatSessionInfo[];
  }

  /** 已归档会话（设置页「已归档会话」）；按归档时间倒序 */
  public listArchivedChatSessions(limit = 100, botId: string | null = null, owner?: string): ChatSessionInfo[] {
    return this.db
      .prepare(
        `SELECT s.id, s.title, s.bot_id as botId, s.created_at as createdAt, s.updated_at as updatedAt,
                s.archived_at as archivedAt, b.name as botName,
                COALESCE(s.project_path, (SELECT t.workspace_path FROM chat_messages m JOIN tasks t ON t.id = m.task_id
                          WHERE m.session_id = s.id ORDER BY m.id DESC LIMIT 1), b.project_path) as projectPath,
                (SELECT COUNT(*) FROM chat_messages m WHERE m.session_id = s.id) as messageCount
         FROM chat_sessions s LEFT JOIN bots b ON b.id = s.bot_id
         WHERE s.archived_at IS NOT NULL AND s.group_id IS NULL AND (? IS NULL OR s.bot_id = ?)
           AND NOT EXISTS (SELECT 1 FROM named_agent_runs a WHERE a.session_id = s.id AND a.owner IS NOT ?)
         ORDER BY s.archived_at DESC LIMIT ?`
      )
      .all(botId, botId, owner ?? null, limit) as ChatSessionInfo[];
  }

  public setChatSessionArchived(id: string, archived: boolean): boolean {
    return (
      this.db
        .prepare("UPDATE chat_sessions SET archived_at = ? WHERE id = ?")
        .run(archived ? Date.now() : null, id).changes > 0
    );
  }

  public appendChatMessage(row: NewChatMessage & { sessionId: string; createdAt?: number }) {
    const now = row.createdAt ?? Date.now();
    const inserted = this.db
      .prepare("INSERT INTO chat_messages (session_id, role, content, images, task_id, created_at, attachment_ids, artifact_ids) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
      .run(row.sessionId, row.role, row.content, row.images?.length ? JSON.stringify(row.images) : null, row.taskId ?? null, now, row.attachmentIds?.length ? JSON.stringify(row.attachmentIds) : null, row.artifactIds?.length ? JSON.stringify(row.artifactIds) : null);
    this.db.prepare("UPDATE chat_sessions SET updated_at = ? WHERE id = ?").run(now, row.sessionId);
    return Number(inserted.lastInsertRowid);
  }

  // No owner means ordinary model history, plugins and non-desktop clients:
  // named-agent inputs and answers must never become implicit model context.
  public getChatMessages(sessionId: string, limit = 200, namedAgentOwner?: string) {
    const rows = this.db
      .prepare("SELECT id, session_id as sessionId, role, content, images, task_id as taskId, created_at as createdAt, attachment_ids as attachmentIds, artifact_ids as artifactIds FROM chat_messages WHERE session_id = ? AND (named_agent_owner IS NULL OR named_agent_owner = ?) ORDER BY id DESC LIMIT ?")
      .all(sessionId, namedAgentOwner ?? null, limit) as ChatMessageRow[];
    return rows.reverse().map((r) => ({ ...r, images: r.images ? (JSON.parse(r.images) as string[]) : null, attachmentIds: r.attachmentIds ? JSON.parse(r.attachmentIds) as string[] : undefined, artifactIds: r.artifactIds ? JSON.parse(r.artifactIds) as string[] : undefined }));
  }

  public namedAgentMessages(sessionId: string, owner: string, firstMessageId: number): Map<number, NamedAgentRun> {
    const rows = this.db.prepare(`SELECT message_id, payload FROM named_agent_runs
      WHERE session_id = ? AND owner = ? AND message_id >= ? ORDER BY message_id`)
      .all(sessionId, owner, firstMessageId) as { message_id: number; payload: string }[];
    return new Map(rows.map((r) => [r.message_id, JSON.parse(r.payload) as NamedAgentRun]));
  }

  /** Prove the just-committed pair without materializing any assistant answer,
   * image data, or trailing history in the memory capture path. */
  public hasCompletedChatTextPair(sessionId: string, userId: number, assistantId: number, userText: string): boolean {
    const rows = this.db.prepare(`SELECT id, role, task_id,
      CASE WHEN role = 'user' THEN content END AS user_text,
      CASE WHEN role = 'user' THEN images IS NULL AND attachment_ids IS NULL ELSE 0 END AS text_only
      FROM chat_messages WHERE session_id = ? ORDER BY id DESC LIMIT 2`)
      .all(sessionId) as Array<{ id: number; role: string; task_id: string | null; user_text: string | null; text_only: number }>;
    const [assistant, user] = rows;
    return Boolean(assistant?.id === assistantId && assistant.role === "assistant" && !assistant.task_id
      && user?.id === userId && user.role === "user" && !user.task_id && user.text_only
      && user.user_text?.trim() === userText.trim());
  }

  // ---------- 记忆（全局 / 项目级 / 机器人级） ----------

  private assertMemorySubject(identity: MemoryIdentity): void {
    if (identity.botId !== null && !this.db.prepare("SELECT 1 FROM bots WHERE id = ?").get(identity.botId)) {
      throw new Error("机器人级记忆必须指定存在的 botId");
    }
  }

  private initMemorySearch() {
    // Standard SQLite (including the packaged Bun driver); SQL never needs to
    // understand CJK or special characters. Index keys are versioned separately
    // from original rows and are derived, not another copy of memory prose.
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS project_memory_provenance (
        memory_id TEXT PRIMARY KEY, evidence TEXT, evidence_owner TEXT, superseded_at INTEGER, superseded_by TEXT
      );
      CREATE TABLE IF NOT EXISTS project_memory_claims (
        memory_id TEXT PRIMARY KEY, path TEXT NOT NULL, group_key TEXT NOT NULL, topic TEXT NOT NULL,
        kind TEXT NOT NULL, value TEXT NOT NULL, fact_key TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS project_memory_claims_migrations (version INTEGER PRIMARY KEY);
      CREATE INDEX IF NOT EXISTS idx_project_memory_claims_scope ON project_memory_claims(path, group_key, kind, value);
      CREATE TRIGGER IF NOT EXISTS project_memory_claims_delete AFTER DELETE ON memories BEGIN
        DELETE FROM project_memory_claims WHERE memory_id=OLD.id;
      END;
      CREATE TRIGGER IF NOT EXISTS project_memory_claims_project_remove AFTER DELETE ON projects BEGIN
        DELETE FROM project_memory_claims WHERE path=OLD.path;
      END;
      CREATE INDEX IF NOT EXISTS idx_project_memory_successor ON project_memory_provenance(superseded_by) WHERE superseded_by IS NOT NULL;
      CREATE TRIGGER IF NOT EXISTS project_memory_provenance_delete AFTER DELETE ON memories BEGIN
        DELETE FROM project_memory_provenance WHERE memory_id=OLD.id;
        UPDATE project_memory_provenance SET superseded_by=NULL WHERE superseded_by=OLD.id;
      END;
      CREATE TRIGGER IF NOT EXISTS project_memory_provenance_project_remove AFTER DELETE ON projects BEGIN
        UPDATE memories SET source_task_id=NULL
        WHERE scope='project' AND project_path=OLD.path AND id IN (SELECT memory_id FROM project_memory_provenance);
        UPDATE project_memory_provenance SET evidence=CASE WHEN json_extract(evidence,'$.historicalCheck') IS NOT NULL
          THEN json_remove(evidence,'$.sources') END, evidence_owner=NULL
        WHERE memory_id IN (SELECT id FROM memories WHERE scope='project' AND project_path=OLD.path);
      END;
      CREATE TABLE IF NOT EXISTS memory_search_terms (
        scope TEXT NOT NULL,
        scope_id TEXT NOT NULL,
        term TEXT NOT NULL,
        memory_id TEXT NOT NULL,
        PRIMARY KEY (scope, scope_id, term, memory_id)
      ) WITHOUT ROWID;
      CREATE INDEX IF NOT EXISTS idx_memory_search_row ON memory_search_terms(memory_id);
      CREATE TABLE IF NOT EXISTS memory_search_rows (memory_id TEXT PRIMARY KEY, version INTEGER NOT NULL);

      CREATE TRIGGER IF NOT EXISTS memory_search_delete AFTER DELETE ON memories BEGIN
        DELETE FROM memory_search_terms WHERE memory_id = OLD.id;
        DELETE FROM memory_search_rows WHERE memory_id = OLD.id;
      END;
      CREATE TRIGGER IF NOT EXISTS memory_search_invalidate
        AFTER UPDATE OF id, scope, project_path, bot_id, content, source, pinned ON memories BEGIN
        DELETE FROM memory_search_terms WHERE memory_id = OLD.id;
        DELETE FROM memory_search_rows WHERE memory_id = OLD.id;
      END;
    `);
    this.backfillProjectMemoryClaims();
    const unindexed = "NOT EXISTS (SELECT 1 FROM memory_search_rows s WHERE s.memory_id = memories.id AND s.version = ?)";
    const first = this.db.prepare(`${MEMORY_SELECT} WHERE ${unindexed} ORDER BY id LIMIT 128`);
    const next = this.db.prepare(`${MEMORY_SELECT} WHERE id > ? AND ${unindexed} ORDER BY id LIMIT 128`);
    const index = this.memoryIndexer();
    let cursor: string | null = null;
    while (true) {
      const batch = (cursor === null
        ? first.all(MEMORY_SEARCH_INDEX_VERSION)
        : next.all(cursor, MEMORY_SEARCH_INDEX_VERSION)) as StoredMemoryRow[];
      if (!batch.length) break;
      for (const row of batch) index(parseMemoryRow(row));
      cursor = batch[batch.length - 1].id;
    }
  }

  /** Upgrade already-reviewed entries only. An exact canonical generated
   * sentence, approved provenance and no user edits are all required. */
  private backfillProjectMemoryClaims() {
    this.db.transaction(() => {
      if (this.db.prepare("SELECT 1 FROM project_memory_claims_migrations WHERE version=1").get()) return;
      const vocabulary = projectMemoryVocabulary();
      const rows = this.db.prepare(`SELECT m.id,m.project_path AS path,m.content
        FROM project_memory_provenance p JOIN memories m ON m.id=p.memory_id
        JOIN projects pr ON pr.path=m.project_path
        WHERE m.scope='project' AND m.bot_id IS NULL AND p.evidence_owner IS NOT NULL
          AND json_type(p.evidence,'$.edited')='false' AND json_array_length(p.evidence,'$.sources')>0
          AND json_type(p.evidence,'$.historicalCheck') IS NULL AND p.memory_id>?
        ORDER BY p.memory_id LIMIT 128`);
      const insert = this.db.prepare("INSERT OR IGNORE INTO project_memory_claims(memory_id,path,group_key,topic,kind,value,fact_key) VALUES (?,?,?,?,?,?,?)");
      // Only local generated facts; never inspect conversations or logs here.
      let cursor = "";
      for (;;) {
        const batch = rows.all(cursor) as { id: string; path: string; content: string }[];
        if (!batch.length) break;
        for (const row of batch) {
          const insight = vocabulary.get(row.content);
          if (!insight) continue;
          const claim = projectMemoryClaim(insight)!;
          insert.run(row.id, row.path, claim.group, claim.topic, claim.kind, claim.value, claim.factKey);
        }
        cursor = batch[batch.length - 1].id;
      }
      this.db.prepare("INSERT INTO project_memory_claims_migrations(version) VALUES (1)").run();
    }).immediate();
  }

  private memoryIndexer() {
    const remove = this.db.prepare("DELETE FROM memory_search_terms WHERE memory_id = ?");
    const register = this.db.prepare(`
      INSERT INTO memory_search_rows (memory_id, version) VALUES (?, ?)
      ON CONFLICT (memory_id) DO UPDATE SET version = excluded.version`);
    const insert = this.db.prepare("INSERT INTO memory_search_terms (scope, scope_id, term, memory_id) VALUES (?, ?, ?, ?)");
    return (row: MemoryRow) => {
      remove.run(row.id);
      register.run(row.id, MEMORY_SEARCH_INDEX_VERSION);
      let identity: MemoryIdentity;
      try { identity = memoryIdentity(row); } catch { return; }
      // Malformed legacy scopes remain manageable but must never be searched.
      if (identity.projectPath !== row.projectPath || identity.botId !== row.botId) return;
      for (const key of memoryIndexKeys({ ...row, pinned: row.pinned ? 1 : 0 })) {
        insert.run(identity.scope, identity.scopeId, key, row.id);
      }
    };
  }

  public getMemory(id: string): MemoryRow | undefined {
    const row = this.db.prepare(`${MEMORY_SELECT} WHERE id = ?`).get(id) as StoredMemoryRow | undefined;
    return row && parseMemoryRow(row);
  }

  public addMemory(row: MemoryScopeInput & { id: string; content: string; pinned?: boolean }): MemoryRow {
    const identity = memoryIdentity(row);
    const content = memoryContent(row.content);
    const now = Date.now();
    return this.db.transaction(() => {
      this.assertMemorySubject(identity);
      this.db.prepare(`
        INSERT INTO memories (id, scope, project_path, bot_id, content, content_key, pinned, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(row.id, identity.scope, identity.projectPath, identity.botId, content, memoryContentKey(content), row.pinned === true ? 1 : 0, now, now);
      const saved = this.getMemory(row.id)!;
      this.memoryIndexer()(saved);
      return saved;
    }).immediate();
  }

  /** Atomic with approval: archive only a same-project active, unpinned record.
   * An archived record is still visible locally but never goes back into recall. */
  public attachProjectMemoryProvenance(id: string, owner: string, evidence: ProjectMemoryProvenance, replaces?: { id: string; updatedAt: number }, insight?: MemorySummaryInsight): MemoryRow {
    return this.db.transaction(() => {
      const current = this.getMemory(id);
      if (current?.scope !== "project" || !current.projectPath || current.pinned || current.provenance) {
        throw new Error("该项目记忆不可附加审核来源");
      }
      if (replaces) {
        const prior = this.getMemory(replaces.id);
        if (!prior || prior.id === id || prior.scope !== "project" || prior.projectPath !== current.projectPath ||
            prior.botId !== null || prior.pinned || prior.updatedAt !== replaces.updatedAt || prior.provenance?.supersededAt !== undefined ||
            this.db.prepare("SELECT 1 FROM project_memory_provenance WHERE memory_id=? AND evidence_owner!=?").get(prior.id, owner)) {
          throw new Error("仅可替代同项目未置顶且仍生效的记忆，请刷新后重试");
        }
        this.db.prepare(`INSERT INTO project_memory_provenance(memory_id,superseded_at,superseded_by) VALUES (?,?,?)
          ON CONFLICT(memory_id) DO UPDATE SET superseded_at=excluded.superseded_at,superseded_by=excluded.superseded_by`)
          .run(prior.id, Date.now(), id);
        this.suppressMemoryCapture(prior);
      }
      this.db.prepare("INSERT INTO project_memory_provenance(memory_id,evidence,evidence_owner) VALUES (?,?,?)").run(id, JSON.stringify(evidence), owner);
      const claim = evidence.edited === false && isMemorySummaryInsight(insight) &&
        current.content === formatMemorySummaryInsight(insight) ? projectMemoryClaim(insight) : undefined;
      if (claim) this.db.prepare("INSERT INTO project_memory_claims(memory_id,path,group_key,topic,kind,value,fact_key) VALUES (?,?,?,?,?,?,?)")
        .run(id, current.projectPath, claim.group, claim.topic, claim.kind, claim.value, claim.factKey);
      return this.getMemory(id)!;
    }).immediate();
  }

  /** Automatic capture is best-effort. Dedupe and recording are one write transaction per source. */
  public addAutomaticMemories(row: MemoryScopeInput & {
    contents: readonly string[];
    sourceTaskId?: string | null;
    sourceSessionId?: string | null;
    operationId?: string;
  }): number {
    const identity = memoryIdentity(row);
    const contents = row.contents.map((item) => item.trim() ? memoryContent(item) : "").filter(Boolean);
    if (!contents.length) return 0;
    const now = Date.now();
    return this.db.transaction(() => {
      this.assertMemorySubject(identity);
      if (row.operationId) {
        const registered = this.db.prepare(`
          INSERT INTO memory_capture_operations (scope, scope_id, operation_id) VALUES (?, ?, ?)
          ON CONFLICT DO NOTHING
        `).run(identity.scope, identity.scopeId, row.operationId);
        if (!registered.changes) return 0;
      }
      const alreadyExists = this.db.prepare(`
        SELECT 1 FROM memories WHERE scope = ? AND project_path IS ? AND bot_id IS ? AND content_key = ?
        UNION ALL
        SELECT 1 FROM memory_tombstones WHERE scope = ? AND scope_id = ? AND content_key = ?
        LIMIT 1
      `);
      const insert = this.db.prepare(`
        INSERT INTO memories (id, scope, project_path, bot_id, content, content_key, source, source_task_id, source_session_id, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, 'automatic', ?, ?, ?, ?)
      `);
      const index = this.memoryIndexer();
      let count = 0;
      for (const content of contents) {
        const key = memoryContentKey(content);
        if (alreadyExists.get(identity.scope, identity.projectPath, identity.botId, key, identity.scope, identity.scopeId, key)) continue;
        const id = `mem_${randomUUID()}`;
        insert.run(id, identity.scope, identity.projectPath, identity.botId, content, key, row.sourceTaskId ?? null, row.sourceSessionId ?? null, now, now);
        index({
          id, scope: identity.scope, projectPath: identity.projectPath, botId: identity.botId,
          content, createdAt: now, updatedAt: now, source: "automatic", pinned: false,
          sourceTaskId: row.sourceTaskId ?? null, sourceSessionId: row.sourceSessionId ?? null
        });
        count++;
      }
      return count;
    }).immediate();
  }

  /** Keep the previous call shape for existing integrations. */
  public updateMemory(id: string, patch: string | { content?: string; pinned?: boolean }): boolean {
    const changes = typeof patch === "string" ? { content: patch } : patch;
    const content = changes.content === undefined ? undefined : memoryContent(changes.content);
    const pin = changes.pinned === undefined ? undefined : (changes.pinned ? 1 : 0);
    if (content === undefined && pin === undefined) return false;
    return this.db.transaction(() => {
      const before = this.getMemory(id);
      if (!before || before.provenance?.supersededAt !== undefined) return false;
      if (content !== undefined && content !== before.content) {
        if (memoryContentKey(content) !== memoryContentKey(before.content)) this.suppressMemoryCapture(before);
        this.db.prepare("DELETE FROM project_memory_claims WHERE memory_id=?").run(id);
        if (before.provenance) this.db.prepare(`UPDATE project_memory_provenance SET evidence=json_set(evidence,'$.edited',json('true'))
          WHERE memory_id=? AND evidence IS NOT NULL`).run(id);
      }
      const updated = this.db.prepare(`
        UPDATE memories SET content = COALESCE(?, content), content_key = COALESCE(?, content_key),
          pinned = COALESCE(?, pinned), updated_at = ? WHERE id = ?
      `).run(content ?? null, content === undefined ? null : memoryContentKey(content), pin ?? null, Math.max(Date.now(), before.updatedAt + 1), id).changes > 0;
      if (updated) this.memoryIndexer()(this.getMemory(id)!);
      return updated;
    }).immediate();
  }

  private suppressMemoryCapture(row: MemoryRow): void {
    let identity: MemoryIdentity;
    try {
      identity = memoryIdentity(row);
    } catch {
      // Malformed legacy rows remain manageable, but have no valid automatic capture scope.
      return;
    }
    this.db.prepare(`
      INSERT INTO memory_tombstones (scope, scope_id, content_key) VALUES (?, ?, ?)
      ON CONFLICT DO NOTHING
    `).run(identity.scope, identity.scopeId, memoryContentKey(row.content));
  }

  public deleteMemory(id: string): boolean {
    return this.db.transaction(() => {
      const before = this.getMemory(id);
      if (!before) return false;
      this.suppressMemoryCapture(before);
      return this.db.prepare("DELETE FROM memories WHERE id = ?").run(id).changes > 0;
    }).immediate();
  }

  public deleteMemoriesByBot(botId: string): number {
    this.db.prepare("DELETE FROM memory_tombstones WHERE scope = 'bot' AND scope_id = ?").run(botId);
    this.db.prepare("DELETE FROM memory_capture_operations WHERE scope = 'bot' AND scope_id = ?").run(botId);
    return this.db.prepare("DELETE FROM memories WHERE scope = 'bot' AND bot_id = ?").run(botId).changes;
  }

  public projectMemoryHasReviewedClaim(projectPath: string, owner: string, insight: MemorySummaryInsight): boolean {
    const claim = projectMemoryClaim(insight);
    if (!claim) return false;
    return Boolean(this.db.prepare(`SELECT 1 FROM project_memory_claims c
      JOIN project_memory_provenance p ON p.memory_id=c.memory_id
      WHERE c.path=? AND c.group_key=? AND c.fact_key=? AND p.evidence_owner=? LIMIT 1`)
      .get(projectPath, claim.group, claim.factKey, owner));
  }

  public projectMemoryConflicts(projectPath: string, owner: string, insight?: MemorySummaryInsight) {
    const claim = projectMemoryClaim(insight);
    if (!claim) return [];
    return this.db.prepare(`SELECT m.id, m.updated_at AS updatedAt
      FROM project_memory_claims c JOIN memories m ON m.id=c.memory_id
      JOIN project_memory_provenance p ON p.memory_id=c.memory_id
      WHERE c.path=? AND c.group_key=? AND m.scope='project' AND m.project_path=c.path AND m.bot_id IS NULL
        AND p.evidence_owner=? AND p.superseded_at IS NULL AND (
          (?='incident' AND c.kind='incident' AND c.value!=?) OR
          (?='decision' AND c.kind='decision' AND c.value!=?) OR
          (?='decision' AND c.kind='ruled-out' AND c.value=?) OR
          (?='ruled-out' AND c.kind='decision' AND c.value=?))
      ORDER BY m.updated_at DESC,m.id LIMIT 4`).all(projectPath, claim.group, owner,
        claim.kind, claim.value, claim.kind, claim.value, claim.kind, claim.value, claim.kind, claim.value) as { id: string; updatedAt: number }[];
  }

  public memoryEvidenceOwners(): ReadonlyMap<string, string> {
    const rows = this.db.prepare("SELECT memory_id AS id,evidence_owner AS owner FROM project_memory_provenance WHERE evidence_owner IS NOT NULL")
      .all() as { id: string; owner: string }[];
    return new Map(rows.map(row => [row.id, row.owner]));
  }

  public listMemories(projectPath?: string, botId?: string): MemoryRow[] {
    if (projectPath === undefined && botId === undefined) {
      return (this.db.prepare(`${MEMORY_SELECT} ORDER BY created_at, id`).all() as StoredMemoryRow[]).map(parseMemoryRow);
    }
    const list = this.db.prepare(`${MEMORY_SELECT} WHERE scope = ? AND project_path IS ? AND bot_id IS ? ORDER BY created_at, id`);
    return memoryContextIdentities(projectPath, botId)
      .flatMap((identity) => list.all(identity.scope, identity.projectPath, identity.botId) as StoredMemoryRow[])
      .map(parseMemoryRow)
      .sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));
  }

  /** Each scope ranks all term hits before applying its independent limits. */
  public memoryContextCandidates(projectPath?: string, botId?: string, options?: { projectOnly?: boolean; query?: string }): MemoryRow[] {
    const active = "NOT EXISTS (SELECT 1 FROM project_memory_provenance e WHERE e.memory_id=memories.id AND e.superseded_at IS NOT NULL)";
    const where = "WHERE scope = ? AND project_path IS ? AND bot_id IS ? AND " + active;
    const identities = memoryContextIdentities(projectPath, botId)
      .filter(({ scope }) => !options?.projectOnly || scope === "project");
    if (!identities.length) return [];
    const pinned = this.db.prepare(`${MEMORY_SELECT} ${where} AND pinned = 1 ORDER BY updated_at DESC, id LIMIT ${MEMORY_SEARCH_BUCKET}`);
    const unpinned = this.db.prepare(`${MEMORY_SELECT} ${where} AND pinned = 0 AND source = ? ORDER BY updated_at DESC, id LIMIT ${MEMORY_SEARCH_BUCKET}`);
    const special = this.db.prepare(`
      ${MEMORY_SELECT} ${where}
        AND id IN (SELECT memory_id FROM memory_search_terms WHERE scope = ? AND scope_id = ? AND term = ?)
      ORDER BY updated_at DESC, id LIMIT ?`);
    const keys = memorySearchQuery(options?.query).keys;
    const ranked = keys.length ? this.db.prepare(`
      WITH hits AS (
        SELECT t.memory_id, SUM(CAST(json_extract(q.value, '$[1]') AS INTEGER)) AS relevance
        FROM json_each(?) q JOIN memory_search_terms t
          ON t.scope = ? AND t.scope_id = ? AND t.term = json_extract(q.value, '$[0]')
        GROUP BY t.memory_id
      ), ranked AS (
        SELECT m.id, ROW_NUMBER() OVER (
          PARTITION BY m.pinned, CASE WHEN m.pinned = 0 THEN m.source END
          ORDER BY hits.relevance DESC, m.updated_at DESC, m.id
        ) ordinal
        FROM hits JOIN memories m ON m.id = hits.memory_id
        WHERE m.scope = ? AND m.project_path IS ? AND m.bot_id IS ?
          AND NOT EXISTS (SELECT 1 FROM project_memory_provenance e WHERE e.memory_id=m.id AND e.superseded_at IS NOT NULL)
      )
      ${MEMORY_SELECT} ${where} AND id IN (SELECT id FROM ranked WHERE ordinal <= ${MEMORY_SEARCH_BUCKET})
    `) : undefined;
    const query = JSON.stringify(keys);
    return identities.flatMap(({ scope, scopeId, projectPath, botId }) => {
      const args = [scope, projectPath, botId] as const;
      const rows = [
        ...(scope === "project" ? special.all(...args, scope, scopeId, MEMORY_PROJECT_RULE_KEY, MAX_PROJECT_MEMORY_RULES + 1) : []),
        ...(scope === "global" ? special.all(...args, scope, scopeId, MEMORY_REPLY_KEY, 8) : []),
        ...(ranked?.all(query, scope, scopeId, ...args, ...args) ?? []),
        ...pinned.all(...args),
        ...unpinned.all(...args, "manual"),
        ...unpinned.all(...args, "automatic")
      ] as StoredMemoryRow[];
      return [...new Map(rows.map(row => [row.id, parseMemoryRow(row)])).values()];
    });
  }


  // ---------- 自定义机器人（持久身份） ----------

  public createBot(row: {
    id: string;
    name: string;
    avatar: string;
    expertId?: string | null;
    legacyExpertId?: string | null;
    persona: string;
    preferredModelId: string | null;
    reasoningEffort?: ReasoningEffort;
    agentRunner?: "builtin" | "codex" | "claude" | "gemini" | "kimi";
    directory: string;
    projectPath?: string | null;
    enabled?: boolean;
    approvalMode?: BotApprovalMode;
    createdBy?: string;
  }) {
    const now = Date.now();
    this.db
      .prepare(`INSERT INTO bots
        (id, name, avatar, expert_id, legacy_expert_id, persona, preferred_model_id, reasoning_effort, agent_runner, directory, project_path, enabled, approval_mode, created_by, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(
        row.id, row.name, row.avatar, row.expertId?.trim() || "", row.expertId?.trim() ? null : row.legacyExpertId || null,
        row.persona, row.preferredModelId, row.preferredModelId ? row.reasoningEffort ?? "default" : "default",
        row.agentRunner ?? "builtin",
        row.directory, row.projectPath ?? null, row.enabled === false ? 0 : 1,
        row.approvalMode ?? "manual", row.createdBy ?? "owner", now, now
      );
  }

  public getBot(id: string): BotRow | undefined {
    return this.db.prepare(`${BOT_SELECT} WHERE id = ?`).get(id) as BotRow | undefined;
  }

  public listBots(): BotRow[] {
    return this.db.prepare(`${BOT_SELECT} ORDER BY created_at ASC`).all() as BotRow[];
  }

  /** 部分本机 CLI 续聊只接收新消息。身份变更后用本地聊天记录重新建立上下文。 */
  private clearBotCliSessions(id: string) {
    this.db.prepare("UPDATE chat_sessions SET cli_sessions = NULL WHERE bot_id = ?").run(id);
  }

  public updateBot(id: string, patch: {
    name?: string;
    avatar?: string;
    expertId?: string | null;
    persona?: string;
    preferredModelId?: string | null;
    reasoningEffort?: ReasoningEffort;
    agentRunner?: "builtin" | "codex" | "claude" | "gemini" | "kimi";
    projectPath?: string | null;
    enabled?: boolean;
    approvalMode?: BotApprovalMode;
  }): boolean {
    const cur = this.getBot(id);
    if (!cur) return false;
    const modelId = patch.preferredModelId === undefined ? cur.preferred_model_id : patch.preferredModelId;
    const effort = modelId
      ? patch.reasoningEffort ?? (modelId === cur.preferred_model_id ? cur.reasoning_effort : undefined)
      : undefined;
    this.db
      .prepare(`UPDATE bots SET name = ?, avatar = ?, expert_id = ?, legacy_expert_id = ?, persona = ?, preferred_model_id = ?, reasoning_effort = ?, agent_runner = ?,
        project_path = ?, enabled = ?, approval_mode = ?, updated_at = ? WHERE id = ?`)
      .run(
        patch.name ?? cur.name,
        patch.avatar ?? cur.avatar,
        (patch.expertId === undefined ? cur.expert_id : patch.expertId?.trim()) || "",
        patch.expertId === undefined ? cur.legacy_expert_id : null,
        patch.persona ?? cur.persona,
        modelId, effort ?? "default",
        patch.agentRunner ?? cur.agent_runner ?? "builtin",
        patch.projectPath === undefined ? cur.project_path : patch.projectPath,
        patch.enabled === undefined ? cur.enabled : patch.enabled ? 1 : 0,
        patch.approvalMode ?? cur.approval_mode,
        Date.now(),
        id
      );
    if (patch.expertId !== undefined || patch.persona !== undefined || (patch.name && patch.name !== cur.name)) {
      this.clearBotCliSessions(id);
    }
    return true;
  }

  public deleteBot(id: string): boolean {
    return this.db.transaction(() => {
      this.db.prepare("DELETE FROM group_members WHERE bot_id = ?").run(id);
      this.db.prepare("DELETE FROM bot_automations WHERE bot_id = ?").run(id);
      this.db.prepare("DELETE FROM chat_messages WHERE session_id IN (SELECT id FROM chat_sessions WHERE bot_id = ?)").run(id);
      this.db.prepare("DELETE FROM chat_sessions WHERE bot_id = ?").run(id);
      this.deleteMemoriesByBot(id);
      // bot_runs 是审计记录：删除 Bot 后仍可追溯。
      return this.db.prepare("DELETE FROM bots WHERE id = ?").run(id).changes > 0;
    })();
  }

  // ---------- Bot 自动化与运行 ----------

  public createBotAutomation(row: {
    id: string;
    botId: string;
    name: string;
    prompt: string;
    enabled: boolean;
    triggerType: BotTriggerType;
    projectPath: string | null;
    groupId?: string | null;
    isolation: "worktree" | "local";
    schedule: string | null;
    timezone: string;
    runAt?: number | null;
    precheckCommand?: string | null;
    precheckTimeoutSec?: number;
    nextRunAt: number | null;
    webhookToken: string | null;
    webhookSigningKey: string | null;
    webhookFilter: BotWebhookFilter;
    requireSignature: boolean;
  }): BotAutomationRow {
    const now = Date.now();
    this.db.prepare(`INSERT INTO bot_automations
      (id, bot_id, name, prompt, enabled, trigger_type, project_path, group_id, isolation, schedule, timezone,
       run_at, precheck_command, precheck_timeout_sec, next_run_at, webhook_token, webhook_signing_key, webhook_filter, require_signature, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(
        row.id, row.botId, row.name, row.prompt, row.enabled ? 1 : 0, row.triggerType,
        row.projectPath, row.groupId ?? null, row.isolation, row.schedule, row.timezone,
        row.runAt ?? null, row.precheckCommand ?? null, row.precheckTimeoutSec ?? 60, row.nextRunAt,
        row.webhookToken, row.webhookSigningKey, JSON.stringify(row.webhookFilter),
        row.requireSignature ? 1 : 0, now, now
      );
    return this.getBotAutomation(row.id)!;
  }

  public getBotAutomation(id: string): BotAutomationRow | undefined {
    return this.db.prepare("SELECT * FROM bot_automations WHERE id = ?").get(id) as BotAutomationRow | undefined;
  }

  public getBotAutomationByToken(token: string): BotAutomationRow | undefined {
    return this.db.prepare("SELECT * FROM bot_automations WHERE webhook_token = ?").get(token) as BotAutomationRow | undefined;
  }

  public listBotAutomations(botId?: string): BotAutomationRow[] {
    return (botId
      ? this.db.prepare("SELECT * FROM bot_automations WHERE bot_id = ? ORDER BY created_at ASC").all(botId)
      : this.db.prepare("SELECT * FROM bot_automations ORDER BY created_at ASC").all()) as BotAutomationRow[];
  }

  public listDueBotAutomations(now: number): BotAutomationRow[] {
    return this.db.prepare(`SELECT * FROM bot_automations
      WHERE enabled = 1 AND (
        (trigger_type = 'schedule' AND next_run_at IS NOT NULL AND next_run_at <= ?)
        OR (trigger_type = 'once' AND run_at IS NOT NULL AND run_at <= ?)
      )
      ORDER BY COALESCE(next_run_at, run_at) ASC LIMIT 50`).all(now, now) as BotAutomationRow[];
  }

  public updateBotAutomation(id: string, patch: {
    name?: string;
    prompt?: string;
    enabled?: boolean;
    projectPath?: string | null;
    groupId?: string | null;
    isolation?: "worktree" | "local";
    schedule?: string | null;
    timezone?: string;
    runAt?: number | null;
    precheckCommand?: string | null;
    precheckTimeoutSec?: number;
    nextRunAt?: number | null;
    webhookToken?: string | null;
    webhookSigningKey?: string | null;
    webhookFilter?: BotWebhookFilter;
    requireSignature?: boolean;
    lastRunAt?: number | null;
    lastRunStatus?: BotRunStatus | null;
  }): boolean {
    const cur = this.getBotAutomation(id);
    if (!cur) return false;
    this.db.prepare(`UPDATE bot_automations SET
      name = ?, prompt = ?, enabled = ?, project_path = ?, group_id = ?, isolation = ?, schedule = ?, timezone = ?,
      run_at = ?, precheck_command = ?, precheck_timeout_sec = ?,
      next_run_at = ?, webhook_token = ?, webhook_signing_key = ?, webhook_filter = ?, require_signature = ?,
      last_run_at = ?, last_run_status = ?, updated_at = ? WHERE id = ?`)
      .run(
        patch.name ?? cur.name,
        patch.prompt ?? cur.prompt,
        patch.enabled === undefined ? cur.enabled : patch.enabled ? 1 : 0,
        patch.projectPath === undefined ? cur.project_path : patch.projectPath,
        patch.groupId === undefined ? cur.group_id : patch.groupId,
        patch.isolation ?? cur.isolation,
        patch.schedule === undefined ? cur.schedule : patch.schedule,
        patch.timezone ?? cur.timezone,
        patch.runAt === undefined ? (cur.run_at ?? null) : patch.runAt,
        patch.precheckCommand === undefined ? (cur.precheck_command ?? null) : patch.precheckCommand,
        patch.precheckTimeoutSec === undefined ? (cur.precheck_timeout_sec ?? 60) : patch.precheckTimeoutSec,
        patch.nextRunAt === undefined ? cur.next_run_at : patch.nextRunAt,
        patch.webhookToken === undefined ? cur.webhook_token : patch.webhookToken,
        patch.webhookSigningKey === undefined ? cur.webhook_signing_key : patch.webhookSigningKey,
        patch.webhookFilter === undefined ? cur.webhook_filter : JSON.stringify(patch.webhookFilter),
        patch.requireSignature === undefined ? cur.require_signature : patch.requireSignature ? 1 : 0,
        patch.lastRunAt === undefined ? cur.last_run_at : patch.lastRunAt,
        patch.lastRunStatus === undefined ? cur.last_run_status : patch.lastRunStatus,
        Date.now(), id
      );
    return true;
  }

  /** 列出指定 Bot 的全部独立会话（Home Chat + 专题 Chat，对标 Orca `orca bot chats`）。 */
  public listBotChats(botId: string, limit = 50): Array<{
    sessionId: string;
    botId: string;
    title: string;
    isHome: boolean;
    messageCount: number;
    lastMessageSnippet: string;
    createdAt: number;
    updatedAt: number;
  }> {
    const rows = this.db.prepare(`
      SELECT s.id, s.title, s.created_at, s.updated_at,
        (SELECT COUNT(1) FROM chat_messages m WHERE m.session_id = s.id) AS msg_count,
        (SELECT content FROM chat_messages m WHERE m.session_id = s.id ORDER BY m.id DESC LIMIT 1) AS last_content
      FROM chat_sessions s
      WHERE s.bot_id = ? AND s.group_id IS NULL AND s.archived_at IS NULL
      ORDER BY s.updated_at DESC, s.created_at DESC
      LIMIT ?
    `).all(botId, limit) as Array<{
      id: string;
      title: string;
      created_at: number;
      updated_at: number;
      msg_count: number;
      last_content: string | null;
    }>;
    const oldestId = rows.length > 0
      ? rows.reduce((min, cur) => (cur.created_at < min.created_at ? cur : min), rows[0]).id
      : null;
    return rows.map((r) => ({
      sessionId: r.id,
      botId,
      title: r.title,
      isHome: r.id === oldestId,
      messageCount: Number(r.msg_count ?? 0),
      lastMessageSnippet: (r.last_content ?? "").replace(/\s+/g, " ").trim().slice(0, 120),
      createdAt: r.created_at,
      updatedAt: r.updated_at
    }));
  }

  /** 为 Bot 新建一条命名专题会话（对标 Orca `--chat new`）。 */
  public createBotChatSession(botId: string, title: string, sessionId: string, projectPath?: string | null) {
    const now = Date.now();
    this.db
      .prepare("INSERT INTO chat_sessions (id, title, bot_id, group_id, project_path, created_at, updated_at) VALUES (?, ?, ?, NULL, ?, ?, ?)")
      .run(sessionId, title.trim().slice(0, 80) || "新专题对话", botId, projectPath ?? null, now, now);
    return {
      sessionId,
      botId,
      title: title.trim().slice(0, 80) || "新专题对话",
      isHome: false,
      messageCount: 0,
      lastMessageSnippet: "",
      createdAt: now,
      updatedAt: now
    };
  }

  public deleteBotAutomation(id: string): boolean {
    return this.db.prepare("DELETE FROM bot_automations WHERE id = ?").run(id).changes > 0;
  }

  /** 原子创建运行；scheduledKey/deliveryId 唯一冲突时返回已有运行（duplicated=true） */
  public createBotRun(row: {
    id: string;
    automationId: string;
    botId: string;
    triggerType: BotTriggerType;
    status?: BotRunStatus;
    scheduledKey?: string | null;
    scheduledAt?: number;
    scheduledTimezone?: string;
    deliveryId?: string | null;
    eventName?: string | null;
    projectPath: string | null;
    prompt: string;
  }): { run: BotRunRow; duplicated: boolean } {
    const now = Date.now();
    try {
      this.db.prepare(`INSERT INTO bot_runs
        (id, automation_id, bot_id, trigger_type, status, scheduled_key, scheduled_at, scheduled_timezone, delivery_id, event_name,
         project_path, prompt, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(
          row.id, row.automationId, row.botId, row.triggerType, row.status ?? "queued",
          row.scheduledKey ?? null, row.scheduledAt ?? null, row.scheduledTimezone ?? null, row.deliveryId ?? null, row.eventName ?? null,
          row.projectPath, row.prompt, now, now
        );
      return { run: this.getBotRun(row.id)!, duplicated: false };
    } catch (err) {
      const code = (err as { code?: string }).code;
      if (code !== "SQLITE_CONSTRAINT_UNIQUE" && code !== "SQLITE_CONSTRAINT") throw err;
      const existing = row.scheduledKey
        ? this.db.prepare("SELECT * FROM bot_runs WHERE automation_id = ? AND scheduled_key = ?").get(row.automationId, row.scheduledKey) as BotRunRow | undefined
        : row.deliveryId
          ? this.db.prepare("SELECT * FROM bot_runs WHERE automation_id = ? AND delivery_id = ?").get(row.automationId, row.deliveryId) as BotRunRow | undefined
          : undefined;
      if (!existing) throw err;
      return { run: existing, duplicated: true };
    }
  }

  public getBotRun(id: string): BotRunRow | undefined {
    return this.db.prepare("SELECT * FROM bot_runs WHERE id = ?").get(id) as BotRunRow | undefined;
  }

  public getBotRunByTask(taskId: string): BotRunRow | undefined {
    return this.db.prepare("SELECT * FROM bot_runs WHERE task_id = ? ORDER BY created_at DESC LIMIT 1").get(taskId) as BotRunRow | undefined;
  }

  public getBotRunByDelivery(automationId: string, deliveryId: string): BotRunRow | undefined {
    return this.db.prepare("SELECT * FROM bot_runs WHERE automation_id = ? AND delivery_id = ?").get(automationId, deliveryId) as BotRunRow | undefined;
  }

  public listBotRuns(params: { botId?: string; automationId?: string; limit?: number; offset?: number; prioritizeOpen?: boolean } = {}): { runs: BotRunRow[]; total: number } {
    const where: string[] = [];
    const args: unknown[] = [];
    if (params.botId) { where.push("bot_id = ?"); args.push(params.botId); }
    if (params.automationId) { where.push("automation_id = ?"); args.push(params.automationId); }
    const clause = where.length ? `WHERE ${where.join(" AND ")}` : "";
    const limit = Math.min(200, Math.max(1, params.limit ?? 50));
    const offset = Math.max(0, params.offset ?? 0);
    const total = (this.db.prepare(`SELECT COUNT(*) as n FROM bot_runs ${clause}`).get(...args) as { n: number }).n;
    const priority = params.prioritizeOpen ? BOT_RUN_PRIORITY + ", " : "";
    const runs = this.db.prepare(`SELECT * FROM bot_runs ${clause} ORDER BY ${priority}created_at DESC, id DESC LIMIT ? OFFSET ?`).all(...args, limit, offset) as BotRunRow[];
    return { runs, total };
  }

  /** 条件状态更新：终态不可被旧事件覆盖；返回是否实际推进 */
  public updateBotRun(id: string, patch: {
    status?: BotRunStatus;
    taskId?: string | null;
    workerId?: string | null;
    result?: string | null;
    error?: string | null;
    projectPath?: string | null;
    startedAt?: number | null;
    finishedAt?: number | null;
  }): boolean {
    const cur = this.getBotRun(id);
    if (!cur) return false;
    const terminal = new Set<BotRunStatus>(["completed", "failed", "cancelled", "interrupted", "skipped"]);
    if (terminal.has(cur.status) && patch.status !== undefined && patch.status !== cur.status) return false;
    const nextStatus = patch.status ?? cur.status;
    const now = Date.now();
    const startedAt = patch.startedAt === undefined ? cur.started_at : patch.startedAt;
    const finishedAt = patch.finishedAt === undefined
      ? (terminal.has(nextStatus) && !terminal.has(cur.status) ? now : cur.finished_at)
      : patch.finishedAt;
    return this.db.prepare(`UPDATE bot_runs SET status = ?, task_id = ?, worker_id = ?, result = ?, error = ?, project_path = ?,
      started_at = ?, finished_at = ?, updated_at = ? WHERE id = ?`)
      .run(
        nextStatus,
        patch.taskId === undefined ? cur.task_id : patch.taskId,
        patch.workerId === undefined ? cur.worker_id : patch.workerId,
        patch.result === undefined ? cur.result : patch.result,
        patch.error === undefined ? cur.error : patch.error,
        patch.projectPath === undefined ? cur.project_path : patch.projectPath,
        startedAt, finishedAt, now, id
      ).changes > 0;
  }

  public hasActiveBotRun(automationId: string, exceptRunId?: string): boolean {
    const excluded = new Set<BotRunStatus>(["completed", "failed", "cancelled", "interrupted", "skipped"]);
    const placeholders = [...excluded].map(() => "?").join(",");
    const args: unknown[] = [automationId, ...excluded];
    let sql = `SELECT COUNT(*) as n FROM bot_runs WHERE automation_id = ? AND status NOT IN (${placeholders})`;
    if (exceptRunId) { sql += " AND id <> ?"; args.push(exceptRunId); }
    return (this.db.prepare(sql).get(...args) as { n: number }).n > 0;
  }

  public interruptOrphanedBotRuns(): number {
    const now = Date.now();
    return this.db.transaction(() => {
      // 先终结关联任务，尤其是 queued：否则启动后的 pumpQueue 会把已显示 interrupted 的运行重新跑起来。
      this.db.prepare(`WITH RECURSIVE affected(id) AS (
          SELECT task_id FROM bot_runs
          WHERE status IN ('queued', 'running', 'waiting_approval', 'interrupted') AND task_id IS NOT NULL
          UNION
          SELECT child.id FROM tasks child JOIN affected parent ON child.parent_task_id = parent.id
        )
        UPDATE tasks SET status = 'interrupted', claimed_by = NULL, updated_at = ?
        WHERE status IN ('queued', 'running') AND id IN (SELECT id FROM affected)`).run(now);
      return this.db.prepare(`UPDATE bot_runs SET status = 'interrupted', error = ?, finished_at = ?, updated_at = ?
        WHERE status IN ('queued', 'running', 'waiting_approval')`)
        .run("Daemon 重启，无法恢复的自动运行已中断；请检查关联任务后手动重试。", now, now).changes;
    })();
  }

  /** Read the original delivery ID as well, so pre-upgrade receipts can be linked to their run. */
  public getBotWebhookReceipt(automationId: string, deliveryId: string, requestHash?: string | null) {
    const query = "SELECT delivery_id, request_hash, content_hash, run_id, status FROM bot_webhook_deliveries WHERE automation_id = ?";
    // Delivery identity takes priority: another event with a matching fingerprint
    // must never mask the caller reusing a delivery ID for different content.
    const byId = this.db.prepare(query + " AND delivery_id = ?").get(automationId, deliveryId) as BotWebhookReceipt | undefined;
    if (byId) return byId;
    if (requestHash) {
      const byHash = this.db.prepare(query + " AND request_hash = ? ORDER BY id DESC LIMIT 1")
        .get(automationId, requestHash) as BotWebhookReceipt | undefined;
      if (byHash) return byHash;
    }
    return undefined;
  }

  public pruneBotRuns(automationId: string, keep = 200) {
    this.db.prepare(`DELETE FROM bot_runs WHERE automation_id = ? AND (${BOT_RUN_PRIORITY})=3 AND id IN (
      SELECT id FROM bot_runs WHERE automation_id = ? ORDER BY created_at DESC LIMIT -1 OFFSET ?
    )`).run(automationId, automationId, keep);
  }

  public recordBotWebhookDelivery(row: { automationId: string; deliveryId: string; requestHash?: string | null; contentHash?: string | null; runId?: string | null; status: string }): boolean {
    try {
      this.db.prepare(`INSERT INTO bot_webhook_deliveries
        (automation_id, delivery_id, request_hash, content_hash, run_id, status, received_at) VALUES (?, ?, ?, ?, ?, ?, ?)`)
        .run(row.automationId, row.deliveryId, row.requestHash ?? null, row.contentHash ?? null, row.runId ?? null, row.status, Date.now());
      return true;
    } catch (err) {
      const code = (err as { code?: string }).code;
      if (code === "SQLITE_CONSTRAINT_UNIQUE" || code === "SQLITE_CONSTRAINT") return false;
      throw err;
    }
  }

  // ---------- 群聊房间 ----------

  public createGroup(row: { id: string; name: string; projectPath: string; isolation: "local" | "worktree" }) {
    const now = Date.now();
    this.db
      .prepare("INSERT INTO groups (id, name, project_path, isolation, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)")
      .run(row.id, row.name, row.projectPath, row.isolation, now, now);
  }

  public getGroup(id: string): GroupRow | undefined {
    return this.db.prepare("SELECT * FROM groups WHERE id = ?").get(id) as GroupRow | undefined;
  }

  public listGroups(): (GroupRow & { memberIds: string[] })[] {
    const rows = this.db.prepare("SELECT * FROM groups ORDER BY created_at ASC").all() as GroupRow[];
    return rows.map((g) => ({ ...g, memberIds: this.listGroupMembers(g.id) }));
  }

  public renameGroup(id: string, name: string): boolean {
    return this.db.prepare("UPDATE groups SET name = ?, updated_at = ? WHERE id = ?").run(name, Date.now(), id).changes > 0;
  }

  public updateGroupSoul(id: string, groupSoul: string): boolean {
    return this.db.prepare("UPDATE groups SET group_soul = ?, updated_at = ? WHERE id = ?").run(groupSoul, Date.now(), id).changes > 0;
  }

  public deleteGroup(id: string): boolean {
    return this.db.transaction(() => {
      this.db.prepare("DELETE FROM chat_messages WHERE session_id IN (SELECT id FROM chat_sessions WHERE group_id = ?)").run(id);
      this.db.prepare("DELETE FROM chat_sessions WHERE group_id = ?").run(id);
      this.db.prepare("DELETE FROM decision_gates WHERE group_id = ?").run(id);
      this.db.prepare("DELETE FROM group_handoffs WHERE group_id = ?").run(id);
      this.db.prepare("DELETE FROM group_messages WHERE group_id = ?").run(id);
      this.db.prepare("DELETE FROM group_members WHERE group_id = ?").run(id);
      this.db.prepare("DELETE FROM group_board_tasks WHERE group_id = ?").run(id);
      return this.db.prepare("DELETE FROM groups WHERE id = ?").run(id).changes > 0;
    })();
  }

  public addGroupMember(groupId: string, botId: string): boolean {
    return (
      this.db
        .prepare("INSERT INTO group_members (group_id, bot_id, added_at) VALUES (?, ?, ?) ON CONFLICT(group_id, bot_id) DO NOTHING")
        .run(groupId, botId, Date.now()).changes > 0
    );
  }

  public removeGroupMember(groupId: string, botId: string): boolean {
    return this.db.prepare("DELETE FROM group_members WHERE group_id = ? AND bot_id = ?").run(groupId, botId).changes > 0;
  }

  public listGroupMembers(groupId: string): string[] {
    return (this.db.prepare("SELECT bot_id FROM group_members WHERE group_id = ? ORDER BY added_at ASC, rowid ASC").all(groupId) as { bot_id: string }[]).map(
      (r) => r.bot_id
    );
  }

  public appendGroupMessage(row: {
    groupId: string;
    requestId?: string;
    sender: "user" | "bot" | "system";
    botId: string | null;
    kind: "text" | "progress" | "result" | "approval" | "board" | "collab" | "gate";
    content: string;
    taskId: string | null;
    meta?: Record<string, unknown> | null;
  }): GroupMessageRow {
    const now = Date.now();
    const res = this.db
      .prepare("INSERT INTO group_messages (group_id, sender, bot_id, kind, content, task_id, meta, created_at, request_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)")
      .run(row.groupId, row.sender, row.botId, row.kind, row.content, row.taskId, row.meta ? JSON.stringify(row.meta) : null, now, row.requestId ?? null);
    this.db.prepare("UPDATE groups SET updated_at = ? WHERE id = ?").run(now, row.groupId);
    return {
      id: Number(res.lastInsertRowid),
      groupId: row.groupId,
      sender: row.sender,
      botId: row.botId,
      kind: row.kind,
      content: row.content,
      taskId: row.taskId,
      meta: row.meta ?? null,
      createdAt: now
    };
  }

  /** 收到请求先写消息占位，派发结果随后补齐。崩溃窗口内的重放也绝不再次派发。 */
  public replayGroupSend(groupId: string, requestId: string, hash: string): GroupSendResult | undefined {
    const row = this.db.prepare("SELECT id, meta, send_result FROM group_messages WHERE group_id = ? AND request_id = ?")
      .get(groupId, requestId) as { id: number; meta: string; send_result: string | null } | undefined;
    if (!row) return undefined;
    const meta = JSON.parse(row.meta);
    if (meta.requestHash !== hash) throw new Error("同一 requestId 不能用于不同的群消息");
    const result = row.send_result ? JSON.parse(row.send_result) : {
      groupId, messageId: row.id, mode: meta.mode, intent: meta.intent, dispatches: [], dispatchUnknown: true
    };
    return { ...result, duplicated: true };
  }

  public saveGroupSendResult(result: GroupSendResult) {
    this.db.prepare("UPDATE group_messages SET send_result = ? WHERE id = ? AND group_id = ? AND send_result IS NULL")
      .run(JSON.stringify(result), result.messageId, result.groupId);
  }

  public getGroupMessages(groupId: string, limit = 300): GroupMessageRow[] {
    const rows = this.db
      .prepare("SELECT id, group_id as groupId, sender, bot_id as botId, kind, content, task_id as taskId, meta, created_at as createdAt FROM group_messages WHERE group_id = ? ORDER BY id DESC LIMIT ?")
      .all(groupId, limit) as (Omit<GroupMessageRow, "meta"> & { meta: string | null })[];
    return rows.reverse().map((r) => ({ ...r, meta: r.meta ? (JSON.parse(r.meta) as Record<string, unknown>) : null }));
  }

  /** 群内某机器人最近一次派发任务（成员状态计算的事实来源） */
  public latestGroupTask(groupId: string, botId: string): TaskRow | undefined {
    return this.db
      .prepare(`${TASK_SELECT} WHERE group_id = ? AND bot_id = ? ORDER BY created_at DESC LIMIT 1`)
      .get(groupId, botId) as TaskRow | undefined;
  }

  // ---------- 群任务板：发布 / 原子认领 / 阶段性汇报 / 结算 ----------

  public createGroupBoardTask(row: {
    id: string; groupId: string; title: string; instruction: string; publisher?: string;
    prerequisiteId?: string; assigneeBotId?: string;
  }): GroupBoardTaskRow {
    // Edges are immutable and can only point to an existing item. A new id
    // therefore cannot introduce a cycle, including in a multi-create transaction.
    return this.db.transaction(() => {
      const now = Date.now();
      const parent = row.prerequisiteId ? this.getGroupBoardTask(row.prerequisiteId) : undefined;
      if (row.prerequisiteId !== undefined && (!parent || parent.groupId !== row.groupId || parent.id === row.id)) {
        throw new Error("前置任务必须是本群已有的其他任务");
      }
      if (parent && ["failed", "cancelled"].includes(parent.status)) throw new Error("前置任务已失败或取消，请重新选择");
      if (row.assigneeBotId !== undefined && (!this.listGroupMembers(row.groupId).includes(row.assigneeBotId)
          || !this.getBot(row.assigneeBotId)?.enabled)) throw new Error("指定成员不在本群或已停用");
      this.db.prepare(`INSERT INTO group_board_tasks
        (id, group_id, title, instruction, publisher, status, prerequisite_id, assignee_bot_id, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(row.id, row.groupId, row.title, row.instruction, row.publisher ?? "user",
          parent && parent.status !== "completed" ? "waiting_dependency" : "open",
          row.prerequisiteId ?? null, row.assigneeBotId ?? null, now, now);
      return this.getGroupBoardTask(row.id)!;
    })();
  }

  /** 派活桥接：task/worker 已创建后直接落一条已认领的任务板记录（同 taskId 幂等）。 */
  public createDispatchedBoardTask(row: {
    id: string; groupId: string; title: string; instruction: string;
    publisher: string; botId: string; taskId: string;
  }): GroupBoardTaskRow {
    return this.db.transaction(() => {
      const existing = this.findGroupBoardTaskByTaskId(row.taskId);
      if (existing) return existing;
      if (!this.listGroupMembers(row.groupId).includes(row.botId) || !this.getBot(row.botId)?.enabled) {
        throw new Error("指定成员不在本群或已停用");
      }
      const now = Date.now();
      this.db.prepare(`INSERT INTO group_board_tasks
        (id, group_id, title, instruction, publisher, status, claimed_by_bot_id, task_id, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, 'claimed', ?, ?, ?, ?)`)
        .run(row.id, row.groupId, row.title, row.instruction, row.publisher, row.botId, row.taskId, now, now);
      return this.getGroupBoardTask(row.id)!;
    })();
  }

  /** Publish a model's proposed output without treating it as a worker receipt.
   * Worktree commit, cancellation, approval or validation can still fail. */
  public submitGroupBoardOutput(id: string, taskId: string, output: string, error: string | null = null) {
    const changed = this.db.prepare(`UPDATE group_board_tasks SET status='submitted', output=?, error=?, updated_at=?
      WHERE id=? AND task_id=? AND status='claimed'
        AND EXISTS (SELECT 1 FROM tasks t WHERE t.id = group_board_tasks.task_id AND t.status = 'running'
          AND t.bot_id = group_board_tasks.claimed_by_bot_id AND t.group_id = group_board_tasks.group_id)`)
      .run(output, error, Date.now(), id, taskId);
    return changed.changes === 1 ? this.getGroupBoardTask(id) : undefined;
  }

  /** A question, edit or follow-up invalidates the draft, while retaining ownership. */
  public resetGroupBoardSubmission(taskId: string) {
    const changed = this.db.prepare(`UPDATE group_board_tasks SET status='claimed', output=NULL, error=NULL, updated_at=?
      WHERE task_id=? AND status='submitted'`).run(Date.now(), taskId);
    return changed.changes ? this.findGroupBoardTaskByTaskId(taskId) : undefined;
  }

  /** Resolve waiting descendants, including a chain blocked by a failed parent.
   * This is idempotent so startup can replay it after a process interruption. */
  public resolveGroupBoardDependencies(groupId: string): GroupBoardTaskRow[] {
    return this.db.transaction(() => {
      const changed: GroupBoardTaskRow[] = [];
      const wake = this.db.prepare(`UPDATE group_board_tasks SET status = ?, error = ?, updated_at = ?, completed_at = ?
        WHERE id = ? AND group_id = ? AND status = 'waiting_dependency'`);
      const waiting = this.db.prepare(`SELECT c.id, p.status, p.title
        FROM group_board_tasks c LEFT JOIN group_board_tasks p ON p.id=c.prerequisite_id AND p.group_id=c.group_id
        WHERE c.group_id=? AND c.status='waiting_dependency'
          AND (p.id IS NULL OR p.status IN ('completed','failed','cancelled'))`);
      for (;;) {
        const rows = waiting.all(groupId) as { id: string; status: string | null; title: string | null }[];
        if (!rows.length) break;
        const now = Date.now();
        for (const row of rows) {
          const ready = row.status === "completed";
          const reason = row.status === "cancelled" ? "已取消" : row.status === "failed" ? "失败" : "已不存在";
          const error = ready ? null : `前置任务「${row.title ?? "未知"}」${reason}，未派发。`;
          if (wake.run(ready ? "open" : "failed", error, now, ready ? null : now, row.id, groupId).changes) {
            changed.push(this.getGroupBoardTask(row.id)!);
          }
        }
      }
      return changed;
    })();
  }

  /** Reconcile durable claims after startup recovery; never relaunch orphaned work. */
  public recoverGroupBoardClaims(groupId: string) {
    return this.db.transaction(() => {
      const rows = this.db.prepare(`SELECT b.id, t.status, b.task_id AS taskId, b.output, b.error
        FROM group_board_tasks b LEFT JOIN tasks t ON t.id=b.task_id AND t.group_id=b.group_id AND t.bot_id=b.claimed_by_bot_id
        WHERE b.group_id=? AND b.status IN ('claimed','submitted')
          AND (t.id IS NULL OR t.status IN ('interrupted','failed','cancelled','completed'))`).all(groupId) as
          { id: string; status: string | null; taskId: string; output: string | null; error: string | null }[];
      const changed = rows.flatMap(row => {
        const output = row.status === "completed" && !row.error ? row.output || this.getLatestTaskOutput(row.taskId)?.slice(-6000) : null;
        const ok = Boolean(output?.trim());
        const item = this.finishGroupBoardTask(row.id, ok ? "completed" : "failed",
          ok ? output : null,
          ok ? null : "执行中断或未成功，未启动后续任务。");
        return item ? [item] : [];
      });
      return [...changed, ...this.resolveGroupBoardDependencies(groupId)];
    })();
  }

  public createGroupProposal(row: {
    id: string; groupId: string; publisher: string; instruction: string; proposal: GroupBoardProposal; key: string;
  }): { task: GroupBoardTaskRow; created: boolean } {
    const now = Date.now();
    const created = this.db.prepare(`INSERT INTO group_board_tasks
      (id, group_id, title, instruction, publisher, status, proposal, proposal_key, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, 'pending_approval', ?, ?, ?, ?) ON CONFLICT DO NOTHING`)
      .run(row.id, row.groupId, row.proposal.plan.goal.slice(0, 120), row.instruction, row.publisher,
        JSON.stringify(row.proposal), row.key, now, now).changes === 1;
    if (created) return { task: this.getGroupBoardTask(row.id)!, created };
    const prior = this.db.prepare(`${GROUP_BOARD_TASK_SELECT} WHERE group_id = ? AND proposal IS NOT NULL
      AND (json_extract(proposal, '$.sourceMessageId') = ? OR (proposal_key = ? AND status NOT IN ('completed','failed','cancelled')))
      ORDER BY json_extract(proposal, '$.sourceMessageId') = ? DESC LIMIT 1`)
      .get(row.groupId, row.proposal.sourceMessageId, row.key, row.proposal.sourceMessageId) as GroupBoardTaskRaw | undefined;
    if (!prior) throw new Error("任务 ID 冲突");
    return { task: parseGroupBoardTask(prior), created };
  }

  public updateGroupProposal(
    id: string, revision: number, status: "revising" | "pending_approval" | "approved",
    proposal: GroupBoardProposal, instruction: string
  ): GroupBoardTaskRow {
    const changed = this.db.prepare(`UPDATE group_board_tasks
      SET title = ?, instruction = ?, proposal = ?, status = ?, updated_at = ?
      WHERE id = ? AND status = ? AND task_id IS NULL AND json_extract(proposal, '$.revision') = ?`)
      .run(proposal.plan.goal.slice(0, 120), instruction, JSON.stringify(proposal), status, Date.now(), id,
        status === "pending_approval" ? "revising" : "pending_approval", revision).changes;
    if (!changed) throw new Error("审批状态或方案版本已变化，请刷新任务板");
    return this.getGroupBoardTask(id)!;
  }

  public queueGroupProposal(id: string) {
    return this.db.prepare(`UPDATE group_board_tasks SET status = 'queued', updated_at = ?
      WHERE id = ? AND status = 'approved' AND task_id IS NULL AND json_extract(proposal, '$.approvedAt') IS NOT NULL`)
      .run(Date.now(), id).changes === 1;
  }

  /** 必须在写入 worker、task 和首条指令的同一事务中调用，提交后才允许启动执行。 */
  public bindGroupProposal(id: string, groupId: string, botId: string, taskId: string) {
    const bound = this.db.prepare(`UPDATE group_board_tasks SET claimed_by_bot_id = ?, task_id = ?, updated_at = ?
      WHERE id = ? AND group_id = ? AND status = 'queued' AND task_id IS NULL
        AND json_extract(proposal, '$.approvedAt') IS NOT NULL AND json_extract(proposal, '$.plan.suggestedBotId') = ?`)
      .run(botId, taskId, Date.now(), id, groupId, botId).changes;
    if (!bound) throw new Error("任务未经批准或已派发");
  }

  public startGroupProposal(taskId: string): GroupBoardTaskRow | undefined {
    const changed = this.db.prepare(`UPDATE group_board_tasks SET status = 'running', updated_at = ?
      WHERE task_id = ? AND status = 'queued' AND proposal IS NOT NULL`).run(Date.now(), taskId).changes;
    return changed ? this.findGroupBoardTaskByTaskId(taskId) : undefined;
  }

  public getGroupBoardTask(id: string): GroupBoardTaskRow | undefined {
    const row = this.db.prepare(`${GROUP_BOARD_TASK_SELECT} WHERE id = ?`).get(id) as GroupBoardTaskRaw | undefined;
    return row ? parseGroupBoardTask(row) : undefined;
  }

  public listGroupBoardTasks(groupId: string): GroupBoardTaskRow[] {
    const rows = this.db
      .prepare(`${GROUP_BOARD_TASK_SELECT} WHERE group_id = ? ORDER BY created_at ASC`)
      .all(groupId) as GroupBoardTaskRaw[];
    return rows.map(parseGroupBoardTask);
  }

  /** 执行任务（worker task）反查其认领的任务板条目：任务终态时回写任务板状态 */
  public findGroupBoardTaskByTaskId(taskId: string): GroupBoardTaskRow | undefined {
    const row = this.db
      .prepare(`${GROUP_BOARD_TASK_SELECT} WHERE task_id = ? ORDER BY created_at DESC LIMIT 1`)
      .get(taskId) as GroupBoardTaskRaw | undefined;
    return row ? parseGroupBoardTask(row) : undefined;
  }

  /** 定向认领：条件 UPDATE 即互斥锁，同一条任务只会被一个 Bot 认领成功 */
  public claimGroupBoardTask(id: string, groupId: string, botId: string, taskId?: string | null): boolean {
    return (
      this.db
        .prepare(
          `UPDATE group_board_tasks SET status = 'claimed', claimed_by_bot_id = ?, task_id = ?, updated_at = ?
           WHERE id = ? AND group_id = ? AND ${BOARD_CLAIMABLE}
             AND NOT EXISTS (SELECT 1 FROM group_board_tasks prior WHERE prior.task_id = ?)`
        )
        .run(botId, taskId ?? null, Date.now(), id, groupId, botId, taskId ?? null).changes === 1
    );
  }

  /** 自动认领群内最早一条未认领任务（先到先得） */
  public claimNextGroupBoardTask(groupId: string, botId: string, taskId?: string | null): GroupBoardTaskRow | undefined {
    const tx = this.db.transaction((): GroupBoardTaskRow | undefined => {
      const next = this.db
        .prepare(
          `SELECT id FROM group_board_tasks WHERE group_id = ? AND ${BOARD_CLAIMABLE}
           ORDER BY assignee_bot_id IS NULL, created_at ASC, rowid ASC LIMIT 1`
        )
        .get(groupId, botId) as { id: string } | undefined;
      if (!next) return undefined;
      return this.claimGroupBoardTask(next.id, groupId, botId, taskId) ? this.getGroupBoardTask(next.id) : undefined;
    });
    return tx();
  }

  public appendGroupBoardTaskProgress(id: string, entry: GroupBoardTaskProgress): GroupBoardTaskRow | undefined {
    const row = this.getGroupBoardTask(id);
    if (!row || (row.status !== "claimed" && row.status !== "running")) return undefined;
    const progress = [...row.progress, entry];
    this.db.prepare("UPDATE group_board_tasks SET progress = ?, updated_at = ? WHERE id = ? AND status IN ('claimed','running')").run(JSON.stringify(progress), Date.now(), id);
    return this.getGroupBoardTask(id);
  }

  public setGroupBoardTaskPendingApproval(id: string, summary: string): GroupBoardTaskRow | undefined {
    const row = this.getGroupBoardTask(id);
    if (!row || ["completed", "cancelled", "failed"].includes(row.status)) return undefined;
    const now = Date.now();
    const progress = [...row.progress, { phase: "decision_gate", summary, timestamp: now }];
    this.db
      .prepare("UPDATE group_board_tasks SET status = 'pending_approval', progress = ?, updated_at = ? WHERE id = ?")
      .run(JSON.stringify(progress), now, id);
    return this.getGroupBoardTask(id);
  }

  public reviewGroupBoardTask(
    id: string,
    decision: "approved" | "revising",
    note?: string | null
  ): GroupBoardTaskRow | undefined {
    const row = this.getGroupBoardTask(id);
    if (!row) return undefined;
    if (!["pending_approval", "submitted", "claimed", "running", "completed", "failed", "revising"].includes(row.status)) {
      return undefined;
    }
    const now = Date.now();
    const summary = decision === "approved"
      ? (note?.trim() ? `审核通过：${note.trim()}` : "审核通过")
      : (note?.trim() ? `退回修订：${note.trim()}` : "退回修订");
    const progress = [...row.progress, { phase: decision === "approved" ? "approved" : "revising", summary, timestamp: now }];
    const nextStatus = decision === "approved" ? "approved" : "revising";
    this.db
      .prepare("UPDATE group_board_tasks SET status = ?, progress = ?, updated_at = ? WHERE id = ?")
      .run(nextStatus, JSON.stringify(progress), now, id);
    return this.getGroupBoardTask(id);
  }

  // ---------- 群聊决策门（对标 Orca gate-create / gate-resolve） ----------

  public createDecisionGate(input: {
    id: string;
    groupId: string;
    taskId?: string | null;
    boardTaskId?: string | null;
    botId?: string | null;
    question: string;
    options: Array<{ key: string; label: string; description?: string }>;
  }): DecisionGateRow {
    const now = Date.now();
    this.db
      .prepare(
        `INSERT INTO decision_gates (id, group_id, task_id, board_task_id, bot_id, question, options, status, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?)`
      )
      .run(
        input.id,
        input.groupId,
        input.taskId ?? null,
        input.boardTaskId ?? null,
        input.botId ?? null,
        input.question,
        JSON.stringify(input.options),
        now
      );
    return this.getDecisionGate(input.id)!;
  }

  public getDecisionGate(id: string): DecisionGateRow | undefined {
    const raw = this.db.prepare("SELECT * FROM decision_gates WHERE id = ?").get(id) as DecisionGateRaw | undefined;
    return raw ? parseDecisionGate(raw) : undefined;
  }

  public listDecisionGates(groupId: string, limit = 100): DecisionGateRow[] {
    const rows = this.db
      .prepare("SELECT * FROM decision_gates WHERE group_id = ? ORDER BY created_at DESC LIMIT ?")
      .all(groupId, limit) as DecisionGateRaw[];
    return rows.map(parseDecisionGate);
  }

  public resolveDecisionGate(input: {
    id: string;
    status: "resolved" | "rejected" | "cancelled";
    selectedOption?: string | null;
    note?: string | null;
    resolvedBy?: string;
  }): DecisionGateRow | undefined {
    const now = Date.now();
    const changed = this.db
      .prepare(
        `UPDATE decision_gates
         SET status = ?, selected_option = ?, note = ?, resolved_by = ?, resolved_at = ?
         WHERE id = ? AND status = 'pending'`
      )
      .run(
        input.status,
        input.selectedOption ?? null,
        input.note ?? null,
        input.resolvedBy ?? "user",
        now,
        input.id
      ).changes;
    if (changed !== 1) return undefined;
    return this.getDecisionGate(input.id);
  }

  /** 审批前只允许取消，运行结果仅能结算一次。 */
  public finishGroupBoardTask(
    id: string,
    status: "completed" | "failed" | "cancelled",
    output?: string | null,
    error?: string | null
  ): GroupBoardTaskRow | undefined {
    const now = Date.now();
    const changed = this.db
      .prepare(
        `UPDATE group_board_tasks SET status = ?, output = ?, error = ?, updated_at = ?, completed_at = ?
         WHERE id = ? AND (status IN ('claimed', 'submitted', 'running')
           OR (status = 'queued' AND (? <> 'completed' OR task_id IS NOT NULL))
           OR (status IN ('pending_approval','revising','approved') AND task_id IS NOT NULL)
           OR (status IN ('open','waiting_dependency','pending_approval','revising','approved') AND ? = 'cancelled'))`
      )
      .run(status, output ?? null, error ?? null, now, now, id, status, status).changes;
    return changed === 1 ? this.getGroupBoardTask(id) : undefined;
  }

  public deleteGroupBoardTask(id: string): boolean {
    return this.db.prepare(`DELETE FROM group_board_tasks WHERE id = ?
      AND status IN ('completed','failed','cancelled')
      AND NOT EXISTS (SELECT 1 FROM group_board_tasks child WHERE child.prerequisite_id=group_board_tasks.id
        AND child.group_id=group_board_tasks.group_id AND child.status NOT IN ('completed','failed','cancelled'))`).run(id).changes > 0;
  }

  // ---------- Worker：身份 / 指令队列（可覆盖） / 邮箱（只追加） / 审计 ----------

  public createWorker(row: {
    id: string;
    agentKind: "builtin" | "cli";
    agent?: string | null;
    botId?: string | null;
    groupId?: string | null;
    projectPath: string;
    taskId?: string | null;
    runId?: string | null;
    runTaskId?: string | null;
    worktreePath?: string | null;
    branchName?: string | null;
    baseRef?: string | null;
  }) {
    const now = Date.now();
    this.db
      .prepare(
        `INSERT INTO workers (id, agent_kind, agent, bot_id, group_id, project_path, task_id, run_id, run_task_id, worktree_path, branch_name, base_ref, keep_open, paused, terminal_id, released_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, NULL, NULL, ?, ?)`
      )
      .run(
        row.id,
        row.agentKind,
        row.agent ?? null,
        row.botId ?? null,
        row.groupId ?? null,
        row.projectPath,
        row.taskId ?? null,
        row.runId ?? null,
        row.runTaskId ?? null,
        row.worktreePath ?? null,
        row.branchName ?? null,
        row.baseRef ?? null,
        now,
        now
      );
  }

  public getWorker(id: string): WorkerRow | undefined {
    return this.db.prepare("SELECT * FROM workers WHERE id = ?").get(id) as WorkerRow | undefined;
  }

  public listWorkers(filter: { groupId?: string; includeReleased?: boolean; limit?: number } = {}): WorkerRow[] {
    const conds: string[] = [];
    const args: unknown[] = [];
    if (filter.groupId) {
      conds.push("group_id = ?");
      args.push(filter.groupId);
    }
    if (!filter.includeReleased) conds.push("released_at IS NULL");
    const where = conds.length > 0 ? `WHERE ${conds.join(" AND ")}` : "";
    args.push(filter.limit ?? 200);
    return this.db.prepare(`SELECT * FROM workers ${where} ORDER BY created_at DESC LIMIT ?`).all(...args) as WorkerRow[];
  }

  public setWorkerTask(id: string, taskId: string) {
    this.db.prepare("UPDATE workers SET task_id = ?, updated_at = ? WHERE id = ?").run(taskId, Date.now(), id);
  }

  public attachWorkerWorktree(id: string, info: { worktreePath: string; branch: string; baseRef: string }) {
    this.db
      .prepare("UPDATE workers SET worktree_path = ?, branch_name = ?, base_ref = ?, updated_at = ? WHERE id = ?")
      .run(info.worktreePath, info.branch, info.baseRef, Date.now(), id);
  }

  public setWorkerFlags(id: string, patch: { keepOpen?: boolean; paused?: boolean }) {
    const sets: string[] = [];
    const args: unknown[] = [];
    if (patch.keepOpen !== undefined) {
      sets.push("keep_open = ?");
      args.push(patch.keepOpen ? 1 : 0);
    }
    if (patch.paused !== undefined) {
      sets.push("paused = ?");
      args.push(patch.paused ? 1 : 0);
    }
    if (sets.length === 0) return;
    args.push(Date.now(), id);
    this.db.prepare(`UPDATE workers SET ${sets.join(", ")}, updated_at = ? WHERE id = ?`).run(...args);
  }

  public releaseWorker(id: string): boolean {
    return (
      this.db
        .prepare("UPDATE workers SET released_at = ?, updated_at = ? WHERE id = ? AND released_at IS NULL")
        .run(Date.now(), Date.now(), id).changes > 0
    );
  }

  private instructionRow(row: WorkerInstructionRow): WorkerInstructionRow {
    return row;
  }

  /** 入队一条指令；requestId 幂等（重复提交返回既有条目，不产生新轮次） */
  public enqueueWorkerInstruction(
    workerId: string,
    input: {
      prompt: string;
      source?: "user" | "coordinator" | "run";
      requestId?: string | null;
      returnAttemptId?: string;
      expertId?: string | null;
      attachmentIds?: string[];
      modelChoice?: TaskModelChoice;
    }
  ): { instruction: WorkerInstructionRow; position: number; duplicated: boolean } {
    if (input.requestId) {
      const existing = this.workerInstructionForRequest(workerId, input.requestId);
      if (existing) {
        if (input.returnAttemptId && existing.return_attempt_id !== input.returnAttemptId) throw new Error("指令已属于其他轮次，请刷新后核对");
        return { instruction: this.instructionRow(existing), position: this.countQueuedWorkerInstructions(workerId), duplicated: true };
      }
    }
    this.db
      .prepare(
        `INSERT INTO worker_instructions (worker_id, prompt, source, state, request_id, return_attempt_id, expert_id, attachment_ids, model_choice, round, created_at)
         VALUES (?, ?, ?, 'queued', ?, ?, ?, ?, ?, NULL, ?)`
      )
      .run(
        workerId,
        input.prompt,
        input.source ?? "user",
        input.requestId ?? null,
        input.returnAttemptId ?? null,
        input.expertId ?? null,
        JSON.stringify(input.attachmentIds ?? []),
        input.modelChoice ? JSON.stringify(input.modelChoice) : null,
        Date.now()
      );
    const instruction = this.db
      .prepare("SELECT * FROM worker_instructions WHERE worker_id = ? ORDER BY id DESC LIMIT 1")
      .get(workerId) as WorkerInstructionRow;
    return { instruction: this.instructionRow(instruction), position: this.countQueuedWorkerInstructions(workerId), duplicated: false };
  }

  public getWorkerInstruction(id: number): WorkerInstructionRow | undefined {
    return this.db.prepare("SELECT * FROM worker_instructions WHERE id = ?").get(id) as WorkerInstructionRow | undefined;
  }

  public workerInstructionForReturn(workerId: string, attemptId: string): WorkerInstructionRow | undefined {
    return this.db.prepare("SELECT * FROM worker_instructions WHERE worker_id = ? AND return_attempt_id = ?")
      .get(workerId, attemptId) as WorkerInstructionRow | undefined;
  }

  public workerInstructionForRequest(workerId: string, requestId: string): WorkerInstructionRow | undefined {
    return this.db.prepare("SELECT * FROM worker_instructions WHERE worker_id = ? AND request_id = ?")
      .get(workerId, requestId) as WorkerInstructionRow | undefined;
  }

  /** 按幂等键查指令（mailbox.requestShow 用；跨 worker 查最新一条） */
  public findWorkerInstructionByRequestId(requestId: string): WorkerInstructionRow | undefined {
    return this.db
      .prepare("SELECT * FROM worker_instructions WHERE request_id = ? ORDER BY id DESC LIMIT 1")
      .get(requestId) as WorkerInstructionRow | undefined;
  }

  public listWorkerInstructions(workerId: string, limit = 100): WorkerInstructionRow[] {
    return this.db
      .prepare("SELECT * FROM worker_instructions WHERE worker_id = ? ORDER BY id DESC LIMIT ?")
      .all(workerId, limit) as WorkerInstructionRow[];
  }

  public getRunningWorkerRound(workerId: string, round: number): WorkerInstructionRow | undefined {
    return this.db.prepare("SELECT * FROM worker_instructions WHERE worker_id = ? AND round = ? AND state = 'running' ORDER BY id DESC LIMIT 1")
      .get(workerId, round) as WorkerInstructionRow | undefined;
  }

  public countQueuedWorkerInstructions(workerId: string): number {
    const row = this.db
      .prepare("SELECT COUNT(*) AS n FROM worker_instructions WHERE worker_id = ? AND state = 'queued'")
      .get(workerId) as { n: number };
    return row.n;
  }

  /** 最早一条仍在排队的指令（不出队：由调用方标记状态后执行） */
  public nextQueuedWorkerInstruction(workerId: string): WorkerInstructionRow | undefined {
    return this.db
      .prepare("SELECT * FROM worker_instructions WHERE worker_id = ? AND state = 'queued' ORDER BY id ASC LIMIT 1")
      .get(workerId) as WorkerInstructionRow | undefined;
  }

  public markWorkerInstruction(
    id: number,
    patch: { state?: string; round?: number | null; startedAt?: number | null; finishedAt?: number | null; overriddenBy?: string | null; overriddenAt?: number | null }
  ) {
    const sets: string[] = [];
    const args: unknown[] = [];
    if (patch.state !== undefined) {
      sets.push("state = ?");
      args.push(patch.state);
    }
    if (patch.round !== undefined) {
      sets.push("round = ?");
      args.push(patch.round);
    }
    if (patch.startedAt !== undefined) {
      sets.push("started_at = ?");
      args.push(patch.startedAt);
    }
    if (patch.finishedAt !== undefined) {
      sets.push("finished_at = ?");
      args.push(patch.finishedAt);
    }
    if (patch.overriddenBy !== undefined) {
      sets.push("overridden_by = ?");
      args.push(patch.overriddenBy);
    }
    if (patch.overriddenAt !== undefined) {
      sets.push("overridden_at = ?");
      args.push(patch.overriddenAt);
    }
    if (sets.length === 0) return;
    args.push(id);
    this.db.prepare(`UPDATE worker_instructions SET ${sets.join(", ")} WHERE id = ?`).run(...args);
  }

  /** 覆盖：把仍在排队的指令全部标记为 overridden，返回被覆盖的条目（原文进审计，不进模型上下文） */
  public overrideQueuedWorkerInstructions(workerId: string, actor: string): WorkerInstructionRow[] {
    const rows = this.db
      .prepare("SELECT * FROM worker_instructions WHERE worker_id = ? AND state = 'queued' ORDER BY id ASC")
      .all(workerId) as WorkerInstructionRow[];
    if (rows.length === 0) return [];
    const now = Date.now();
    this.db
      .prepare("UPDATE worker_instructions SET state = 'overridden', overridden_by = ?, overridden_at = ? WHERE worker_id = ? AND state = 'queued'")
      .run(actor, now, workerId);
    return rows.map((r) => ({ ...r, state: "overridden", overridden_by: actor, overridden_at: now }));
  }

  public cancelQueuedWorkerInstructions(workerId: string): number {
    return this.db
      .prepare("UPDATE worker_instructions SET state = 'cancelled', finished_at = ? WHERE worker_id = ? AND state = 'queued'")
      .run(Date.now(), workerId).changes;
  }

  public appendMailboxMessage(row: {
    workerId?: string | null;
    to: string;
    type: string;
    subject?: string;
    body?: string;
    priority?: number;
    delivery?: "queue" | "immediate";
    replyTo?: number | null;
    requestId?: string | null;
  }): MailboxMessageRow {
    const now = Date.now();
    const res = this.db
      .prepare(
        `INSERT INTO mailbox_messages (worker_id, to_addr, type, subject, body, priority, delivery, reply_to, request_id, state, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?)`
      )
      .run(
        row.workerId ?? null,
        row.to,
        row.type,
        row.subject ?? "",
        row.body ?? "",
        row.priority ?? 0,
        row.delivery ?? "queue",
        row.replyTo ?? null,
        row.requestId ?? null,
        now
      );
    return {
      id: Number(res.lastInsertRowid),
      worker_id: row.workerId ?? null,
      to_addr: row.to,
      type: row.type,
      subject: row.subject ?? "",
      body: row.body ?? "",
      priority: row.priority ?? 0,
      delivery: row.delivery ?? "queue",
      reply_to: row.replyTo ?? null,
      request_id: row.requestId ?? null,
      state: "pending",
      created_at: now,
      handled_at: null
    };
  }

  public getMailboxMessage(id: number): MailboxMessageRow | undefined {
    return this.db.prepare("SELECT * FROM mailbox_messages WHERE id = ?").get(id) as MailboxMessageRow | undefined;
  }

  public findMailboxByRequestId(requestId: string, to?: string): MailboxMessageRow | undefined {
    return to
      ? (this.db
          .prepare("SELECT * FROM mailbox_messages WHERE to_addr = ? AND request_id = ? ORDER BY id DESC LIMIT 1")
          .get(to, requestId) as MailboxMessageRow | undefined)
      : (this.db
          .prepare("SELECT * FROM mailbox_messages WHERE request_id = ? ORDER BY id DESC LIMIT 1")
          .get(requestId) as MailboxMessageRow | undefined);
  }

  public listMailboxMessages(params: { to?: string; workerId?: string; pendingOnly?: boolean; limit?: number }): MailboxMessageRow[] {
    const conds: string[] = [];
    const args: unknown[] = [];
    if (params.to) {
      conds.push("to_addr = ?");
      args.push(params.to);
    }
    if (params.workerId) {
      conds.push("worker_id = ?");
      args.push(params.workerId);
    }
    if (params.pendingOnly) conds.push("state = 'pending'");
    const where = conds.length > 0 ? `WHERE ${conds.join(" AND ")}` : "";
    args.push(params.limit ?? 200);
    return this.db.prepare(`SELECT * FROM mailbox_messages ${where} ORDER BY id DESC LIMIT ?`).all(...args) as MailboxMessageRow[];
  }

  public markMailboxHandled(id: number): boolean {
    return (
      this.db
        .prepare("UPDATE mailbox_messages SET state = 'handled', handled_at = ? WHERE id = ? AND state = 'pending'")
        .run(Date.now(), id).changes > 0
    );
  }

  public appendWorkerAudit(row: {
    workerId: string;
    action: string;
    actor?: string;
    originalInstructionId?: number | null;
    originalPrompt?: string | null;
    newPrompt?: string | null;
    reason?: string | null;
  }): WorkerAuditRow {
    const now = Date.now();
    const res = this.db
      .prepare(
        `INSERT INTO worker_audit (worker_id, action, actor, original_instruction_id, original_prompt, new_prompt, reason, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        row.workerId,
        row.action,
        row.actor ?? "user",
        row.originalInstructionId ?? null,
        row.originalPrompt ?? null,
        row.newPrompt ?? null,
        row.reason ?? null,
        now
      );
    return {
      id: Number(res.lastInsertRowid),
      worker_id: row.workerId,
      action: row.action,
      actor: row.actor ?? "user",
      original_instruction_id: row.originalInstructionId ?? null,
      original_prompt: row.originalPrompt ?? null,
      new_prompt: row.newPrompt ?? null,
      reason: row.reason ?? null,
      created_at: now
    };
  }

  public listWorkerAudit(workerId: string, limit = 100): WorkerAuditRow[] {
    return this.db
      .prepare("SELECT * FROM worker_audit WHERE worker_id = ? ORDER BY id DESC LIMIT ?")
      .all(workerId, limit) as WorkerAuditRow[];
  }

  /** cli 运行时：绑定 / 解绑 worker 的 PTY 句柄 */
  public setWorkerTerminal(id: string, terminalId: string | null) {
    this.db.prepare("UPDATE workers SET terminal_id = ?, updated_at = ? WHERE id = ?").run(terminalId, Date.now(), id);
  }

  // ---------- 跨任务 Run / Task DAG（二期） ----------

  public createRun(row: { id: string; objective: string; projectPath?: string | null }) {
    const now = Date.now();
    this.db
      .prepare("INSERT INTO runs (id, objective, project_path, status, created_at, updated_at) VALUES (?, ?, ?, 'active', ?, ?)")
      .run(row.id, row.objective, row.projectPath ?? null, now, now);
  }

  public getRun(id: string): RunRow | undefined {
    return this.db.prepare("SELECT * FROM runs WHERE id = ?").get(id) as RunRow | undefined;
  }

  public listRuns(limit = 50): RunRow[] {
    return this.db.prepare("SELECT * FROM runs ORDER BY created_at DESC LIMIT ?").all(limit) as RunRow[];
  }

  public listActiveRunIds(): string[] {
    return (this.db.prepare("SELECT id FROM runs WHERE status = 'active' ORDER BY created_at ASC").all() as { id: string }[])
      .map((row) => row.id);
  }

  public settleInterruptedRunTasks(): number {
    return this.db.prepare(`UPDATE run_tasks
       SET status = 'failed', note = '引擎重启后未能确认上一次执行结果。未自动重跑；请先检查工作树与执行记录。', updated_at = ?
       WHERE status = 'dispatched' AND EXISTS (
         SELECT 1 FROM runs WHERE runs.id = run_tasks.run_id AND runs.status = 'active'
       ) AND (task_id IS NULL OR NOT EXISTS (
         SELECT 1 FROM tasks WHERE tasks.id = run_tasks.task_id AND tasks.status IN ('queued', 'running', 'waiting_input')
       )) AND NOT EXISTS (
         SELECT 1 FROM tasks WHERE tasks.id = run_tasks.task_id AND tasks.status = 'completed'
       )`).run(Date.now()).changes;
  }

  public listUnsettledCompletedRunTasks(): RunTaskRow[] {
    return this.db.prepare(`SELECT run_tasks.* FROM run_tasks
      JOIN tasks ON tasks.id = run_tasks.task_id JOIN runs ON runs.id = run_tasks.run_id
      WHERE run_tasks.status = 'dispatched' AND tasks.status = 'completed' AND runs.status = 'active'`).all() as RunTaskRow[];
  }

  public setRunStatus(id: string, status: string) {
    this.db.prepare("UPDATE runs SET status = ?, updated_at = ? WHERE id = ?").run(status, Date.now(), id);
  }

  public createRunTask(row: {
    contract?: RunTaskContract;
    baseline?: string;
    id: string;
    runId: string;
    spec: string;
    deps?: string[];
    status?: string;
    expertId?: string | null;
    preferredModelId?: string | null;
    retryOf?: string | null;
    attempts?: number;
    note?: string | null;
  }) {
    const now = Date.now();
    this.db
      .prepare(
        `INSERT INTO run_tasks (id, run_id, spec, deps, status, expert_id, preferred_model_id, worker_id, task_id, retry_of, attempts, note, result, created_at, updated_at, contract_json, baseline_json)
         VALUES (?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?, ?, NULL, ?, ?, ?, ?)`
      )
      .run(
        row.id,
        row.runId,
        row.spec,
        JSON.stringify(row.deps ?? []),
        row.status ?? (row.deps && row.deps.length > 0 ? "pending" : "ready"),
        row.expertId ?? null,
        row.preferredModelId ?? null,
        row.retryOf ?? null,
        row.attempts ?? 0,
        row.note ?? null,
        now,
        now,
        row.contract ? JSON.stringify(row.contract) : null,
        row.baseline ?? null
      );
  }

  public getRunTask(id: string): RunTaskRow | undefined {
    return this.db.prepare("SELECT * FROM run_tasks WHERE id = ?").get(id) as RunTaskRow | undefined;
  }

  public listRunTasks(runId: string): RunTaskRow[] {
    return this.db.prepare("SELECT * FROM run_tasks WHERE run_id = ? ORDER BY created_at ASC").all(runId) as RunTaskRow[];
  }

  public updateRunTask(
    id: string,
    patch: {
      status?: string;
      workerId?: string | null;
      taskId?: string | null;
      note?: string | null;
      result?: string | null;
      attempts?: number;
    }
  ) {
    const sets: string[] = [];
    const args: unknown[] = [];
    if (patch.status !== undefined) {
      sets.push("status = ?");
      args.push(patch.status);
    }
    if (patch.workerId !== undefined) {
      sets.push("worker_id = ?");
      args.push(patch.workerId);
    }
    if (patch.taskId !== undefined) {
      sets.push("task_id = ?");
      args.push(patch.taskId);
    }
    if (patch.note !== undefined) {
      sets.push("note = ?");
      args.push(patch.note);
    }
    if (patch.result !== undefined) {
      sets.push("result = ?");
      args.push(patch.result);
    }
    if (patch.attempts !== undefined) {
      sets.push("attempts = ?");
      args.push(patch.attempts);
    }
    if (sets.length === 0) return;
    args.push(Date.now(), id);
    this.db.prepare(`UPDATE run_tasks SET ${sets.join(", ")}, updated_at = ? WHERE id = ?`).run(...args);
  }

  /** 重试链根（沿 retry_of 回溯） */
  public runTaskChainRoot(id: string): string {
    let current = this.getRunTask(id);
    const guard = new Set<string>();
    while (current?.retry_of && !guard.has(current.id)) {
      guard.add(current.id);
      const parent = this.getRunTask(current.retry_of);
      if (!parent) break;
      current = parent;
    }
    return current?.id ?? id;
  }

  /** 该重试链上已失败的次数（同一链连续 3 次失败即熔断） */
  public countRunTaskChainFailures(id: string): number {
    const root = this.runTaskChainRoot(id);
    const row = this.db
      .prepare(
        `WITH RECURSIVE chain(id) AS (
           SELECT ?
           UNION ALL
           SELECT t.id FROM run_tasks t JOIN chain c ON t.retry_of = c.id
         )
         SELECT COUNT(*) AS n FROM run_tasks WHERE id IN (SELECT id FROM chain) AND status = 'failed'`
      )
      .get(root) as { n: number };
    return row.n;
  }
}

const TASK_SELECT =
  "SELECT id, prompt, title, require_plan_approval as requirePlanApproval, untrusted_event as untrustedEvent, workspace_path as workspacePath, status, isolation, worktree_path as worktreePath, branch_name as branchName, base_ref as baseRef, worktree_state as worktreeState, round, priority, claimed_by as claimedBy, lease_token as leaseToken, lease_expires_at as leaseExpiresAt, lease_epoch as leaseEpoch, parent_task_id as parentTaskId, claim_mode as claimMode, expert_id as expertId, attachment_ids as attachmentIdsJson, group_id as groupId, bot_id as botId, worker_id as workerId, extra_roots as extraRootsJson, archived_at as archivedAt, created_at as createdAt, updated_at as updatedAt, MAX(created_at, COALESCE((SELECT created_at FROM task_transcript WHERE task_id = tasks.id AND content <> '' ORDER BY created_at DESC LIMIT 1), created_at)) as lastConversationAt FROM tasks";

// Shared SQL for directed and automatic claim. Recheck the authoritative
// predecessor at UPDATE time, even if a stale client thought the item was open.
const BOARD_CLAIMABLE = `status='open' AND claimed_by_bot_id IS NULL AND proposal IS NULL
  AND (assignee_bot_id IS NULL OR assignee_bot_id=?)
  AND (prerequisite_id IS NULL OR EXISTS (
    SELECT 1 FROM group_board_tasks parent WHERE parent.id=group_board_tasks.prerequisite_id
      AND parent.group_id=group_board_tasks.group_id AND parent.status='completed'
  ))`;

const GROUP_BOARD_TASK_SELECT =
  "SELECT id, group_id as groupId, title, instruction, publisher, status, prerequisite_id as prerequisiteId, assignee_bot_id as assigneeBotId, claimed_by_bot_id as claimedByBotId, task_id as taskId, progress, output, error, created_at as createdAt, updated_at as updatedAt, completed_at as completedAt FROM group_board_tasks";

export interface GroupBoardTaskRow {
  id: string;
  groupId: string;
  title: string;
  instruction: string;
  /** 发布者：user 或 Bot ID */
  publisher: string;
  status: GroupBoardTaskStatus;
  prerequisiteId: string | null;
  assigneeBotId: string | null;
  claimedByBotId: string | null;
  /** 认领后绑定的执行任务（worker task） */
  taskId: string | null;
  progress: GroupBoardTaskProgress[];
  output: string | null;
  error: string | null;
  createdAt: number;
  updatedAt: number;
  completedAt: number | null;
}

type GroupBoardTaskRaw = Omit<GroupBoardTaskRow, "progress"> & { progress: string };

function parseGroupBoardTask(row: GroupBoardTaskRaw): GroupBoardTaskRow {
  let progress: GroupBoardTaskProgress[] = [];
  try {
    const parsed = JSON.parse(row.progress) as unknown;
    if (Array.isArray(parsed)) progress = parsed as GroupBoardTaskProgress[];
  } catch {
    progress = [];
  }
  return { ...row, progress };
}

export interface TaskRow {
  id: string;
  prompt: string;
  title: string | null;
  requirePlanApproval: number;
  untrustedEvent: number;
  workspacePath: string;
  status: "queued" | "running" | "waiting_input" | "completed" | "failed" | "cancelled" | "interrupted";
  isolation: "local" | "worktree";
  worktreePath: string | null;
  branchName: string | null;
  baseRef: string | null;
  worktreeState: "active" | "applied" | "discarded" | null;
  round: number;
  priority: number;
  claimedBy: string | null;
  leaseToken?: string | null;
  leaseExpiresAt?: number | null;
  leaseEpoch?: number;
  parentTaskId: string | null;
  claimMode: "auto" | "manual";
  expertId: string | null;
  attachmentIdsJson: string | null;
  /** 附加根 JSON 数组字符串（null = 单根） */
  extraRootsJson: string | null;
  groupId: string | null;
  botId: string | null;
  /** 归属 worker（null = 普通任务） */
  workerId: string | null;
  /** 归档时间（null = 未归档）；归档任务不进侧栏列表与共享队列 */
  archivedAt: number | null;
  createdAt: number;
  updatedAt: number;
  lastConversationAt?: number;
}

export interface PluginRow {
  id: string;
  name: string;
  version: string;
  description: string;
  expert_ids: string;
  files: string;
  source: string;
  enabled: number;
  created_at: number;
}

const PROJECT_CONVERSATION_SELECT = `SELECT id, kind, title, created_at AS createdAt, updated_at AS updatedAt,
  archived, message_count AS messageCount, imported_at AS importedAt, rowid AS cursor`;
type StoredProjectConversation = Omit<ProjectConversationSummary, "archived"> & { archived: number };

const MEMORY_SEARCH_INDEX_VERSION = 2; // Rebuild hashed postings for diagnostic aliases and exact code/module matches.
const MEMORY_SELECT = `
  SELECT id, scope, project_path AS projectPath, bot_id AS botId, content,
    created_at AS createdAt, updated_at AS updatedAt, source, pinned,
    source_task_id AS sourceTaskId, source_session_id AS sourceSessionId,
    (SELECT evidence FROM project_memory_provenance WHERE memory_id=memories.id) AS evidenceJson,
    (SELECT superseded_at FROM project_memory_provenance WHERE memory_id=memories.id) AS supersededAt,
    (SELECT superseded_by FROM project_memory_provenance WHERE memory_id=memories.id) AS supersededBy,
    (SELECT c.topic FROM project_memory_claims c JOIN project_memory_provenance cp ON cp.memory_id=c.memory_id
      JOIN project_memory_claims other ON other.path=c.path AND other.group_key=c.group_key AND other.memory_id!=c.memory_id
      JOIN project_memory_provenance op ON op.memory_id=other.memory_id
      JOIN memories om ON om.id=other.memory_id AND om.scope='project' AND om.project_path=c.path AND om.bot_id IS NULL
      WHERE c.memory_id=memories.id AND memories.scope='project' AND memories.project_path=c.path AND memories.bot_id IS NULL
        AND cp.superseded_at IS NULL AND op.superseded_at IS NULL AND (
          (c.kind='incident' AND other.kind='incident' AND c.value!=other.value) OR
          (c.kind='decision' AND other.kind='decision' AND c.value!=other.value) OR
          (c.kind='decision' AND other.kind='ruled-out' AND c.value=other.value) OR
          (c.kind='ruled-out' AND other.kind='decision' AND c.value=other.value)) LIMIT 1) AS conflictTopic
  FROM memories`;

export interface MemoryRow {
  id: string;
  scope: "global" | "project" | "bot";
  projectPath: string | null;
  botId: string | null;
  content: string;
  createdAt: number;
  updatedAt: number;
  source: "manual" | "automatic";
  pinned: boolean;
  sourceTaskId: string | null;
  sourceSessionId: string | null;
  provenance?: ProjectMemoryProvenance;
}

type StoredMemoryRow = Omit<MemoryRow, "pinned"> & { pinned: number; evidenceJson: string | null; supersededAt: number | null; supersededBy: string | null; conflictTopic: string | null };
type MemoryScopeInput = Pick<MemoryRow, "scope"> & Partial<Pick<MemoryRow, "projectPath" | "botId">>;
type MemoryIdentity = Pick<MemoryRow, "scope" | "projectPath" | "botId"> & { scopeId: string };

function projectMemoryVocabulary() {
  const byContent = new Map<string, MemorySummaryInsight>();
  const add = (insight: MemorySummaryInsight) => byContent.set(formatMemorySummaryInsight(insight), insight);
  for (const [topic, choices] of Object.entries(MEMORY_SUMMARY_CHOICES)) {
    for (const choice of choices) {
      for (const rationale of MEMORY_SUMMARY_RATIONALES) {
        add({ kind: "decision", topic, choice, rationale });
        add({ kind: "decision", topic, choice, rationale, confirmed: true });
      }
      for (const reason of MEMORY_SUMMARY_REASONS) add({ kind: "ruled-out", topic, choice, reason });
    }
  }
  for (const item of MEMORY_SUMMARY_INCIDENTS) add({ kind: "incident", ...item });
  return byContent;
}

function projectMemoryClaim(insight?: MemorySummaryInsight) {
  if (!isMemorySummaryInsight(insight) || insight.kind === "verification") return;
  const { kind, topic } = insight;
  const factKey = createHash("sha256").update(memorySummaryFactText(insight)).digest("hex");
  if (insight.kind === "incident") {
    const signature = topic === "对话上下文" ? "context-budget-error" : insight.symptom;
    return { kind, topic, factKey, group: `incident:${topic}:${signature}`, value: factKey };
  }
  // Domains like frontend languages and storage can coexist in a project. A
  // differing positive choice alone is not a reliable conflict for those.
  const exclusive = new Set(["依赖管理", "回复语言", "列表加载", "消息更新"]);
  if (!exclusive.has(topic)) {
    if (kind === "decision" || kind === "ruled-out") return { kind, topic, factKey, group: `choice:${topic}:${insight.choice}`, value: insight.choice };
  }
  return { kind, topic, factKey, group: `choice:${topic}`, value: insight.choice };
}

function parseMemoryRow({ evidenceJson, supersededAt, supersededBy, conflictTopic, ...row }: StoredMemoryRow): MemoryRow {
  let provenance: ProjectMemoryProvenance = {};
  if (evidenceJson && row.scope === "project") {
    try {
      const parsed = JSON.parse(evidenceJson);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) provenance = parsed;
    } catch { /* malformed historical metadata does not affect the memory body */ }
  }
  if (supersededAt !== null) Object.assign(provenance, { supersededAt, supersededBy });
  if (conflictTopic) provenance.conflict = { topic: conflictTopic, state: "unresolved" };
  return { ...row, pinned: row.pinned === 1, ...(Object.keys(provenance).length ? { provenance } : {}) };
}

function memoryIdentity(row: MemoryScopeInput): MemoryIdentity {
  const projectPath = row.projectPath ?? null;
  const botId = row.botId ?? null;
  if (row.scope === "global" && projectPath === null && botId === null) {
    return { scope: "global", projectPath: null, botId: null, scopeId: "" };
  }
  if (row.scope === "project" && botId === null && projectPath && !projectPath.includes("\0") && path.isAbsolute(projectPath)) {
    const canonical = path.resolve(projectPath);
    return { scope: "project", projectPath: canonical, botId: null, scopeId: canonical };
  }
  if (row.scope === "bot" && projectPath === null && botId && botId === botId.trim() && !botId.includes("\0")) {
    return { scope: "bot", projectPath: null, botId, scopeId: botId };
  }
  throw new Error("记忆作用域与项目或 Bot 标识不匹配");
}

function memoryContextIdentities(projectPath?: string, botId?: string): MemoryIdentity[] {
  const scopes = [memoryIdentity({ scope: "global" })];
  if (projectPath && !projectPath.includes("\0") && path.isAbsolute(projectPath)) scopes.push(memoryIdentity({ scope: "project", projectPath }));
  if (botId && botId === botId.trim() && !botId.includes("\0")) scopes.push(memoryIdentity({ scope: "bot", botId }));
  return scopes;
}

function memoryContent(content: string): string {
  const clipped = Array.from(content.trim()).slice(0, 500).join("");
  if (!clipped) throw new Error("记忆内容不能为空");
  return clipped;
}

function memoryContentKey(content: string): string {
  // No plaintext tombstones. Keep strict scope and punctuation so semantically different facts aren't merged.
  const normalized = content.normalize("NFC").trim().replace(/\s+/gu, " ").toLowerCase();
  return createHash("sha256").update(normalized).digest("hex");
}

// 旧表 expert_id 有 NOT NULL 约束。空串仅存在于 SQLite，业务层统一使用 null。
const BOT_SELECT = `SELECT id, name, avatar, NULLIF(expert_id, '') AS expert_id, legacy_expert_id, persona,
  preferred_model_id, reasoning_effort, COALESCE(NULLIF(agent_runner, ''), 'builtin') AS agent_runner,
  directory, project_path, enabled, approval_mode, created_by, created_at, updated_at FROM bots`;

export interface BotRow {
  id: string;
  name: string;
  avatar: string;
  expert_id: string | null;
  legacy_expert_id?: string | null;
  persona: string;
  preferred_model_id: string | null;
  reasoning_effort?: ReasoningEffort;
  agent_runner?: "builtin" | "codex" | "claude" | "gemini" | "kimi";
  directory: string;
  project_path: string | null;
  enabled: number;
  approval_mode: BotApprovalMode;
  created_by: string;
  created_at: number;
  updated_at: number;
}

export interface BotAutomationRow {
  id: string;
  bot_id: string;
  name: string;
  prompt: string;
  enabled: number;
  trigger_type: BotTriggerType;
  project_path: string | null;
  group_id: string | null;
  isolation: "worktree" | "local";
  schedule: string | null;
  timezone: string;
  run_at?: number | null;
  precheck_command?: string | null;
  precheck_timeout_sec?: number;
  next_run_at: number | null;
  last_run_at: number | null;
  last_run_status: BotRunStatus | null;
  webhook_token: string | null;
  webhook_signing_key: string | null;
  webhook_filter: string;
  require_signature: number;
  created_at: number;
  updated_at: number;
}

interface BotWebhookReceipt {
  delivery_id: string;
  request_hash: string | null;
  content_hash: string | null;
  run_id: string | null;
  status: string;
}

export interface BotRunRow {
  id: string;
  automation_id: string;
  bot_id: string;
  trigger_type: BotTriggerType;
  status: BotRunStatus;
  scheduled_key: string | null;
  scheduled_at: number | null;
  scheduled_timezone: string | null;
  delivery_id: string | null;
  event_name: string | null;
  task_id: string | null;
  worker_id: string | null;
  project_path: string | null;
  prompt: string;
  result: string | null;
  error: string | null;
  created_at: number;
  started_at: number | null;
  finished_at: number | null;
  updated_at: number;
}

export interface GroupRow {
  id: string;
  name: string;
  project_path: string;
  isolation: "local" | "worktree";
  group_soul?: string;
  created_at: number;
  updated_at: number;
}

export interface GroupMessageRow {
  id: number;
  groupId: string;
  sender: "user" | "bot" | "system";
  botId: string | null;
  kind: "text" | "progress" | "result" | "approval" | "board" | "collab" | "gate";
  content: string;
  taskId: string | null;
  meta: Record<string, unknown> | null;
  createdAt: number;
}

interface DecisionGateRaw {
  id: string;
  group_id: string;
  task_id: string | null;
  board_task_id: string | null;
  bot_id: string | null;
  question: string;
  options: string;
  status: "pending" | "resolved" | "rejected" | "cancelled";
  selected_option: string | null;
  note: string | null;
  resolved_by: string | null;
  created_at: number;
  resolved_at: number | null;
}

export interface DecisionGateRow {
  id: string;
  groupId: string;
  taskId: string | null;
  boardTaskId: string | null;
  botId: string | null;
  question: string;
  options: Array<{ key: string; label: string; description?: string }>;
  status: "pending" | "resolved" | "rejected" | "cancelled";
  selectedOption: string | null;
  note: string | null;
  resolvedBy: string | null;
  createdAt: number;
  resolvedAt: number | null;
}

function parseDecisionGate(raw: DecisionGateRaw): DecisionGateRow {
  let options: Array<{ key: string; label: string; description?: string }> = [];
  try {
    const parsed = JSON.parse(raw.options);
    if (Array.isArray(parsed)) options = parsed;
  } catch { /* ignore */ }
  return {
    id: raw.id,
    groupId: raw.group_id,
    taskId: raw.task_id,
    boardTaskId: raw.board_task_id,
    botId: raw.bot_id,
    question: raw.question,
    options,
    status: raw.status,
    selectedOption: raw.selected_option,
    note: raw.note,
    resolvedBy: raw.resolved_by,
    createdAt: raw.created_at,
    resolvedAt: raw.resolved_at
  };
}

export interface WorkerRow {
  id: string;
  agent_kind: string;
  agent: string | null;
  bot_id: string | null;
  group_id: string | null;
  project_path: string;
  task_id: string | null;
  run_id: string | null;
  run_task_id: string | null;
  worktree_path: string | null;
  branch_name: string | null;
  base_ref: string | null;
  keep_open: number;
  paused: number;
  terminal_id: string | null;
  released_at: number | null;
  created_at: number;
  updated_at: number;
}

export interface RunRow {
  id: string;
  objective: string;
  project_path: string | null;
  status: string;
  created_at: number;
  updated_at: number;
}

export interface RunTaskRow {
  contract_json?: string | null;
  baseline_json?: string | null;
  id: string;
  run_id: string;
  spec: string;
  deps: string;
  status: string;
  expert_id: string | null;
  preferred_model_id: string | null;
  worker_id: string | null;
  task_id: string | null;
  retry_of: string | null;
  attempts: number;
  note: string | null;
  result: string | null;
  created_at: number;
  updated_at: number;
}

export interface WorkerInstructionRow {
  id: number;
  worker_id: string;
  prompt: string;
  source: string;
  state: string;
  request_id: string | null;
  return_attempt_id: string | null;
  expert_id: string | null;
  attachment_ids: string;
  model_choice: string | null;
  round: number | null;
  created_at: number;
  started_at: number | null;
  finished_at: number | null;
  overridden_by: string | null;
  overridden_at: number | null;
}

export interface MailboxMessageRow {
  id: number;
  worker_id: string | null;
  to_addr: string;
  type: string;
  subject: string;
  body: string;
  priority: number;
  delivery: string;
  reply_to: number | null;
  request_id: string | null;
  state: string;
  created_at: number;
  handled_at: number | null;
}

export interface WorkerAuditRow {
  id: number;
  worker_id: string;
  action: string;
  actor: string;
  original_instruction_id: number | null;
  original_prompt: string | null;
  new_prompt: string | null;
  reason: string | null;
  created_at: number;
}

const JOB_SELECT =
  "SELECT id, task_id as taskId, workspace_path as workspacePath, command, pid, status, exit_code as exitCode, log_path as logPath, created_at as createdAt, updated_at as updatedAt FROM jobs";

export interface JobRow {
  id: string;
  taskId: string;
  workspacePath: string;
  command: string;
  pid: number | null;
  status: string;
  exitCode: number | null;
  logPath: string;
  createdAt: number;
  updatedAt: number;
}

// FIX: 原脚本此处混入「请谨慎使用此类代码。」且整段掉缩进，已还原
export const daemonDb = new DaemonDatabase(daemonConfig.dbPath);
