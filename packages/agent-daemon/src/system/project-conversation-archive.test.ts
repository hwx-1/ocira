import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const home = fs.mkdtempSync(path.join(os.tmpdir(), "ocira-project-conversations-"));
process.env.MYAGENT_HOME = home;
process.env.DAEMON_DB_PATH = path.join(home, "daemon.db");

let api: typeof import("./project-conversation-archive.js");
let DaemonDatabase: typeof import("../db/sqlite.js").DaemonDatabase;
let singleton: InstanceType<typeof DaemonDatabase>;
beforeAll(async () => {
  ({ DaemonDatabase, daemonDb: singleton } = await import("../db/sqlite.js"));
  api = await import("./project-conversation-archive.js");
});
afterAll(() => {
  singleton?.db.close();
  fs.rmSync(home, { recursive: true, force: true });
});

const projectA = path.join(home, "A");
const projectB = path.join(home, "B");
const full = {
  format: "ocira-project-conversations", version: 1, projectName: "Portable", exportedAt: 42,
  conversations: [{
    kind: "group", title: "Read-only transcript", createdAt: 1, updatedAt: 2, archived: true,
    messages: [
      { role: "user", createdAt: 1, text: "原始问题" },
      { role: "assistant", author: "Original Bot", createdAt: 2, text: "历史答复" }
    ]
  }]
};

function open(file: string) {
  const db = new DaemonDatabase(path.join(home, file));
  db.addProject(projectA, "Project A");
  db.addProject(projectB, "Project B");
  return db;
}

function addChat(db: InstanceType<typeof DaemonDatabase>, sessionId: string, title: string, projectPath?: string, botId?: string) {
  db.appendChatTurn({ sessionId, newTitle: title, projectPath, botId, messages: [{ role: "user", content: "普通对话" }] });
}

