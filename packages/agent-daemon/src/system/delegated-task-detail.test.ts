import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { DelegatedTaskReadParamsSchema } from "@myagent/protocol-sdk";
import { readDelegatedTask } from "./delegated-task-detail.js";
import { EphemeralAgentSwarm } from "../orchestrator/ephemeral-swarm.js";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "ocira-delegation-inspect-"));
const sqlite = path.join(root, "local.db");
let DB: typeof import("../db/sqlite.js").DaemonDatabase;
let db: typeof import("../db/sqlite.js").daemonDb;
beforeAll(async () => {
  vi.stubEnv("MYAGENT_HOME", root);
  vi.stubEnv("DAEMON_DB_PATH", sqlite);
  ({ daemonDb: db, DaemonDatabase: DB } = await import("../db/sqlite.js"));
});
afterAll(() => { db?.db.close(); vi.unstubAllEnvs(); fs.rmSync(root, { recursive: true, force: true }); });

function parent(id: string) {
  db.createTask({ id, prompt: "private user prompt", workspacePath: root, status: "running" });
  return () => db.getTask(id)!;
}

function insert(db: InstanceType<typeof DB>, task: string, board: string, kind: string, event: Record<string, unknown> = {}) {
  return db.appendTaskEvent(task, { type: "ephemeral." + kind, taskId: task, boardTaskId: board, ...event });
}

it("pages real per-child lifecycle in sequence and still finds the terminal state on an older page after reopening SQLite", async () => {
  const task = parent("parent-own");
  const foreign = parent("parent-other");
  const attemptId = "attempt-own";
  db.db.prepare(`INSERT INTO task_attempts (id,task_id,round,status,updated_at) VALUES (?, ?, 1, 'running', ?)`)
    .run(attemptId, task().id, Date.now());
  let resolve!: () => void;
  const blocked = new Promise<void>(r => { resolve = r; });
  const swarm = new EphemeralAgentSwarm({
    taskId: task().id, broadcast: event => { db.appendTaskEvent(task().id, { ...event, attemptId, round: 1 }); },
    resolveScopedTools: () => ({}),
    runSubagent: async ({ agent, boardTask }) => {
      await blocked;
      swarm.reportProgress({ boardTaskId: boardTask.id, agentId: agent.id, phase: "核验", summary: "确认测试结果" });
      return { output: "回归通过", deliverable: "回归通过" };
    }
  });
  const worker = swarm.createAgent({ parentAgentId: "lead", parentDepth: 0, name: "验证者", systemPrompt: "private system prompt" });
  const board = swarm.publishTask({ publisherAgentId: "lead", title: "测试", instruction: "private instruction", assigneeAgentId: worker.id });
  const input = { taskId: task().id, boardTaskId: board.id };
  await Promise.resolve();
  const running = readDelegatedTask(db, task(), input);
  expect(running).toMatchObject({ attemptId, round: 1, status: "running", title: "测试", agentName: "验证者", historyIncomplete: false });
  expect(running?.events.map(e => e.kind)).toEqual(["published", "claimed", "started"]);
  insert(db, foreign().id, board.id, "progress", { summary: "wrong parent" });
  insert(db, task().id, "other-board", "progress", { summary: "wrong child" });
  db.appendTaskEvent(task().id, { type: "plugin.tool", boardTaskId: board.id, result: "private raw tool" });
  resolve();
  await swarm.waitTasks({ publisherAgentId: "lead" });
  swarm.destroyAll("done");
  await swarm.drain();
  const reopened = new DB(sqlite);
  try {
    const first = readDelegatedTask(reopened, task(), { ...input, limit: 2 });
    expect(first?.status).toBe("completed");
    expect(first?.events.map(e => e.kind)).toEqual(["progress", "finished"]);
    expect(first?.events[1].text).toBe("回归通过");
    expect(first?.nextBeforeSeq).toBe(first?.events[0].seq);
    const previous = readDelegatedTask(reopened, task(), { ...input, limit: 3, beforeSeq: first?.nextBeforeSeq! });
    expect(previous?.status).toBe("completed");
    expect(previous?.events.map(e => e.kind)).toEqual(["published", "claimed", "started"]);
    expect(previous?.nextBeforeSeq).toBeNull();
    expect(JSON.stringify([first, previous])).not.toMatch(/wrong |private /);
    expect(readDelegatedTask(reopened, foreign(), input)).toBeNull();
    expect(readDelegatedTask(reopened, task(), { ...input, boardTaskId: "missing" })).toBeNull();
  } finally { reopened.db.close(); }
});

