import type Database from "better-sqlite3";
import { createRequire } from "node:module";
import type { TaskModelChoice } from "@myagent/protocol-sdk";
import { daemonConfig } from "../config.js";
import type { TaskModelSelection } from "../orchestrator/dag-engine.js";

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
          all: (...args: unknown[]) => stmt.all(...normalizeArgs(args))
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
  expertId?: string;
  attachmentIds: string[];
  modelChoice?: TaskModelChoice;
  modelSelection?: TaskModelSelection;
}

/** 执行中追问的排队记录（本轮结束后按入队顺序自动续跑） */
export interface QueuedFollowUp {
  id: number;
  taskId: string;
  prompt: string;
  expertId?: string;
  attachmentIds: string[];
  modelChoice?: TaskModelChoice;
  createdAt: number;
}

interface FollowUpRow {
  id: number;
  task_id: string;
  prompt: string;
  expert_id: string | null;
  attachment_ids: string;
  model_choice: string | null;
  created_at: number;
}

class DaemonDatabase {
  public db: Database.Database;

  constructor(dbPath: string) {
    this.db = openDatabase(dbPath);
    this.db.pragma("journal_mode = WAL");
    this.initSchema();
  }

  private initSchema() {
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

      CREATE TABLE IF NOT EXISTS task_rounds (
        task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
        round INTEGER NOT NULL,
        execution TEXT NOT NULL,
        PRIMARY KEY (task_id, round)
      );

      CREATE INDEX IF NOT EXISTS idx_task_events_task ON task_events(task_id, seq);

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

      CREATE TABLE IF NOT EXISTS chat_messages (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        session_id TEXT NOT NULL,
        role TEXT NOT NULL,
        content TEXT NOT NULL,
        images TEXT,
        created_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_chat_messages_session ON chat_messages(session_id, id);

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
        expert_id TEXT NOT NULL,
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

      CREATE TABLE IF NOT EXISTS task_followups (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        task_id TEXT NOT NULL,
        prompt TEXT NOT NULL,
        expert_id TEXT,
        attachment_ids TEXT NOT NULL DEFAULT '[]',
        model_choice TEXT,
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

      CREATE TABLE IF NOT EXISTS run_tasks (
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
    // 迁移：机器人级记忆 scope
    const memCols = this.db.prepare("PRAGMA table_info(memories)").all() as { name: string }[];
    if (!memCols.some((c) => c.name === "bot_id")) {
      this.db.exec("ALTER TABLE memories ADD COLUMN bot_id TEXT");
    }
    // 迁移：usage_logs 补充来源列（用量分析按入口拆分；老数据按 trace_id 前缀回填）
    const usageCols = this.db.prepare("PRAGMA table_info(usage_logs)").all() as { name: string }[];
    if (!usageCols.some((c) => c.name === "source")) {
      this.db.exec("ALTER TABLE usage_logs ADD COLUMN source TEXT");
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
    // 迁移：插件启用开关
    const pluginCols = this.db.prepare("PRAGMA table_info(plugins)").all() as { name: string }[];
    if (!pluginCols.some((c) => c.name === "enabled")) {
      this.db.exec("ALTER TABLE plugins ADD COLUMN enabled INTEGER NOT NULL DEFAULT 1");
    }
    // 迁移：多根工作区（附加根 JSON 数组，NULL = 单根）
    if (!taskCols.some((c) => c.name === "extra_roots")) {
      this.db.exec("ALTER TABLE tasks ADD COLUMN extra_roots TEXT");
    }
    // 迁移：任务归属 worker（worker 为一等实体，task 退化为执行记录 / 轮次载体）
    if (!taskCols.some((c) => c.name === "worker_id")) {
      this.db.exec("ALTER TABLE tasks ADD COLUMN worker_id TEXT");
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
    if (runTaskCols.length > 0 && !runTaskCols.some((c) => c.name === "expert_id")) {
      this.db.exec("ALTER TABLE run_tasks ADD COLUMN expert_id TEXT");
    }
    if (runTaskCols.length > 0 && !runTaskCols.some((c) => c.name === "preferred_model_id")) {
      this.db.exec("ALTER TABLE run_tasks ADD COLUMN preferred_model_id TEXT");
    }
    // 迁移：邮箱幂等键从全局 request_id 改为「收件地址 + request_id」（群组地址一次投递多个收件人）
    this.db.exec("DROP INDEX IF EXISTS idx_mailbox_request");
    this.db.exec(
      "CREATE UNIQUE INDEX IF NOT EXISTS idx_mailbox_request ON mailbox_messages(to_addr, request_id) WHERE request_id IS NOT NULL"
    );
  }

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

  public createApproval(record: { id: string; taskId: string; actionType: string; summary: string; payload: unknown }) {
    const stmt = this.db.prepare(`
      INSERT INTO approvals (id, task_id, action_type, summary, payload, status, created_at)
      VALUES (?, ?, ?, ?, ?, 'pending', ?)
    `);
    stmt.run(record.id, record.taskId, record.actionType, record.summary, JSON.stringify(record.payload), Date.now());
  }

  public resolveApproval(id: string, approved: boolean, resolvedBy = "user") {
    const stmt = this.db.prepare(`
      UPDATE approvals SET status = ?, resolved_by = ?, resolved_at = ? WHERE id = ?
    `);
    stmt.run(approved ? "approved" : "rejected", resolvedBy, Date.now(), id);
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
          `INSERT INTO tasks (id, prompt, workspace_path, status, isolation, worktree_path, branch_name, base_ref, worktree_state, priority, claimed_by, parent_task_id, claim_mode, expert_id, attachment_ids, group_id, bot_id, worker_id, extra_roots, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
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

  private saveTaskRound(id: string, round: number, execution: TaskRoundExecution) {
    this.db.prepare("INSERT INTO task_rounds (task_id, round, execution) VALUES (?, ?, ?)")
      .run(id, round, JSON.stringify(execution));
  }

  public getTaskRound(id: string, round: number): TaskRoundExecution | undefined {
    const row = this.db.prepare("SELECT execution FROM task_rounds WHERE task_id = ? AND round = ?")
      .get(id, round) as { execution: string } | undefined;
    return row ? JSON.parse(row.execution) as TaskRoundExecution : undefined;
  }

  public queueTaskFollowUp(id: string, previousRound: number, execution: TaskRoundExecution): number {
    return this.db.transaction(() => {
      const changed = this.db.prepare(
        "UPDATE tasks SET round = round + 1, status = 'queued', claimed_by = NULL, updated_at = ? WHERE id = ? AND round = ? AND status NOT IN ('running', 'queued')"
      ).run(Date.now(), id, previousRound);
      if (!changed.changes) throw new Error("任务状态已变化，请刷新后续跑");
      const round = previousRound + 1;
      this.saveTaskRound(id, round, execution);
      return round;
    })();
  }

  public updateTaskStatus(id: string, status: "queued" | "running" | "completed" | "failed" | "cancelled" | "interrupted") {
    this.db.prepare("UPDATE tasks SET status = ?, updated_at = ? WHERE id = ?").run(status, Date.now(), id);
  }

  // ---------- 执行中追问排队 ----------

  private followUpRow(row: FollowUpRow): QueuedFollowUp {
    return {
      id: row.id,
      taskId: row.task_id,
      prompt: row.prompt,
      expertId: row.expert_id ?? undefined,
      attachmentIds: JSON.parse(row.attachment_ids) as string[],
      modelChoice: row.model_choice ? (JSON.parse(row.model_choice) as TaskModelChoice) : undefined,
      createdAt: row.created_at
    };
  }

  /** 入队一条追问，返回当前排队条数 */
  public enqueueFollowUp(taskId: string, input: { prompt: string; expertId?: string; attachmentIds: string[]; modelChoice?: TaskModelChoice }): number {
    this.db.prepare(
      "INSERT INTO task_followups (task_id, prompt, expert_id, attachment_ids, model_choice, created_at) VALUES (?, ?, ?, ?, ?, ?)"
    ).run(
      taskId,
      input.prompt,
      input.expertId ?? null,
      JSON.stringify(input.attachmentIds ?? []),
      input.modelChoice ? JSON.stringify(input.modelChoice) : null,
      Date.now()
    );
    return this.countQueuedFollowUps(taskId);
  }

  public countQueuedFollowUps(taskId: string): number {
    const row = this.db.prepare("SELECT COUNT(*) AS n FROM task_followups WHERE task_id = ?").get(taskId) as { n: number };
    return row.n;
  }

  /** 取出并删除最早的一条排队追问 */
  public shiftQueuedFollowUp(taskId: string): QueuedFollowUp | undefined {
    const row = this.db.prepare(
      "SELECT id, task_id, prompt, expert_id, attachment_ids, model_choice, created_at FROM task_followups WHERE task_id = ? ORDER BY id LIMIT 1"
    ).get(taskId) as FollowUpRow | undefined;
    if (!row) return undefined;
    this.db.prepare("DELETE FROM task_followups WHERE id = ?").run(row.id);
    return this.followUpRow(row);
  }

  public clearQueuedFollowUps(taskId: string) {
    this.db.prepare("DELETE FROM task_followups WHERE task_id = ?").run(taskId);
  }

  public listTasks(limit = 50) {
    return this.db.prepare(`${TASK_SELECT} WHERE archived_at IS NULL ORDER BY created_at DESC LIMIT ?`).all(limit);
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
   * excludeIds：已在内存调度中的任务（如 task.start 直接排队的），避免重复派发。
   * onlyAuto：派发泵只认领 auto 模式任务；worker 显式认领时不限。
   */
  public claimNextTask(workerId: string, excludeIds: string[], onlyAuto: boolean): TaskRow | undefined {
    const placeholders = excludeIds.map(() => "?").join(",");
    const notIn = excludeIds.length > 0 ? `AND id NOT IN (${placeholders})` : "";
    const modeCond = onlyAuto ? "AND claim_mode = 'auto'" : "";
    const tx = this.db.transaction((): TaskRow | undefined => {
      const next = this.db
        .prepare(
          `SELECT id FROM tasks WHERE status = 'queued' AND claimed_by IS NULL ${modeCond} ${notIn}
           ORDER BY priority DESC, created_at ASC LIMIT 1`
        )
        .get(...excludeIds) as { id: string } | undefined;
      if (!next) return undefined;
      const changed = this.db
        .prepare("UPDATE tasks SET claimed_by = ?, updated_at = ? WHERE id = ? AND status = 'queued' AND claimed_by IS NULL")
        .run(workerId, Date.now(), next.id).changes;
      return changed === 1 ? this.getTask(next.id) : undefined;
    });
    return tx();
  }

  /** 定向认领指定任务（Web 队列卡片点选认领），条件更新保证原子性 */
  public claimTaskById(id: string, workerId: string): boolean {
    return (
      this.db
        .prepare("UPDATE tasks SET claimed_by = ?, updated_at = ? WHERE id = ? AND status = 'queued' AND claimed_by IS NULL")
        .run(workerId, Date.now(), id).changes === 1
    );
  }

  /** 释放认领回队列（仅限尚未开跑的 queued 任务） */
  public releaseClaim(id: string): boolean {
    return this.db.prepare("UPDATE tasks SET claimed_by = NULL, updated_at = ? WHERE id = ? AND status = 'queued'").run(Date.now(), id).changes === 1;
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

  /** 裁剪回放缓冲：只保留最近 maxRows 条，防止长期运行后无限膨胀 */
  public pruneTaskEvents(maxRows: number) {
    this.db
      .prepare("DELETE FROM task_events WHERE seq <= (SELECT MAX(seq) FROM task_events) - ?")
      .run(maxRows);
  }

  /** 当前回放缓冲的最大 seq（远控订阅返回 headSeq 用；空表为 0） */
  public getMaxTaskEventSeq(): number {
    const row = this.db.prepare("SELECT MAX(seq) AS seq FROM task_events").get() as { seq: number | null } | undefined;
    return row?.seq === null || row?.seq === undefined ? 0 : Number(row.seq);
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

  /** 进程重启后，过期上一进程遗留的挂起审批（内存 Promise 已丢失，无法再被唤醒），返回处理条数 */
  public expireStaleApprovals(): number {
    return this.db
      .prepare("UPDATE approvals SET status = 'expired', resolved_by = 'daemon-restart', resolved_at = ? WHERE status = 'pending'")
      .run(Date.now()).changes;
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

  // ---------- 图片附件 ----------

  public createAttachment(row: { id: string; name: string; mimeType: string; size: number; filePath: string }) {
    this.db
      .prepare("INSERT INTO attachments (id, name, mime_type, size, file_path, created_at) VALUES (?, ?, ?, ?, ?, ?)")
      .run(row.id, row.name, row.mimeType, row.size, row.filePath, Date.now());
  }

  public getAttachment(id: string): { id: string; name: string; mimeType: string; size: number; filePath: string; createdAt: number } | undefined {
    return this.db
      .prepare("SELECT id, name, mime_type as mimeType, size, file_path as filePath, created_at as createdAt FROM attachments WHERE id = ?")
      .get(id) as { id: string; name: string; mimeType: string; size: number; filePath: string; createdAt: number } | undefined;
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

  public createChatSession(id: string, title: string) {
    const now = Date.now();
    this.db.prepare("INSERT INTO chat_sessions (id, title, created_at, updated_at) VALUES (?, ?, ?, ?)").run(id, title, now, now);
  }

  public getChatSession(id: string): { id: string; title: string; createdAt: number; updatedAt: number } | undefined {
    return this.db
      .prepare("SELECT id, title, created_at as createdAt, updated_at as updatedAt FROM chat_sessions WHERE id = ?")
      .get(id) as { id: string; title: string; createdAt: number; updatedAt: number } | undefined;
  }

  public touchChatSession(id: string) {
    this.db.prepare("UPDATE chat_sessions SET updated_at = ? WHERE id = ?").run(Date.now(), id);
  }

  public renameChatSession(id: string, title: string): boolean {
    return this.db.prepare("UPDATE chat_sessions SET title = ?, updated_at = ? WHERE id = ?").run(title, Date.now(), id).changes > 0;
  }

  public deleteChatSession(id: string): boolean {
    this.db.prepare("DELETE FROM chat_messages WHERE session_id = ?").run(id);
    return this.db.prepare("DELETE FROM chat_sessions WHERE id = ?").run(id).changes > 0;
  }

  public listChatSessions(limit = 100): { id: string; title: string; createdAt: number; updatedAt: number; messageCount: number }[] {
    return this.db
      .prepare(
        `SELECT s.id, s.title, s.created_at as createdAt, s.updated_at as updatedAt,
                (SELECT COUNT(*) FROM chat_messages m WHERE m.session_id = s.id) as messageCount
         FROM chat_sessions s WHERE s.archived_at IS NULL ORDER BY s.updated_at DESC LIMIT ?`
      )
      .all(limit) as { id: string; title: string; createdAt: number; updatedAt: number; messageCount: number }[];
  }

  /** 已归档会话（设置页「已归档会话」）；按归档时间倒序 */
  public listArchivedChatSessions(limit = 100): { id: string; title: string; createdAt: number; updatedAt: number; messageCount: number }[] {
    return this.db
      .prepare(
        `SELECT s.id, s.title, s.created_at as createdAt, s.updated_at as updatedAt,
                (SELECT COUNT(*) FROM chat_messages m WHERE m.session_id = s.id) as messageCount
         FROM chat_sessions s WHERE s.archived_at IS NOT NULL ORDER BY s.archived_at DESC LIMIT ?`
      )
      .all(limit) as { id: string; title: string; createdAt: number; updatedAt: number; messageCount: number }[];
  }

  public setChatSessionArchived(id: string, archived: boolean): boolean {
    return (
      this.db
        .prepare("UPDATE chat_sessions SET archived_at = ? WHERE id = ?")
        .run(archived ? Date.now() : null, id).changes > 0
    );
  }

  public appendChatMessage(row: { sessionId: string; role: "user" | "assistant"; content: string; images?: string[] }) {
    this.db
      .prepare("INSERT INTO chat_messages (session_id, role, content, images, created_at) VALUES (?, ?, ?, ?, ?)")
      .run(row.sessionId, row.role, row.content, row.images && row.images.length > 0 ? JSON.stringify(row.images) : null, Date.now());
    this.touchChatSession(row.sessionId);
  }

  public getChatMessages(sessionId: string, limit = 200): { id: number; sessionId: string; role: "user" | "assistant"; content: string; images: string[] | null; createdAt: number }[] {
    const rows = this.db
      .prepare("SELECT id, session_id as sessionId, role, content, images, created_at as createdAt FROM chat_messages WHERE session_id = ? ORDER BY id DESC LIMIT ?")
      .all(sessionId, limit) as { id: number; sessionId: string; role: "user" | "assistant"; content: string; images: string | null; createdAt: number }[];
    return rows.reverse().map((r) => ({ ...r, images: r.images ? (JSON.parse(r.images) as string[]) : null }));
  }

  // ---------- 记忆（全局 / 项目级 / 机器人级） ----------

  public addMemory(row: { id: string; scope: "global" | "project" | "bot"; projectPath: string | null; botId?: string | null; content: string }) {
    const now = Date.now();
    this.db
      .prepare("INSERT INTO memories (id, scope, project_path, bot_id, content, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
      .run(row.id, row.scope, row.projectPath, row.botId ?? null, row.content, now, now);
  }

  public updateMemory(id: string, content: string): boolean {
    return this.db.prepare("UPDATE memories SET content = ?, updated_at = ? WHERE id = ?").run(content, Date.now(), id).changes > 0;
  }

  public deleteMemory(id: string): boolean {
    return this.db.prepare("DELETE FROM memories WHERE id = ?").run(id).changes > 0;
  }

  public deleteMemoriesByBot(botId: string): number {
    return this.db.prepare("DELETE FROM memories WHERE scope = 'bot' AND bot_id = ?").run(botId).changes;
  }

  public listMemories(projectPath?: string, botId?: string): MemoryRow[] {
    const rows = this.db.prepare(`${MEMORY_SELECT} ORDER BY created_at ASC`).all() as MemoryRow[];
    if (!projectPath && !botId) return rows;
    return rows.filter(
      (m) =>
        m.scope === "global" ||
        (m.scope === "project" && projectPath && m.projectPath === projectPath) ||
        (m.scope === "bot" && botId && m.botId === botId)
    );
  }

  // ---------- 自定义机器人（持久身份） ----------

  public createBot(row: { id: string; name: string; avatar: string; expertId: string; persona: string; preferredModelId: string | null }) {
    const now = Date.now();
    this.db
      .prepare("INSERT INTO bots (id, name, avatar, expert_id, persona, preferred_model_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
      .run(row.id, row.name, row.avatar, row.expertId, row.persona, row.preferredModelId, now, now);
  }

  public getBot(id: string): BotRow | undefined {
    return this.db.prepare("SELECT * FROM bots WHERE id = ?").get(id) as BotRow | undefined;
  }

  public listBots(): BotRow[] {
    return this.db.prepare("SELECT * FROM bots ORDER BY created_at ASC").all() as BotRow[];
  }

  public updateBot(id: string, patch: { name?: string; avatar?: string; expertId?: string; persona?: string; preferredModelId?: string | null }): boolean {
    const cur = this.getBot(id);
    if (!cur) return false;
    this.db
      .prepare("UPDATE bots SET name = ?, avatar = ?, expert_id = ?, persona = ?, preferred_model_id = ?, updated_at = ? WHERE id = ?")
      .run(
        patch.name ?? cur.name,
        patch.avatar ?? cur.avatar,
        patch.expertId ?? cur.expert_id,
        patch.persona ?? cur.persona,
        patch.preferredModelId === undefined ? cur.preferred_model_id : patch.preferredModelId,
        Date.now(),
        id
      );
    return true;
  }

  public deleteBot(id: string): boolean {
    this.db.prepare("DELETE FROM group_members WHERE bot_id = ?").run(id);
    this.deleteMemoriesByBot(id);
    return this.db.prepare("DELETE FROM bots WHERE id = ?").run(id).changes > 0;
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

  public deleteGroup(id: string): boolean {
    this.db.prepare("DELETE FROM group_messages WHERE group_id = ?").run(id);
    this.db.prepare("DELETE FROM group_members WHERE group_id = ?").run(id);
    return this.db.prepare("DELETE FROM groups WHERE id = ?").run(id).changes > 0;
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
    return (this.db.prepare("SELECT bot_id FROM group_members WHERE group_id = ? ORDER BY added_at ASC").all(groupId) as { bot_id: string }[]).map(
      (r) => r.bot_id
    );
  }

  public appendGroupMessage(row: {
    groupId: string;
    sender: "user" | "bot" | "system";
    botId: string | null;
    kind: "text" | "progress" | "result" | "approval";
    content: string;
    taskId: string | null;
    meta?: Record<string, unknown> | null;
  }): GroupMessageRow {
    const now = Date.now();
    const res = this.db
      .prepare("INSERT INTO group_messages (group_id, sender, bot_id, kind, content, task_id, meta, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
      .run(row.groupId, row.sender, row.botId, row.kind, row.content, row.taskId, row.meta ? JSON.stringify(row.meta) : null, now);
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
      expertId?: string | null;
      attachmentIds?: string[];
      modelChoice?: TaskModelChoice;
    }
  ): { instruction: WorkerInstructionRow; position: number; duplicated: boolean } {
    if (input.requestId) {
      const existing = this.db
        .prepare("SELECT * FROM worker_instructions WHERE worker_id = ? AND request_id = ?")
        .get(workerId, input.requestId) as WorkerInstructionRow | undefined;
      if (existing) {
        return { instruction: this.instructionRow(existing), position: this.countQueuedWorkerInstructions(workerId), duplicated: true };
      }
    }
    this.db
      .prepare(
        `INSERT INTO worker_instructions (worker_id, prompt, source, state, request_id, expert_id, attachment_ids, model_choice, round, created_at)
         VALUES (?, ?, ?, 'queued', ?, ?, ?, ?, NULL, ?)`
      )
      .run(
        workerId,
        input.prompt,
        input.source ?? "user",
        input.requestId ?? null,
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

  public setRunStatus(id: string, status: string) {
    this.db.prepare("UPDATE runs SET status = ?, updated_at = ? WHERE id = ?").run(status, Date.now(), id);
  }

  public createRunTask(row: {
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
        `INSERT INTO run_tasks (id, run_id, spec, deps, status, expert_id, preferred_model_id, worker_id, task_id, retry_of, attempts, note, result, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?, ?, NULL, ?, ?)`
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
        now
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
  "SELECT id, prompt, workspace_path as workspacePath, status, isolation, worktree_path as worktreePath, branch_name as branchName, base_ref as baseRef, worktree_state as worktreeState, round, priority, claimed_by as claimedBy, parent_task_id as parentTaskId, claim_mode as claimMode, expert_id as expertId, attachment_ids as attachmentIdsJson, group_id as groupId, bot_id as botId, worker_id as workerId, extra_roots as extraRootsJson, archived_at as archivedAt, created_at as createdAt, updated_at as updatedAt FROM tasks";

export interface TaskRow {
  id: string;
  prompt: string;
  workspacePath: string;
  status: "queued" | "running" | "completed" | "failed" | "cancelled" | "interrupted";
  isolation: "local" | "worktree";
  worktreePath: string | null;
  branchName: string | null;
  baseRef: string | null;
  worktreeState: "active" | "applied" | "discarded" | null;
  round: number;
  priority: number;
  claimedBy: string | null;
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

const MEMORY_SELECT =
  "SELECT id, scope, project_path as projectPath, bot_id as botId, content, created_at as createdAt, updated_at as updatedAt FROM memories";

export interface MemoryRow {
  id: string;
  scope: "global" | "project" | "bot";
  projectPath: string | null;
  botId: string | null;
  content: string;
  createdAt: number;
  updatedAt: number;
}

export interface BotRow {
  id: string;
  name: string;
  avatar: string;
  expert_id: string;
  persona: string;
  preferred_model_id: string | null;
  created_at: number;
  updated_at: number;
}

export interface GroupRow {
  id: string;
  name: string;
  project_path: string;
  isolation: "local" | "worktree";
  created_at: number;
  updated_at: number;
}

export interface GroupMessageRow {
  id: number;
  groupId: string;
  sender: "user" | "bot" | "system";
  botId: string | null;
  kind: "text" | "progress" | "result" | "approval";
  content: string;
  taskId: string | null;
  meta: Record<string, unknown> | null;
  createdAt: number;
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
