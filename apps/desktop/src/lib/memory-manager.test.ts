import { describe, expect, it } from "vitest";
import { filterMemories, memoryOwner, memorySource, type ManagedMemory } from "./memory-manager";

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