it("preserves exact interrupted attempt rather than claiming a newer live attempt or a fabricated result", () => {
  const task = parent("recovery");
  const old = { round: 1, attemptId: "old-attempt" };
  db.db.prepare(`INSERT INTO task_attempts (id,task_id,round,status,updated_at) VALUES (?, ?, ?, 'interrupted', ?)`)
    .run(old.attemptId, task().id, old.round, Date.now());
  db.db.prepare(`INSERT INTO task_attempts (id,task_id,round,status,updated_at) VALUES (?, ?, 2, 'running', ?)`)
    .run("new-attempt", task().id, Date.now());
  insert(db, task().id, "old-child", "task_published", { title: "旧任务", ...old });
  insert(db, task().id, "old-child", "task_started", old);
  insert(db, task().id, "legacy-child", "task_started");
  expect(readDelegatedTask(db, { ...task(), round: 2 }, { taskId: task().id, boardTaskId: "old-child" }))
    .toMatchObject({ ...old, status: "interrupted" });
  expect(readDelegatedTask(db, task(), { taskId: task().id, boardTaskId: "legacy-child" }))
    .toMatchObject({ round: null, attemptId: null, status: "unknown", historyIncomplete: true });
});

it("flags pruned history and only returns bounded public activity fields, not opaque failure or tool output", () => {
  const task = parent("failure");
  const id = "failed-child";
  insert(db, task().id, id, "task_published", { title: "old title" });
  insert(db, task().id, id, "progress", { summary: "a\u202e\x1b" + "b".repeat(700), percent: 900 });
  insert(db, task().id, id, "task_finished", { status: "failed", error: "private credential", outputSummary: "not a public failure reason" });
  db.pruneTaskEvents(2);
  const result = readDelegatedTask(db, task(), { taskId: task().id, boardTaskId: id });
  expect(result).toMatchObject({ title: null, historyIncomplete: true, status: "failed" });
  expect(result?.events).toHaveLength(2);
  expect(result?.events[0].percent).toBeUndefined();
  expect(result?.events[0].text).toBe("a" + "b".repeat(599));
  expect(result?.events[1].text).toBeUndefined();
  for (const invalid of [{ limit: 51 }, { limit: 0 }, { beforeSeq: -1 }, { beforeSeq: 1.5 }, { unknown: true }]) {
    expect(DelegatedTaskReadParamsSchema.safeParse({ taskId: task().id, boardTaskId: id, ...invalid }).success).toBe(false);
  }
});

it("indexes a retained history safely even if an old row has malformed JSON", () => {
  const file = path.join(root, "migration.db");
  const old = new DB(file);
  old.db.exec("DROP INDEX idx_task_events_delegation");
  old.db.prepare("INSERT INTO task_events(task_id,event_json,created_at) VALUES (?, ?, ?)").run("legacy", "{bad", Date.now());
  const reopened = (() => { old.db.close(); return new DB(file); })();
  try {
    const task = { id: "legacy", status: "completed" as const, round: 1 };
    insert(reopened, task.id, "safe", "task_finished", { status: "completed", outputSummary: "历史结果" });
    expect(readDelegatedTask(reopened, task, { taskId: task.id, boardTaskId: "safe" }))
      .toMatchObject({ status: "completed", historyIncomplete: true });
  } finally { reopened.db.close(); }
});
