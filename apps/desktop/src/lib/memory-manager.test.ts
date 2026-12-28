import { memorySources, projectEvidence } from "./memory-evidence";
import { describe, expect, it } from "vitest";
import { activeConflict, filterMemories, memoryOwner, memorySource, replacementOptions, type ManagedMemory } from "./memory-manager";

const base: ManagedMemory = { id: "g", scope: "global", content: "中文回复", botId: null, projectPath: null, createdAt: 1, updatedAt: 1 };
const records: ManagedMemory[] = [
  base,
  { ...base, id: "p", scope: "project", projectPath: "/work/alpha", content: "项目使用 ＰＮＰＭ", updatedAt: 3, source: "automatic", sourceTaskId: "task_y", pinned: false },
  { ...base, id: "b", scope: "bot", botId: "b1", content: "每次补充测试", updatedAt: 2, source: "manual", pinned: true }
];
const owners = { projects: new Map([["/work/alpha", "Alpha 项目"]]), bots: new Map([["b1", "前端 Bot"]]) };

describe("desktop memory filters", () => {
  it("combines scope, provenance, Unicode normalized terms and owner/source identity", () => {
    expect(filterMemories(records, { query: "alpha pnpm TASK_Y", scope: "project", source: "automatic", pinned: false }, owners).map(m => m.id)).toEqual(["p"]);
    expect(filterMemories(records, { query: "前端", scope: "bot", source: "automatic", pinned: false }, owners)).toEqual([]);
    expect(filterMemories(records, { query: "", scope: "all", source: "unknown", pinned: false }, owners)).toEqual([base]);
    expect(memorySource(base)).toBe("unknown");
  });
  it("ranks pinned rows first without changing original read order", () => {
    expect(filterMemories(records, { query: "", scope: "all", source: "all", pinned: false }, owners).map(m => m.id)).toEqual(["b", "p", "g"]);
    expect(filterMemories(records, { query: "", scope: "all", source: "all", pinned: true }, owners).map(m => m.id)).toEqual(["b"]);
    expect(records.map(m => m.id)).toEqual(["g", "p", "b"]);
  });
  it("identifies removed project/Bot owners rather than representing them as global", () => {
    expect(memoryOwner(records[1], {})).toBe("alpha");
    expect(memoryOwner({ ...records[1], projectPath: "C:\\dev\\other" }, {})).toBe("other");
    expect(memoryOwner(records[2], {})).toBe("b1");
    expect(memoryOwner(base, owners)).toBe("");
  });
});

describe("project history and replacement", () => {
  const project = { ...records[1], id: "mem_current", updatedAt: 9 };
  const retired = { ...project, id: "mem_old", updatedAt: 10, provenance: { supersededAt: 10, supersededBy: "mem_current" } };
  it("allows only live, known-unpinned memories in the exact same project", () => {
    expect(replacementOptions([project, retired, ...records.filter(row => row.scope !== "project"),
      { ...project, projectPath: "/work/alpha-2" }, { ...project, pinned: undefined }, { ...project, pinned: true },
      { ...project, botId: "b1" }, { ...project, updatedAt: 0 }], "/work/alpha")).toEqual([project]);
  });
  it("never exposes stale or pinned matches, but keeps unrelated replacement options available", () => {
    const target = { id: project.id, updatedAt: project.updatedAt };
    const unrelated = { ...project, id: "mem_unrelated" };
    const options = (row: ManagedMemory) => replacementOptions([row, unrelated], "/work/alpha", [target]);
    expect(options(project)).toEqual([project, unrelated]);
    for (const changed of [{ updatedAt: 10 }, { projectPath: "/work/beta" }, { pinned: undefined }, { pinned: true },
      { botId: "private" }, { provenance: { supersededAt: 5 } }]) {
      expect(options({ ...project, ...changed })).toEqual([unrelated]);
    }
  });
  it("accepts only known active project topics, including reports, and drops untrusted fields", () => {
    const conflict = { state: "unresolved" as const, topic: "对话上下文" };
    const row = { ...project, pinned: true, provenance: { conflict: { ...conflict, private: "not for display" } } };
    expect(activeConflict(row)).toEqual(conflict);
    for (const topic of ["单元测试", "主数据库", "运行时", "格式化", "依赖管理"]) {
      expect(projectEvidence({ conflict: { ...conflict, topic }, edited: true })?.conflict?.topic).toBe(topic);
    }
    expect(projectEvidence({ conflict: { ...conflict, topic: "架构方案" } })?.conflict?.topic).toEqual("架构方案");
    for (const outside of [{ ...row, botId: "b1" }, { ...row, projectPath: null }, { ...row, scope: "global" as const }]) {
      expect(activeConflict(outside)).toBeUndefined();
    }
    for (const provenance of [{ conflict, edited: true }, { conflict, supersededAt: 42 },
      { conflict: { ...conflict, topic: "__proto__" } }, { conflict: { ...conflict, topic: "private" } }]) {
      expect(projectEvidence(provenance)?.conflict).toBeUndefined();
    }
  });
  it("keeps superseded rows accessible after active rows, with search by source id or revision", () => {
    const source = { kind: "task" as const, id: "task_history", turn: 1, completedAt: 1000, verifiedRevision: "a".repeat(40) };
    const saved = { ...project, provenance: { sources: [source], historicalCheck: "pnpm test" } };
    const search = (query: string) => filterMemories([retired, saved], { query, scope: "all", source: "all", pinned: false }, owners);
    expect(search("")).toEqual([saved, retired]);
    expect(search("task_history aaaaaaaa test")).toEqual([saved]);
    expect(search("mem_current")).toEqual([saved, retired]);
    expect(search("no_match")).toEqual([]);
  });
});

describe("safe proof references", () => {
  const task = { kind: "task" as const, id: "task_a", turn: 2, completedAt: 600 };
  it("drops unrecognized metadata and invalid or non-task revision claims", () => {
    const revision = "e".repeat(40);
    expect(memorySources([{ ...task, verifiedRevision: revision, freeText: "secret" }])).toEqual([{ ...task, verifiedRevision: revision }]);
    const chat = { ...task, kind: "chat", id: "cs_id" };
    expect(memorySources([{ ...task, verifiedRevision: "not-a-revision" }, { ...chat, verifiedRevision: revision }])).toEqual([task, chat]);
    expect(memorySources([{ ...task, id: "<private>" }])).toEqual([]);
    expect(memorySources([task, task])).toEqual([]);
    expect(memorySources(Array.from({ length: 5 }, (_, i) => ({ ...task, id: "task_" + i })))).toEqual([]);
  });
});
