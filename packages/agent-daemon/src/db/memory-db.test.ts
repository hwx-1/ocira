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
let memory: typeof import("../system/memory-context.js");

beforeAll(async () => {
  sqlite = await import("./sqlite.js");
  memory = await import("../system/memory-context.js");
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
  it("backfills only unchanged reviewed evidence and never marks compatible or unrelated claims", async () => {
    const { formatMemorySummaryInsight } = await import("@myagent/protocol-sdk");
    const db = open("reviewed-claim-upgrade.db");
    const initial = { kind: "decision", topic: "消息更新", choice: "WebSocket", rationale: "减少重复请求", confirmed: true } as const;
    const next = { kind: "decision", topic: "消息更新", choice: "轮询", rationale: "与现有配置兼容", confirmed: true } as const;
    const frontend = { kind: "decision", topic: "前端框架", choice: "React", rationale: "复用现有代码", confirmed: true } as const;
    const alternate = { ...frontend, choice: "Vue" };
    db.addProject(projectA, "one");
    db.addProject(projectB, "two");
    for (const [id, insight, projectPath, edited] of [
      ["a", initial, projectA, false], ["b", next, projectA, false], ["edited", initial, projectA, true],
      ["remote", initial, projectB, false], ["react", frontend, projectA, false], ["vue", alternate, projectA, false]
    ] as const) {
      db.addMemory({ id, scope: "project", projectPath, content: formatMemorySummaryInsight(insight) });
      db.attachProjectMemoryProvenance(id, "owner", { edited, sources: [{ kind: "chat", id: "cs_old", completedAt: 1, turn: 1 }] });
    }
    // Simulate the previous release, with only provenances stored.
    db.db.exec("DELETE FROM project_memory_claims; DELETE FROM project_memory_claims_migrations;");
    db.db.close();
    const upgraded = open("reviewed-claim-upgrade.db");
    try {
      expect(upgraded.listMemories().filter(row => row.provenance?.conflict).map(row => row.id).sort()).toEqual(["a", "b"]);
      expect(upgraded.projectMemoryConflicts(projectA, "another-owner", next)).toEqual([]);
      expect(upgraded.projectMemoryHasReviewedClaim(projectA, "owner", next)).toBe(true);
      expect(upgraded.projectMemoryHasReviewedClaim(projectA, "another-owner", next)).toBe(false);
      expect(upgraded.projectMemoryConflicts(projectB, "owner", initial)).toEqual([]);
      expect(upgraded.updateMemory("a", "I have not verified this claim")).toBe(true);
      expect(upgraded.getMemory("b")?.provenance?.conflict).toBeUndefined();
    } finally { upgraded.db.close(); }
  });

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
      expect(migrated.listMemories().map(row => row.id)).toEqual(["legacy"]);
      expect(migrated.memory.count()).toBe(1);
      expect(migrated.db.prepare("SELECT content,quarantined FROM memories WHERE id='bad'").get())
        .toEqual({ content: "legacy bad scope", quarantined: 1 });
      expect(migrated.memoryContextCandidates(projectA, undefined, { query: "cafe\u0301" }).map(row => row.id)).toEqual(["legacy"]);
      expect(migrated.db.prepare("SELECT 1 FROM memory_search_terms WHERE memory_id = 'bad'").get()).toBeUndefined();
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
      expect(again.db.prepare("SELECT COUNT(*) AS count FROM memory_search_rows").get()).toEqual({ count: 2 });
      expect(again.memoryContextCandidates(projectA, undefined, { query: "CAFÉ" }).map(row => row.id)).toEqual(["legacy"]);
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
      // The old token is removed in the same transaction; a second connection
      // sees the updated index, rather than the discarded capture.
      expect(second.memoryContextCandidates(projectA, undefined, { query: "corrected rule" })[0]?.content).toBe("The corrected rule");
      expect(second.addAutomaticMemories({ ...scope, contents: ["café lint"] })).toBe(0);
      expect(second.deleteMemory(captured.id)).toBe(true);
      expect(first.db.prepare("SELECT 1 FROM memory_search_terms WHERE memory_id = ?").get(captured.id)).toBeUndefined();
      expect(first.db.prepare("SELECT 1 FROM memory_search_rows WHERE memory_id = ?").get(captured.id)).toBeUndefined();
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

  it("retrieves old exact and CJK matches before recency caps, without crossing project or Bot boundaries", () => {
    const db = open("lexical.db");
    try {
      addBot(db, "bot-a");
      addBot(db, "bot-b");
      const project = { scope: "project" as const, projectPath: projectA };
      const target = "本项目默认使用 CAFE\u0301 编译器";
      const fillers = Array.from({ length: 40 }, (_, i) => `本项目默认使用通用编译器 ${i}`);
      db.addMemory({ ...project, id: "old-manual", content: target });
      db.addAutomaticMemories({ ...project, contents: ["优化离线绘制流程"] });
      db.db.prepare("UPDATE memories SET updated_at = 1 WHERE project_path = ?").run(projectA);
      for (const [index, content] of fillers.entries()) db.addMemory({ ...project, id: `filler-${index}`, content });
      db.addAutomaticMemories({ ...project, contents: fillers.map(content => `${content} 自动记录`) });
      db.addMemory({ ...project, projectPath: path.join(projectA, "nested"), id: "other-project", content: target, pinned: true });
      db.addMemory({ scope: "global", id: "global", content: target, pinned: true });
      db.addMemory({ scope: "bot", botId: "bot-a", id: "own-bot", content: target });
      db.addMemory({ scope: "bot", botId: "bot-b", id: "other-bot", content: target, pinned: true });
      const withoutQuery = db.memoryContextCandidates(projectA, "bot-a", { projectOnly: true });
      expect(withoutQuery.some(row => row.id === "old-manual" || row.content === "优化离线绘制流程")).toBe(false);
      const query = "本项目默认使用 ＣＡＦÉ 编译器";
      const candidates = db.memoryContextCandidates(projectA, "bot-a", { query });
      expect(candidates.map(row => row.id)).toEqual(expect.arrayContaining(["old-manual", "global", "own-bot"]));
      expect(candidates.some(row => row.id === "other-project" || row.id === "other-bot")).toBe(false);
      const group = db.memoryContextCandidates(projectA, "bot-a", { projectOnly: true, query });
      expect(group.every(row => row.scope === "project" && row.projectPath === projectA)).toBe(true);
      expect(memory.rankMemoryContext(group, { projectPath: projectA, projectOnly: true, query }).project[0].id).toBe("old-manual");
      const cjkQuery = "怎样做离线绘制？";
      const cjk = db.memoryContextCandidates(projectA, "bot-a", { projectOnly: true, query: cjkQuery });
      expect(memory.rankMemoryContext(cjk, { projectPath: projectA, projectOnly: true, query: cjkQuery }).project[0].content)
        .toBe("优化离线绘制流程");
    } finally {
      db.db.close();
    }
  });

  it("recalls an older scoped row by a diagnostic at the end of a long pasted log", () => {
    const db = open("memory-tail.db");
    try {
      const project = { scope: "project" as const, projectPath: projectA };
      const content = "代理连接 ECONNRESET";
      db.addMemory({ ...project, id: "old-reset", content });
      db.db.prepare("UPDATE memories SET updated_at = 1 WHERE id = ?").run("old-reset");
      for (let i = 0; i < 40; i++) db.addMemory({ ...project, id: `other-${i}`, content: `显示主题 ${i}` });
      db.addMemory({ ...project, projectPath: path.join(projectA, "nested"), id: "foreign", content, pinned: true });
      const recall = (query?: string) => db.memoryContextCandidates(projectA, undefined, { projectOnly: true, query });
      expect(recall().map(row => row.id)).not.toContain("old-reset");
      const query = Array.from({ length: 900 }, (_, i) => `mod${i}.ts`).join(" ") + " ECONNRESET";
      const hits = recall(query);
      expect(hits.map(row => row.id)).not.toContain("foreign");
      expect(memory.rankMemoryContext(hits, { projectPath: projectA, projectOnly: true, query }).project[0]?.id).toBe("old-reset");
    } finally {
      db.db.close();
    }
  });

  it("upgrades older diagnostic postings, narrows by project before ranking, and invalidates edits", () => {
    const name = "memory-diagnostic.db";
    const old = open(name);
    const query = "那个 8K 一开聊就报错";
    const project = { scope: "project" as const, projectPath: projectA };
    const content = "ContextBudgetError：工具定义过大";
    try {
      old.addMemory({ ...project, id: "early", content });
      old.db.prepare("UPDATE memories SET updated_at=1 WHERE id='early'").run();
      // A pre-alias row: no posting for the new query, but marked indexed.
      old.db.prepare("DELETE FROM memory_search_terms WHERE memory_id='early'").run();
      old.db.prepare("UPDATE memory_search_rows SET version=1 WHERE memory_id='early'").run();
      for (let i = 0; i < 40; i++) {
        old.addMemory({ ...project, id: "media-" + i, content: "8K 视频导出报错 " + i });
        old.addMemory({ ...project, projectPath: projectB, id: "foreign-" + i, content: query + i });
      }
      old.addMemory({ id: "private", scope: "global", content: query });
      expect(old.memoryContextCandidates(projectA, undefined, { projectOnly: true, query })
        .some(row => row.id === "early")).toBe(false);
    } finally { old.db.close(); }
    const db = open(name);
    try {
      const candidates = () => db.memoryContextCandidates(projectA, undefined, { projectOnly: true, query });
      const hits = candidates();
      expect(hits.every(row => row.projectPath === projectA)).toBe(true);
      const selected = memory.rankMemoryContext(hits, { projectPath: projectA, projectOnly: true, query }).project;
      expect(selected[0]).toMatchObject({ id: "early", content, updatedAt: 1 });
      expect(selected.length).toBeLessThanOrEqual(8);
      expect(JSON.stringify(selected.map(row => row.content)).length).toBeLessThanOrEqual(860);
      db.updateMemory("early", "This record was corrected");
      db.db.prepare("UPDATE memories SET updated_at=1 WHERE id='early'").run();
      expect(candidates().some(row => row.id === "early")).toBe(false);
    } finally { db.db.close(); }
  });

  it("finds a durable response preference from an earlier chat after a restart and preserves policy isolation", () => {
    const { daemonDb: db } = sqlite;
    const project = { scope: "project" as const, projectPath: projectA };
    try {
      db.addAutomaticMemories({ scope: "global", contents: ["回复默认用中文。"], sourceSessionId: "initial-conversation" });
      db.db.exec("UPDATE memories SET updated_at = 1 WHERE scope = 'global'");
      db.addAutomaticMemories({ scope: "global", contents: Array.from({ length: 40 }, (_, i) => `以后默认采用这个内容编号 ${i}`) });
      expect(db.memoryContextCandidates().slice(0, 1).map(({ sourceSessionId }) => sourceSessionId)).toEqual(["initial-conversation"]);
      const query = "Explain closures";
      expect(JSON.parse(memory.buildMemoryContext(undefined, undefined, query)
        .match(/<ocira-memory-data>(.+)<\/ocira-memory-data>/u)![1])).toEqual({ global: ["回复默认用中文。"] });
      const reopened = open("daemon.db");
      try {
        const candidates = reopened.memoryContextCandidates(undefined, undefined, { query });
        expect(memory.rankMemoryContext(candidates, { query }).global.map(row => row.content)).toEqual(["回复默认用中文。"]);
      } finally { reopened.db.close(); }
      db.addMemory({ id: "normal-pin", ...project, content: "初期使用 pnpm", pinned: true });
      db.addMemory({ id: "unconfirmed", ...project, content: "项目规则：暂不冷启动" });
      db.addAutomaticMemories({ ...project, contents: ["项目规则：不能提升自动来源"] });
      const automatic = db.listMemories(projectA).find(row => row.source === "automatic" && row.scope === "project")!;
      db.updateMemory(automatic.id, { pinned: true });
      db.addMemory({ id: "rule", ...project, content: "项目规则：测试必须跑离线模拟数据", pinned: true });
      db.addMemory({ id: "unscoped-rule", scope: "global", content: "项目规则：全局记忆不算", pinned: true });
      db.db.prepare("UPDATE memories SET updated_at = 1 WHERE id = ?").run("rule");
      for (let i = 0; i < 33; i++) db.addMemory({ id: `pin-${i}`, ...project, content: `历史留档状态 ${i}`, pinned: true });
      const sources = memory.buildScopedMemorySources(projectA, undefined, query, { projectOnly: true });
      expect(sources.filter(item => item.kind === "project-policy")).toEqual([
        expect.objectContaining({ text: expect.stringMatching(/<ocira-project-policy-data>\["项目规则：测试必须跑离线模拟数据"\]/u) })
      ]);
      expect(sources.map(item => item.text).join("")).not.toMatch(/全局记忆不算|回复默认用中文/u);
      db.updateMemory("rule", { pinned: false });
      expect(memory.buildScopedMemorySources(projectA, undefined, query).some(item => item.kind === "project-policy")).toBe(false);
      db.updateMemory("rule", { pinned: true });
      db.deleteMemory("rule");
      expect(memory.buildScopedMemorySources(projectA, undefined, query).some(item => item.kind === "project-policy")).toBe(false);
      expect(db.addAutomaticMemories({ ...project, contents: ["项目规则：测试必须跑离线模拟数据"] })).toBe(0);
      for (let i = 0; i <= 16; i++) db.addMemory({
        id: `rule-limit-${i}`, ...project, pinned: true, content: `项目规则：完整规则 ${i}`
      });
      expect(() => memory.buildScopedMemorySources(projectA, undefined, query)).toThrow(/显式置顶规则超过 16 条/u);
      expect(() => memory.buildScopedMemorySources(projectB, undefined, query)).not.toThrow();
    } finally {
      for (const row of db.listMemories()) db.deleteMemory(row.id);
    }
  });
});
