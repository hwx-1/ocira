import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import Database from "better-sqlite3";

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "myagent-bots-db-"));
const dbPath = path.join(tempRoot, "bots.db");
process.env.MYAGENT_HOME = tempRoot;
process.env.DAEMON_DB_PATH = dbPath;

// 先构造旧版 bots 表，验证 DaemonDatabase 初始化时的 ALTER 与目录回填。
const legacy = new Database(dbPath);
legacy.exec(`CREATE TABLE bots (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  avatar TEXT NOT NULL DEFAULT '🤖',
  expert_id TEXT NOT NULL,
  persona TEXT NOT NULL DEFAULT '',
  preferred_model_id TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
)`);
legacy.prepare("INSERT INTO bots (id, name, expert_id, persona, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)")
  .run("bot_legacy", "Legacy", "fullstack-coder", "keep me", 1, 1);
legacy.exec(`CREATE TABLE chat_sessions (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE chat_messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id TEXT NOT NULL,
  role TEXT NOT NULL,
  content TEXT NOT NULL,
  images TEXT,
  created_at INTEGER NOT NULL
);
INSERT INTO chat_sessions VALUES ('cs_legacy', '旧对话', 1, 1);
INSERT INTO chat_messages (session_id, role, content, created_at) VALUES ('cs_legacy', 'user', '保留旧历史', 1);`);
legacy.exec(`CREATE TABLE bot_webhook_deliveries (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  automation_id TEXT NOT NULL,
  delivery_id TEXT NOT NULL,
  run_id TEXT,
  status TEXT NOT NULL,
  received_at INTEGER NOT NULL,
  UNIQUE(automation_id, delivery_id)
)`);
legacy.close();

let db: typeof import("./sqlite.js").daemonDb;

beforeAll(async () => {
  ({ daemonDb: db } = await import("./sqlite.js"));
});

afterAll(() => {
  db.db.close();
  fs.rmSync(tempRoot, { recursive: true, force: true });
});

