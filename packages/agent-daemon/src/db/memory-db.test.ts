import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const home = fs.mkdtempSync(path.join(os.tmpdir(), "ocira-memory-db-"));
process.env.MYAGENT_HOME = home;
process.env.DAEMON_DB_PATH = path.join(home, "daemon.db");
const projectA = path.join(home, "proj-a");
const projectB = path.join(home, "proj-b");
let sqlite: typeof import("./sqlite.js");

beforeAll(async () => {
  sqlite = await import("./sqlite.js");
});
afterAll(() => {
  sqlite?.daemonDb.db.close();
  fs.rmSync(home, { recursive: true, force: true });
});

function open(name: string) {
  return new sqlite.DaemonDatabase(path.join(home, name));
}

function addBot(db: InstanceType<typeof sqlite.DaemonDatabase>, id: string) {
  db.createBot({ id, name: id, avatar: "", persona: "", preferredModelId: null, directory: home });
}

describe("durable scoped memory", () => {
  it("migrates old records without rewriting their content or timestamps, including pre-Bot schemas", async () => {
    // Construct a genuine legacy file, not a mock or an already-migrated table with missing values.
    const name = "old.db";
    const file = path.join(home, name);
    const driver = process.versions.bun
      ? (await import(/* @vite-ignore */ ("bun:sqlite" as string))).Database
      : (await import("better-sqlite3")).default;
    const old = new driver(file);
    old.exec(`
      CREATE TABLE memories (id TEXT PRIMARY KEY, scope TEXT NOT NULL, project_path TEXT, content TEXT NOT NULL,
        created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
      INSERT INTO memories VALUES ('legacy', 'project', '${projectA.replaceAll("'", "''")}', ' Café ', 1, 2);
      INSERT INTO memories VALUES ('bad', 'global', '${projectB.replaceAll("'", "''")}', 'legacy bad scope', 3, 4);
    `);
    old.close();
    const migrated = open(name);
    try {
      expect(migrated.listMemories()).toHaveLength(2);
      expect(migrated.memoryContextCandidates(projectA)).toEqual([
        {
          id: "legacy", scope: "project", projectPath: projectA, botId: null, content: " Café ",
          createdAt: 1, updatedAt: 2, source: "manual", pinned: false, sourceTaskId: null, sourceSessionId: null
        }
      ]);
      expect(migrated.addAutomaticMemories({ scope: "project", projectPath: projectA, contents: ["Cafe\u0301"] })).toBe(0);
      expect(migrated.updateMemory("legacy", { pinned: true })).toBe(true);
      expect(migrated.getMemory("legacy")?.content).toBe(" Café ");
    } finally {
      migrated.db.close();
    }
    const again = open(name);
    try {
      expect(again.getMemory("legacy")).toMatchObject({ pinned: true, source: "manual", createdAt: 1, content: " Café " });
      expect(again.deleteMemory("bad")).toBe(true);
    } finally {
      again.db.close();
    }
  });

  it("keeps legacy mutable calls valid and prevents scope identity mismatches", () => {
    const db = open("scope.db");
    try {
      addBot(db, "bot-a");
      addBot(db, "bot-b");
      for (const scope of [
        { scope: "project" as const },
        { scope: "project" as const, projectPath: "." },
        { scope: "global" as const, botId: "bot-a" },
        { scope: "bot" as const, projectPath: projectA, botId: "bot-a" },
        { scope: "bot" as const, botId: "gone" }
      ]) expect(() => db.addMemory({ ...scope, id: "invalid", content: "not saved" })).toThrow();
      expect(() => db.addAutomaticMemories({ scope: "bot", botId: "gone", contents: ["unsafe"] })).toThrow(/botId/);
      db.addMemory({ id: "g", scope: "global", content: "visible global" });
      db.addMemory({ id: "p", scope: "project", projectPath: projectA, content: "visible project" });
      db.addMemory({ id: "b", scope: "bot", botId: "bot-a", content: "visible bot" });
      db.addMemory({ id: "other-p", scope: "project", projectPath: projectB, content: "other project" });
      db.addMemory({ id: "other-b", scope: "bot", botId: "bot-b", content: "other bot" });
      expect(db.updateMemory("g", "edited with old string API")).toBe(true);
      expect(db.updateMemory("g", { pinned: true })).toBe(true);
      expect(db.getMemory("g")).toMatchObject({ source: "manual", pinned: true, content: "edited with old string API" });
      expect(db.memoryContextCandidates(path.join(projectA, "x", ".."), "bot-a").map((r) => r.id)).toEqual(["g", "p", "b"]);
      expect(db.memoryContextCandidates(path.join(projectA, "x", ".."), "bot-a", { projectOnly: true }).map((r) => r.id)).toEqual(["p"]);
      expect(db.memoryContextCandidates(undefined, "bot-a", { projectOnly: true })).toEqual([]);
      expect(db.memoryContextCandidates().map((r) => r.id)).toEqual(["g"]);
      expect(db.listMemories()).toHaveLength(5);
      expect(db.deleteMemory("unknown")).toBe(false);
    } finally {
      db.db.close();
    }
  });

  it("deduplicates capture atomically and durably across independently opened connections, edits and deletes", () => {
    const first = open("capture.db");
    const second = open("capture.db");
    const scope = { scope: "project" as const, projectPath: projectA };
    try {
      expect(first.addAutomaticMemories({
        ...scope, contents: ["  Café   lint", "Cafe\u0301 lint"],
        sourceTaskId: "task_A", sourceSessionId: "chat_B", operationId: "task_A:2"
      })).toBe(1);
      expect(second.addAutomaticMemories({ ...scope, contents: ["café lint"], operationId: "other" })).toBe(0);
      expect(second.addAutomaticMemories({ ...scope, contents: ["different replay"], operationId: "other" })).toBe(0);
      expect(second.addAutomaticMemories({ ...scope, contents: ["new attempt"], operationId: "task_A:2" })).toBe(0);
      const captured = second.memoryContextCandidates(projectA)[0];
      expect(captured).toMatchObject({
        source: "automatic", pinned: false, content: "Café   lint", sourceTaskId: "task_A", sourceSessionId: "chat_B"
      });
      expect(first.updateMemory(captured.id, { content: "The corrected rule", pinned: true })).toBe(true);
      expect(second.addAutomaticMemories({ ...scope, contents: ["café lint"] })).toBe(0);
      expect(second.deleteMemory(captured.id)).toBe(true);
    } finally {
      second.db.close();
      first.db.close();
    }
    const reopened = open("capture.db");
    try {
      expect(reopened.addAutomaticMemories({ ...scope, contents: ["The corrected rule"] })).toBe(0);
      expect(reopened.addAutomaticMemories({ ...scope, contents: ["different replay"], operationId: "other" })).toBe(0);
      expect(reopened.addAutomaticMemories({ ...scope, projectPath: projectB, contents: ["The corrected rule"], operationId: "other" })).toBe(1);
      const manuallyRestored = reopened.addMemory({ ...scope, id: "restore", content: "The corrected rule", pinned: true });
      expect(manuallyRestored.source).toBe("manual");
      expect(reopened.addAutomaticMemories({ ...scope, contents: ["The corrected rule"] })).toBe(0);
      reopened.deleteMemory("restore");
      expect(reopened.addAutomaticMemories({ ...scope, contents: ["The corrected rule"] })).toBe(0);
    } finally {
      reopened.db.close();
    }
  });

  it("uses bounded independent candidate buckets and never hides manual or pinned rows behind automatic capture", () => {
    const db = open("bounded.db");
    try {
      db.addMemory({ id: "manual", scope: "project", projectPath: projectA, content: "preserved manual" });
      db.addMemory({ id: "pinned", scope: "project", projectPath: projectA, content: "preserved pinned", pinned: true });
      const facts = Array.from({ length: 120 }, (_, idx) => `stable automatic fact ${idx}`);
      expect(db.addAutomaticMemories({ scope: "project", projectPath: projectA, contents: facts })).toBe(120);
      expect(db.addAutomaticMemories({ scope: "project", projectPath: projectB, contents: facts })).toBe(120);
      const candidates = db.memoryContextCandidates(projectA);
      expect(candidates).toHaveLength(34);
      expect(candidates.filter((r) => r.source === "automatic")).toHaveLength(32);
      expect(candidates.slice(0, 2).map((r) => r.id)).toEqual(["pinned", "manual"]);
      expect(candidates.every((r) => r.projectPath === projectA)).toBe(true);
    } finally {
      db.db.close();
    }
  });
});
