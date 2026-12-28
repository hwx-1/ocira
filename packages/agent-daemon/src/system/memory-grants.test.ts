import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { MemoryPolicyStore } from "../memory/storage/policy.js";

const home = mkdtempSync(path.join(os.tmpdir(), "ocira-memory-snapshot-"));
process.env.MYAGENT_HOME = home;
process.env.DAEMON_DB_PATH = path.join(home, "test.db");
const task = { kind: "task", id: "ancestor" } as const;
const chat = { kind: "chat", id: "conversation" } as const;
let db: typeof import("../db/sqlite.js").daemonDb;
let settings: typeof import("./settings.js").engineSettings;
let policy: typeof import("./thread-memory.js");
beforeAll(async () => {
  ({ daemonDb: db } = await import("../db/sqlite.js"));
  ({ engineSettings: settings } = await import("./settings.js"));
  policy = await import("./thread-memory.js");
  settings.bindMemoryPolicy(new MemoryPolicyStore(db.db));
  settings.update({ personalization: { memoryEnabled: true, memoryAutoGenerate: true } });
  db.createTask({ id: task.id, workspacePath: home, prompt: "root", status: "queued", isolation: "local" });
  db.createTask({ id: "child", workspacePath: home, prompt: "child", status: "queued", isolation: "local", parentTaskId: task.id });
  db.appendChatTurn({ sessionId: chat.id, newTitle: "chat", messages: [] });
  policy.updateThreadMemoryPolicy({ ...task, contribute: true });
});
afterAll(() => {
  vi.restoreAllMocks();
  db?.db.close();
  rmSync(home, { recursive: true, force: true });
});

it("compares parent and chat read versions independently even if both ended up enabled", () => {
  const child = policy.captureTaskRead("child");
  const originalChat = policy.captureChatRead(chat.id, () => "desktop");
  const contribution = policy.captureContribution(task);
  expect([child(), originalChat(), contribution()]).toEqual([true, true, true]);
  policy.updateThreadMemoryPolicy({ ...task, read: false });
  policy.updateThreadMemoryPolicy({ ...task, read: true });
  expect([child(), originalChat(), contribution()]).toEqual([false, true, true]);
  const next = policy.captureTaskRead("child");
  policy.updateThreadMemoryPolicy({ ...chat, read: false });
  policy.updateThreadMemoryPolicy({ ...chat, read: true });
  expect([originalChat(), next(), contribution()]).toEqual([false, true, true]);
  expect(policy.captureChatRead(chat.id, () => undefined)()).toBe(false);
});

it("only invalidates the corresponding contributions after off/on or deleting an unrelated record", () => {
  const ordinary = policy.captureContribution(task);
  const explicit = policy.captureContribution(chat, true);
  const child = policy.captureTaskRead("child");
  const row = db.addMemory({ id: "independent", scope: "project", projectPath: home, content: "single" });
  db.deleteMemory(row.id);
  expect([ordinary(), explicit(), child()]).toEqual([true, true, true]);
  const toggle = (name: string) => {
    for (const value of [false, true]) settings.update({ personalization: { [name]: value } });
  };
  toggle("memoryAutoGenerate");
  expect([ordinary(), explicit(), child()]).toEqual([true, false, true]);
  const renewed = policy.captureContribution(chat, true);
  toggle("memoryEnabled");
  expect([ordinary(), renewed(), child()]).toEqual([false, false, false]);
  expect([policy.captureContribution(task)(), policy.captureContribution(chat, true)(), policy.captureTaskRead("child")()])
    .toEqual([true, true, true]);
});

it("does not carry a turn across a session replacement or an inaccessible parent", async () => {
  const { cloudSession } = await import("./cloud-session.js");
  const { historySync } = await import("./history-sync.js");
  const read = policy.captureTaskRead("child");
  const save = policy.captureContribution(task);
  const explicit = policy.captureContribution(chat, true);
  const before = cloudSession.status();
  const mock = vi.spyOn(cloudSession, "status").mockReturnValue({ ...before, sessionId: "another-session" });
  expect([read(), save(), explicit()]).toEqual([false, false, false]);
  mock.mockRestore();
  expect([read(), save(), explicit()]).toEqual([false, false, false]);
  const parent = policy.captureTaskRead("child");
  const denied = vi.spyOn(historySync, "canUseTask").mockImplementation(id => id !== task.id);
  expect(parent()).toBe(false);
  denied.mockRestore();
});

it("blocks cross-project children and invalidates reads and contributions after project rebinding", () => {
  const other = path.join(home, "other");
  db.addProject(home, "root");
  db.addProject(other, "other");
  db.createTask({ id: "unrelated-child", workspacePath: other, prompt: "child", status: "queued",
    isolation: "local", parentTaskId: task.id });
  expect(policy.captureTaskRead("unrelated-child")()).toBe(false);
  const read = policy.captureTaskRead("child");
  const save = policy.captureContribution(task);
  expect([read(), save()]).toEqual([true, true]);
  db.removeProject(home);
  db.addProject(home, "rebound");
  db.db.prepare("UPDATE projects SET created_at=created_at+1 WHERE path=?").run(home);
  expect([read(), save()]).toEqual([false, false]);
  expect(policy.captureTaskRead("child")()).toBe(true);
});
