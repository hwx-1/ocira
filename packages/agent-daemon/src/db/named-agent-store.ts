import { randomUUID } from "node:crypto";
import type { NamedAgentRun } from "@myagent/protocol-sdk";
import type Database from "better-sqlite3";
import type { createChatsRepository } from "./chat/sessions.js";
import type { createMessagesRepository } from "./chat/messages.js";

type AgentStorage = { db: Database.Database }
  & Pick<ReturnType<typeof createChatsRepository>, "createChatSession">
  & Pick<ReturnType<typeof createMessagesRepository>, "appendChatMessage">;

type Stored = { owner: string; payload: string };
type NewRun = Omit<NamedAgentRun, "id" | "createdAt" | "updatedAt" | "status" | "messageId" | "userMessageId">;
export type AgentChange = Pick<NamedAgentRun, "status" | "result" | "error" | "actualModelId">;

function message(run: Pick<NamedAgentRun, "botName" | "status" | "error" | "result">): string {
  const labels = { queued: "排队中", running: "正在处理", cancelled: "已取消",
    failed: "执行失败", completed: "已完成", interrupted: "运行中断" };
  return `【智能体：${run.botName}】\n${run.result ?? run.error ?? labels[run.status]}`;
}

/** The chat pair and its immutable attribution live and die together. No credentials or persona in payload. */
export class NamedAgentStore {
  constructor(private readonly db: AgentStorage) {}

  public find(owner: string, sessionId: string, id: string): NamedAgentRun {
    const row = this.db.db.prepare("SELECT payload FROM named_agent_runs WHERE owner = ? AND session_id = ? AND id = ?")
      .get(owner, sessionId, id) as Stored | undefined;
    if (!row) throw new Error("此会话中没有该智能体任务");
    return JSON.parse(row.payload);
  }

  public byRequest(owner: string, requestId: string): NamedAgentRun | undefined {
    const row = this.db.db.prepare("SELECT payload FROM named_agent_runs WHERE owner = ? AND request_id = ?")
      .get(owner, requestId) as Stored | undefined;
    return row && JSON.parse(row.payload);
  }

  public hasOtherOwner(sessionId: string, owner?: string): boolean {
    return !!this.db.db.prepare("SELECT 1 FROM named_agent_runs WHERE session_id = ? AND owner IS NOT ? LIMIT 1")
      .get(sessionId, owner ?? null);
  }

  public owns(sessionId: string, owner: string): boolean {
    return !!this.db.db.prepare("SELECT 1 FROM named_agent_runs WHERE session_id = ? AND owner = ? LIMIT 1")
      .get(sessionId, owner);
  }

  public list(owner: string, sessionId: string): NamedAgentRun[] {
    const rows = this.db.db.prepare(`SELECT payload FROM named_agent_runs WHERE session_id = ? AND owner = ?
      ORDER BY message_id DESC LIMIT 100`).all(sessionId, owner) as Stored[];
    return rows.map((r) => JSON.parse(r.payload));
  }

  public create(owner: string, input: NewRun, newSession: boolean): NamedAgentRun {
    return this.db.db.transaction(() => {
      const now = Date.now();
      const { sessionId } = input;
      // The title is visible to the ordinary history sync; don't derive it from private input.
      if (newSession) {
        const label = new Date(now).toLocaleString("zh-CN", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit", second: "2-digit" });
        this.db.createChatSession(sessionId, `智能体任务 · ${label}`, null, input.projectPath ?? undefined);
      }
      const userMessageId = this.db.appendChatMessage({ sessionId, role: "user", content: input.prompt, createdAt: now });
      const messageId = this.db.appendChatMessage({
        sessionId, role: "assistant", content: message({ ...input, status: "queued" }), createdAt: now
      });
      const run: NamedAgentRun = {
        ...input, id: `agent_${randomUUID()}`, userMessageId, messageId, status: "queued", createdAt: now, updatedAt: now
      };
      this.db.db.prepare("UPDATE chat_messages SET named_agent_owner = ? WHERE session_id = ? AND id IN (?, ?)")
        .run(owner, sessionId, userMessageId, messageId);
      this.db.db.prepare(`INSERT INTO named_agent_runs
        (id, owner, session_id, request_id, user_message_id, message_id, status, payload) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(run.id, owner, sessionId, run.requestId, userMessageId, messageId, run.status, JSON.stringify(run));
      return run;
    }).immediate();
  }

  public change(owner: string, prev: NamedAgentRun, change: AgentChange): NamedAgentRun {
    return this.db.db.transaction(() => {
      const run = { ...prev, ...change, updatedAt: Math.max(Date.now(), prev.updatedAt + 1) };
      // A late transport response must not resurrect a stopped run.
      const applied = this.db.db.prepare(`UPDATE named_agent_runs SET status = ?, payload = ?
        WHERE id = ? AND owner = ? AND session_id = ? AND status = ? AND status IN ('queued','running')`)
        .run(run.status, JSON.stringify(run), run.id, owner, run.sessionId, prev.status);
      if (!applied.changes) return this.find(owner, prev.sessionId, prev.id);
      const updated = this.db.db.prepare(`UPDATE chat_messages SET content = ? WHERE session_id = ?
        AND id = ? AND named_agent_owner = ?`).run(message(run), run.sessionId, run.messageId, owner);
      if (updated.changes !== 1) throw new Error("智能体消息不存在");
      this.db.db.prepare("UPDATE chat_sessions SET updated_at = MAX(updated_at, ?) WHERE id = ?")
        .run(run.updatedAt, run.sessionId);
      return run;
    }).immediate();
  }

  /** Called once under the engine process lock. Never resume model requests implicitly. */
  public interruptOrphans(): void {
    const rows = this.db.db.prepare("SELECT owner, payload FROM named_agent_runs WHERE status IN ('queued','running')").all() as Stored[];
    for (const { owner, payload } of rows) {
      this.change(owner, JSON.parse(payload), { status: "interrupted", error: "引擎已重启，请手动重试" });
    }
  }
}