describe("project conversation archive", () => {
  it("exports only owned live task/chat/group text, omits runtime metadata and private group-member chats", () => {
    const db = open("scope.db");
    try {
      db.createTask({ id: "task123", workspacePath: projectA, prompt: "MUST_NOT_EXPORT_RAW" });
      db.appendTaskTranscript({ taskId: "task123", round: 1, role: "user", content: "已确认的任务文本", toolSummary: "MUST_NOT_EXPORT_TOOL" });
      db.appendTaskTranscript({ taskId: "task123", round: 1, role: "assistant", content: "任务答复" });
      db.createTask({ id: "taskB", workspacePath: projectB, prompt: "private" });
      db.appendTaskTranscript({ taskId: "taskB", round: 1, role: "user", content: "MUST_NOT_EXPORT_OTHER_PROJECT" });
      db.createTask({ id: "webhook", workspacePath: projectA, untrustedEvent: true, prompt: "raw webhook" });
      db.appendTaskTranscript({ taskId: "webhook", round: 1, role: "user", content: "MUST_NOT_EXPORT_WEBHOOK" });
      addChat(db, "owned", "Owned chat", projectA);
      addChat(db, "legacy", "MUST_NOT_EXPORT_LEGACY");
      addChat(db, "unstored", "MUST_NOT_EXPORT_UNKNOWN", path.join(home, "unknown"));
      addChat(db, "other-chat", "MUST_NOT_EXPORT_OTHER_CHAT", projectB);
      db.createBot({ id: "botA", name: "Framework Bot", avatar: "", persona: "", preferredModelId: null, directory: home });
      db.createBot({ id: "botC", name: "Verification Bot", avatar: "", persona: "", preferredModelId: null, directory: home });
      addChat(db, "agent-owned", "Owned Bot", projectA, "botA");
      addChat(db, "legacy-bot", "MUST_NOT_EXPORT_LEGACY_BOT", undefined, "botA");
      db.appendChatTurn({ sessionId: "legacy", projectPath: projectA, messages: [{ role: "user", content: "MUST_NOT_EXPORT_LEGACY_CONTINUATION" }] });
      expect(db.getChatSession("legacy")?.projectPath).toBeNull();
      expect(db.getChatSession("owned")?.projectPath).toBe(projectA);
      expect(db.listChatSessions().find(({ id }) => id === "owned")?.projectPath).toBe(projectA);
      db.appendChatMessage({ sessionId: "owned", role: "assistant", content: "可导出的答复", createdAt: 1712000000000,
        images: ["MUST_NOT_EXPORT_IMAGE"], attachmentIds: ["MUST_NOT_EXPORT_ATTACHMENT"], artifactIds: ["MUST_NOT_EXPORT_ARTIFACT"] });
      db.setChatSessionArchived("owned", true);
      db.createGroup({ id: "groupA", name: "Owned group", projectPath: projectA, isolation: "worktree" });
      db.createGroup({ id: "groupB", name: "MUST_NOT_EXPORT_OTHER_GROUP", projectPath: projectB, isolation: "local" });
      db.appendGroupMessage({ groupId: "groupA", sender: "user", kind: "text", content: "群里的问题", botId: null, taskId: null, meta: null });
      db.appendGroupMessage({ groupId: "groupA", sender: "bot", kind: "text", content: "群里的答复", botId: "botA", taskId: null, meta: { token: "MUST_NOT_EXPORT_META" } });
      db.appendGroupMessage({ groupId: "groupA", sender: "bot", kind: "text", content: "第二个 Bot 的答复", botId: "botC", taskId: null, meta: null });
      db.appendGroupMessage({ groupId: "groupA", sender: "system", kind: "progress", content: "MUST_NOT_EXPORT_PROGRESS", botId: null, taskId: null, meta: null });
      const dm = db.getOrCreateGroupBotChat("groupA", "botA", "MUST_NOT_EXPORT_GROUP_DM", "dm");
      db.appendChatMessage({ sessionId: dm, role: "user", content: "MUST_NOT_EXPORT_DM_BODY" });
      const archive = api.exportProjectConversations(projectA, db);
      expect(archive.conversations.map(({ kind, title }) => [kind, title])).toEqual(expect.arrayContaining([
        ["task", "任务对话"], ["chat", "Owned chat"], ["chat", "Owned Bot"], ["group", "Owned group"]
      ]));
      expect(archive.conversations).toHaveLength(4);
      const saved = archive.conversations.find(({ title }) => title === "Owned chat");
      expect(saved?.archived).toBe(true);
      expect(saved?.messages[1]).toEqual({ role: "assistant", text: "可导出的答复", createdAt: 1712000000000 });
      const group = archive.conversations.find(({ kind }) => kind === "group");
      expect(group?.messages.map(({ role, author }) => [role, author])).toEqual([
        ["user", undefined], ["assistant", "Framework Bot"], ["assistant", "Verification Bot"]
      ]);
      const plaintext = JSON.stringify(archive);
      expect(plaintext).not.toContain("MUST_NOT_EXPORT_");
      expect(plaintext).not.toContain(projectA);
      expect(plaintext).not.toContain("task123");
      expect(plaintext).not.toContain("botA");
      expect(plaintext).not.toContain("botC");
    } finally {
      db.db.close();
    }
  });

  it("validates without mutation and transactionally imports identical snapshots only once per destination", () => {
    const name = "portable.db";
    const one = open(name);
    const two = open(name);
    let id = "";
    try {
      const duplicate = { ...full, conversations: [...full.conversations, ...full.conversations] };
      expect(api.inspectProjectConversations(projectA, JSON.stringify(duplicate), one)).toEqual({ added: 1, skipped: 1 });
      expect(api.listImportedProjectConversations(projectA, undefined, undefined, one)).toEqual([]);
      expect(api.importProjectConversations(projectA, duplicate, one)).toEqual({ added: 1, skipped: 1 });
      expect(api.importProjectConversations(projectA, { ...full, projectName: "Renamed", exportedAt: 100 }, two)).toEqual({ added: 0, skipped: 1 });
      expect(api.importProjectConversations(projectB, full, two)).toEqual({ added: 1, skipped: 0 });
      const summary = api.listImportedProjectConversations(projectA, 1, undefined, two)[0];
      id = summary.id;
      expect(summary).toMatchObject({ title: "Read-only transcript", messageCount: 2, archived: true });
      expect(summary).not.toHaveProperty("messages");
      expect(api.listImportedProjectConversations(projectA, 1, summary.cursor, two)).toEqual([]);
      expect(api.readImportedProjectConversation(projectA, id, two)?.messages).toEqual(full.conversations[0].messages);
      expect(api.readImportedProjectConversation(projectB, id, two)).toBeUndefined();
      expect(api.deleteImportedProjectConversation(projectB, id, two)).toBe(false);
      expect(api.exportProjectConversations(projectA, two).conversations).toEqual(full.conversations);
      for (const name of ["tasks", "chat_sessions", "groups", "memories", "chat_messages", "jobs"]) {
        expect(one.db.prepare(`SELECT count(*) AS n FROM ${name}`).get()).toEqual({ n: 0 });
      }
    } finally { one.db.close(); two.db.close(); }
    const reopened = open(name);
    try {
      expect(api.readImportedProjectConversation(projectA, id, reopened)?.title).toBe("Read-only transcript");
      expect(api.inspectProjectConversations(projectA, full, reopened)).toEqual({ added: 0, skipped: 1 });
      expect(api.deleteImportedProjectConversation(projectA, id, reopened)).toBe(true);
      expect(api.listImportedProjectConversations(projectA, undefined, undefined, reopened)).toEqual([]);
    } finally { reopened.db.close(); }
  });

  it("rejects unsupported, malformed and oversized archives before creating rows", () => {
    const db = open("invalid.db");
    try {
      const bad = { ...full, conversations: [...full.conversations, { ...full.conversations[0], workspacePath: "/untrusted/secret" }] };
      expect(() => api.importProjectConversations(projectA, bad, db)).toThrow(/档案/);
      expect(() => api.importProjectConversations(projectA, { ...full, version: 99 }, db)).toThrow(/档案/);
      expect(() => api.importProjectConversations("/unregistered", full, db)).toThrow(/登记/);
      expect(() => api.parseProjectConversationArchive("{")).toThrow(/JSON/);
      expect(() => api.parseProjectConversationArchive(" ".repeat(4 * 1024 * 1024 + 1))).toThrow(/上限/);
      expect(() => api.parseProjectConversationArchive({ ...full, conversations: Array.from({ length: 501 }, () => full.conversations[0]) })).toThrow(/上限/);
      expect(() => api.parseProjectConversationArchive({ ...full, conversations: [{
        ...full.conversations[0], messages: [{ role: "user", text: "中".repeat(100_000), createdAt: 1 }]
      }] })).toThrow(/上限/);
      expect(api.listImportedProjectConversations(projectA, undefined, undefined, db)).toEqual([]);
      addChat(db, "big", "Big", projectA);
      db.appendChatMessage({ sessionId: "big", role: "assistant", content: "太".repeat(100_000) });
      expect(() => api.exportProjectConversations(projectA, db)).toThrow(/大小限制/);
    } finally { db.db.close(); }
  });
});