describe("Bot 数据库迁移与运行幂等", () => {
  it("保留普通对话并隔离 Bot 会话，包括删除和归档", () => {
    db.createBot({
      id: "bot_chat", name: "Chat", avatar: "🤖", expertId: "fullstack-coder", persona: "",
      preferredModelId: null, directory: path.join(tempRoot, "bots", "bot_chat")
    });
    db.appendChatTurn({
      sessionId: "cs_bot", botId: "bot_chat", newTitle: "Bot 对话",
      messages: [{ role: "user", content: "开始执行" }, { role: "assistant", content: "", taskId: "task_chat" }]
    });
    expect(db.listChatSessions().map((session) => session.id)).toEqual(["cs_legacy"]);
    expect(db.getChatMessages("cs_legacy")[0]).toMatchObject({ content: "保留旧历史", taskId: null });
    expect(db.listChatSessions(100, "bot_chat")[0]).toMatchObject({ id: "cs_bot", messageCount: 2 });
    expect(db.getChatMessages("cs_bot")[1].taskId).toBe("task_chat");
    db.setChatSessionArchived("cs_bot", true);
    expect(db.listChatSessions(100, "bot_chat")).toEqual([]);
    expect(db.listArchivedChatSessions()[0]).toMatchObject({ id: "cs_bot", botId: "bot_chat" });
    db.deleteBot("bot_chat");
    expect(db.getChatSession("cs_bot")).toBeUndefined();
    expect(db.getChatMessages("cs_bot")).toEqual([]);
    expect(db.getChatMessages("cs_legacy")).toHaveLength(1);
  });

  it("persists one local private chat per group and Bot, without listing it in ordinary chats", () => {
    for (const id of ["team_A", "team_B"]) db.createGroup({ id, name: id, projectPath: tempRoot, isolation: "worktree" });
    const first = db.getOrCreateGroupBotChat("team_A", "bot_legacy", "单聊", "private_A");
    expect(db.getOrCreateGroupBotChat("team_A", "bot_legacy", "不同标题", "discarded_id")).toBe(first);
    const second = db.getOrCreateGroupBotChat("team_B", "bot_legacy", "单聊", "private_B");
    expect(second).not.toBe(first);
    db.appendChatMessage({ sessionId: first, role: "user", content: "群内单聊独立保存" });
    expect(db.listChatSessions(100, "bot_legacy")).toEqual([]);
    db.deleteGroup("team_A");
    expect(db.getChatSession(first)).toBeUndefined();
    expect(db.getChatMessages(first)).toEqual([]);
    expect(db.getChatSession(second)?.groupId).toBe("team_B");
  });

  it("回填旧 Bot 档案且保留 persona", () => {
    const bot = db.getBot("bot_legacy");
    expect(bot?.persona).toBe("keep me");
    expect(bot?.directory).toContain(path.join(tempRoot, "bots"));
    expect(bot?.enabled).toBe(1);
    expect(bot?.approval_mode).toBe("manual");
  });

  it("迁移默认档位、保留同型号偏好并在切换型号时重置", () => {
    expect(db.getBot("bot_legacy")?.reasoning_effort).toBe("default");
    db.createBot({ id: "bot_effort", name: "Effort", avatar: "bot", persona: "",
      preferredModelId: "custom", reasoningEffort: "high", directory: path.join(tempRoot, "bots", "bot_effort") });
    expect(db.getBot("bot_effort")?.reasoning_effort).toBe("high");
    db.updateBot("bot_effort", { name: "New", preferredModelId: "custom" });
    expect(db.getBot("bot_effort")?.reasoning_effort).toBe("high");
    db.updateBot("bot_effort", { reasoningEffort: "low" });
    expect(db.listBots().find((b) => b.id === "bot_effort")?.reasoning_effort).toBe("low");
    db.updateBot("bot_effort", { preferredModelId: "another" });
    expect(db.getBot("bot_effort")?.reasoning_effort).toBe("default");
    db.deleteBot("bot_effort");
  });

  it("重复执行迁移不报错", async () => {
    // 构造函数中的迁移已完整跑过；再次执行同一组 PRAGMA/ALTER 条件应全部跳过。
    const cols = db.db.prepare("PRAGMA table_info(bots)").all() as { name: string }[];
    for (const name of ["directory", "project_path", "enabled", "approval_mode", "created_by"]) {
      expect(cols.some((c) => c.name === name)).toBe(true);
    }
    const deliveryCols = db.db.prepare("PRAGMA table_info(bot_webhook_deliveries)").all() as { name: string }[];
    expect(deliveryCols.some((c) => c.name === "request_hash")).toBe(true);
    expect(() => db.db.exec("CREATE TABLE IF NOT EXISTS bot_runs (id TEXT PRIMARY KEY)")).not.toThrow();
  });

  it("任务持久化不可信事件标记且不改变标题", () => {
    db.createTask({
      id: "task_untrusted", prompt: "original prompt", workspacePath: tempRoot,
      title: null, requirePlanApproval: true, untrustedEvent: true,
      execution: { prompt: "event", attachmentIds: [] }
    });
    const task = db.getTask("task_untrusted");
    expect(task?.untrustedEvent).toBe(1);
    expect(task?.title).toBeNull();
    expect(task?.prompt).toBe("original prompt");
    expect(task?.requirePlanApproval).toBe(1);
  });

  it("重启中断 Bot 运行时同时中断 queued 关联任务并清除认领", () => {
    const auto = db.createBotAutomation({
      id: "auto_orphan", botId: "bot_legacy", name: "Orphan", prompt: "queued", enabled: true,
      triggerType: "manual", projectPath: tempRoot, isolation: "worktree", schedule: null,
      timezone: "UTC", nextRunAt: null, webhookToken: null, webhookSigningKey: null,
      webhookFilter: {}, requireSignature: true
    });
    db.createTask({ id: "task_queued_orphan", prompt: "queued", workspacePath: tempRoot, status: "queued", claimedBy: "auto" });
    const created = db.createBotRun({ id: "run_orphan", automationId: auto.id, botId: "bot_legacy", triggerType: "manual", projectPath: tempRoot, prompt: "queued" });
    db.updateBotRun(created.run.id, { taskId: "task_queued_orphan" });
    db.interruptOrphanedBotRuns();
    expect(db.getTask("task_queued_orphan")?.status).toBe("interrupted");
    expect(db.getTask("task_queued_orphan")?.claimedBy).toBeNull();
    expect(db.getBotRun("run_orphan")?.status).toBe("interrupted");

    db.createTask({
      id: "task_child_orphan", prompt: "child queued", workspacePath: tempRoot, status: "queued",
      parentTaskId: "task_queued_orphan", botId: "bot_legacy", claimedBy: "auto"
    });
    db.interruptOrphanedBotRuns();
    expect(db.getTask("task_child_orphan")?.status).toBe("interrupted");
    expect(db.getTask("task_child_orphan")?.claimedBy).toBeNull();
  });

  it("调度键与投递键均只能创建一个运行，终态不可回退", () => {
    const automation = db.createBotAutomation({
      id: "auto_test",
      botId: "bot_legacy",
      name: "Test",
      prompt: "do work",
      enabled: true,
      triggerType: "schedule",
      projectPath: tempRoot,
      isolation: "worktree",
      schedule: "0 9 * * *",
      timezone: "Asia/Shanghai",
      nextRunAt: Date.now(),
      webhookToken: null,
      webhookSigningKey: null,
      webhookFilter: {},
      requireSignature: true
    });
    const base = { automationId: automation.id, botId: "bot_legacy", triggerType: "schedule" as const, projectPath: tempRoot, prompt: "do work" };
    const first = db.createBotRun({ ...base, id: "run_1", scheduledKey: "2026-12-11T01:00" });
    const duplicate = db.createBotRun({ ...base, id: "run_2", scheduledKey: "2026-12-11T01:00" });
    expect(first.duplicated).toBe(false);
    expect(duplicate.duplicated).toBe(true);
    expect(duplicate.run.id).toBe("run_1");

    db.updateBotRun("run_1", { status: "running", taskId: "task_1" });
    db.updateBotRun("run_1", { status: "completed", result: "done" });
    const late = db.updateBotRun("run_1", { status: "failed", error: "late" });
    expect(late).toBe(false);
    expect(db.getBotRun("run_1")?.status).toBe("completed");
    expect(db.getBotRun("run_1")?.result).toBe("done");

    const webhook = db.createBotAutomation({
      id: "auto_hook",
      botId: "bot_legacy",
      name: "Hook",
      prompt: "handle event",
      enabled: true,
      triggerType: "webhook",
      projectPath: tempRoot,
      isolation: "worktree",
      schedule: null,
      timezone: "Asia/Shanghai",
      nextRunAt: null,
      webhookToken: "token_test",
      webhookSigningKey: "secret_test",
      webhookFilter: {},
      requireSignature: true
    });
    const hookBase = { ...base, automationId: webhook.id, triggerType: "webhook" as const };
    const a = db.createBotRun({ ...hookBase, id: "run_h1", deliveryId: "delivery-1" });
    const b = db.createBotRun({ ...hookBase, id: "run_h2", deliveryId: "delivery-1" });
    expect(a.duplicated).toBe(false);
    expect(b.duplicated).toBe(true);
    expect(b.run.id).toBe("run_h1");
  });
});
