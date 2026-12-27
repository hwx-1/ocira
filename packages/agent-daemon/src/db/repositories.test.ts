import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import type { DaemonDatabase } from "./sqlite.js";

const home = fs.mkdtempSync(path.join(os.tmpdir(), "ocira-repositories-"));
let sqlite: typeof import("./sqlite.js");
let db: DaemonDatabase;

beforeAll(async () => {
  vi.stubEnv("MYAGENT_HOME", home);
  vi.stubEnv("DAEMON_DB_PATH", path.join(home, "daemon.db"));
  sqlite = await import("./sqlite.js");
  db = sqlite.daemonDb;
});

afterAll(() => {
  db?.close();
  vi.unstubAllEnvs();
  fs.rmSync(home, { recursive: true, force: true });
});

it("keeps named and legacy operations on the owning connection", () => {
  const second = new sqlite.DaemonDatabase(path.join(home, "second.db"));
  try {
    const { addProject } = db.repositories.projects;
    addProject(home, "first");
    second.addProject(home, "second");
    expect(db.getProject(home)?.name).toBe("first");
    expect(second.repositories.projects.getProject(home)?.name).toBe("second");
    expect(Object.keys(db)).not.toContain("addProject");
    expect(db.repositories.memory).toBe(db.memory);
    expect(db.db.pragma("integrity_check")).toEqual([{ integrity_check: "ok" }]);
  } finally {
    second.close();
  }
});

it("rolls back a multi-repository transaction including nested writes", () => {
  const project = path.join(home, "cancelled");
  expect(() => db.transaction(() => {
    db.addProject(project, "cancelled");
    db.repositories.chats.appendChatTurn({
      projectPath: project, sessionId: "cancelled", newTitle: "temporary",
      messages: [{ role: "user", content: "test" }]
    });
    db.repositories.memory.addMemory({ scope: "project", projectPath: project, id: "cancelled", content: "Use pnpm" });
    expect(db.getChatSession("cancelled")?.projectPath).toBe(project);
    throw new Error("do not commit");
  })).toThrow("do not commit");
  expect(db.repositories.projects.getProject(project)).toBeUndefined();
  expect(db.getChatSession("cancelled")).toBeUndefined();
  expect(db.getChatMessages("cancelled")).toEqual([]);
  expect(db.getMemory("cancelled")).toBeUndefined();
});

it("does not commit a transaction that returns a promise", () => {
  const project = path.join(home, "async");
  expect(() => db.transaction(() => {
    db.addProject(project, "async");
    return Promise.resolve();
  })).toThrow("synchronous");
  expect(db.getProject(project)).toBeUndefined();
});

it("restores the original task, group submission and transcript if the replacement event fails", () => {
  const { board, groups, tasks, taskEdits, transcript, rounds } = db.repositories;
  const execution = { prompt: "first", attachmentIds: [] };
  groups.createGroup({ id: "g", name: "Group", projectPath: home, isolation: "local" });
  tasks.createTask({ id: "t", prompt: execution.prompt, workspacePath: home, botId: "b", groupId: "g", execution });
  board.createGroupBoardTask({ id: "item", groupId: "g", title: "check", instruction: "check" });
  expect(board.claimGroupBoardTask("item", "g", "b", "t")).toBe(true);
  expect(board.submitGroupBoardOutput("item", "t", "draft")?.status).toBe("submitted");
  transcript.appendTaskTranscript({ taskId: "t", round: 1, role: "user", content: "first" });
  db.appendTaskEvent("t", { type: "task.started" });
  tasks.updateTaskStatus("t", "completed");

  const revisions = () => db.db.prepare("SELECT seq FROM history_changes WHERE local_id='t'").all();
  // A live group task is immutable. Retain the historical board reference in
  // the standalone fixture below so the original rollback check still covers it.
  expect(() => taskEdits.editTaskTurn("t", 1, 0, { prompt: "new", attachmentIds: [] })).toThrow(/协作任务/);
  expect(revisions()).toHaveLength(0);
  db.db.prepare("UPDATE tasks SET group_id=NULL, bot_id=NULL WHERE id='t'").run();
  db.db.exec("CREATE TEMP TRIGGER reject_event BEFORE INSERT ON task_events BEGIN SELECT RAISE(ABORT, 'event rejected'); END");
  try {
    expect(() => taskEdits.editTaskTurn("t", 1, 0, { prompt: "new", attachmentIds: [] })).toThrow("event rejected");
  } finally {
    db.db.exec("DROP TRIGGER reject_event");
  }
  expect(revisions()).toHaveLength(0);
  expect(tasks.getTask("t")).toMatchObject({ prompt: "first", status: "completed" });
  expect(rounds.getTaskRound("t", 1)).toEqual(execution);
  expect(board.getGroupBoardTask("item")).toMatchObject({ output: "draft", status: "submitted" });
  expect(transcript.listTaskTranscript("t").map(row => row.content)).toEqual(["first"]);
  expect(db.lastInputEvent("t")?.type).toBe("task.started");

  db.editTaskTurn("t", 1, 0, { prompt: "new", attachmentIds: [] });
  expect(revisions()).toHaveLength(1);
  expect(tasks.getTask("t")?.prompt).toBe("new");
  expect(board.getGroupBoardTask("item")).toMatchObject({ output: null, status: "claimed" });
  expect(db.lastInputEvent("t")?.type).toBe("task.turn_edited");
});

it("rolls back Bot memory cleanup when the final profile delete fails", () => {
  const { bots, memory } = db.repositories;
  bots.createBot({ id: "owner", name: "Owner", avatar: "", persona: "", preferredModelId: null, directory: home });
  memory.addMemory({ scope: "bot", botId: "owner", id: "pref", content: "Use headings" });
  db.db.exec("CREATE TEMP TRIGGER reject_bot BEFORE DELETE ON bots BEGIN SELECT RAISE(ABORT, 'delete rejected'); END");
  try {
    expect(() => db.deleteBot("owner")).toThrow("delete rejected");
  } finally {
    db.db.exec("DROP TRIGGER reject_bot");
  }
  expect(db.getBot("owner")).toBeDefined();
  expect(db.getMemory("pref")?.content).toBe("Use headings");
  expect(bots.deleteBot("owner")).toBe(true);
  expect(memory.getMemory("pref")).toBeUndefined();
});
