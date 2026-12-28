import { randomUUID } from "node:crypto";
import path from "node:path";
import { onTestFinished, expect, it } from "vitest";
import { MemoryPageSchema, type MemoryList, type MemorySearch } from "@myagent/protocol-sdk";
import { memoryPage } from "../memory/storage/browse.js";
import { MemoryStore } from "../memory/storage/store.js";
import { DaemonDatabase } from "./sqlite.js";
import { localModel } from "../rag/model.js";

// Search includes project paths. Keep the fixture independent of checkout
// names such as /private/tmp, which would match the other account's text.
const projectPath = path.join(path.parse(process.cwd()).root, "page-test");
const sessionId = randomUUID();
function fixture() {
  const database = new DaemonDatabase(":memory:");
  onTestFinished(() => database.close());
  const a = "a".repeat(64), b = "b".repeat(64);
  const db = database.db;
  const memory = new MemoryStore(db, localModel, () => a);
  const other = new MemoryStore(db, localModel, () => b);
  const list = (opts: Partial<MemoryList> | Partial<MemorySearch>, id = a) =>
    MemoryPageSchema.parse(memoryPage(db, id, { sessionId, ...opts }, row => row));
  return { memory, other, db, list, b };
}

it("seeks across pin groups, tied timestamps and archived rows without leaking an account or skipped bodies", () => {
  const { memory, other, db, list, b } = fixture();
  other.addMemory({ scope: "global", content: "Private text only for B", id: "hidden", pinned: true });
  for (let i = 0; i < 93; ++i) {
    memory.addMemory({ scope: "project", projectPath, id: "item-" + i, pinned: i % 5 === 0, content: "条目 " + i });
  }
  db.prepare("UPDATE memories SET updated_at=?").run(1000);
  db.exec("INSERT INTO project_memory_provenance(memory_id,evidence,superseded_at) VALUES ('item-0','{}',1001)");
  const first = list({ limit: 13 });
  expect(first).toMatchObject({ total: 93, matches: 93 });
  expect(first.records).toHaveLength(13);
  expect(first.records.every(row => row.pinned && row.id !== "item-0")).toBe(true);
  const ids = first.records.map(row => row.id);
  let page = first;
  while (page.next && ids.length < 100) {
    page = list({ limit: 13, after: page.next });
    ids.push(...page.records.map(row => row.id));
  }
  expect(ids.at(-1)).toBe("item-0");
  expect(ids).toHaveLength(93);
  expect(new Set(ids).size).toBe(93);
  expect(ids).not.toContain("hidden");
  expect(list({ query: "private" }).matches).toBe(0);
  expect(list({ query: "PRIVATE" }, b).matches).toBe(1);
  expect(() => list({ after: first.next }, b)).toThrow();
  expect(memory.updateMemory(first.next!.id, { pinned: false })).toBe(true);
  expect(() => list({ after: first.next })).toThrow();
});

it("keeps conflicts visible beyond the first page and uses literal project filters", () => {
  const { memory, other, list } = fixture();
  const project = { scope: "project" as const, projectPath };
  memory.addMemory({ ...project, id: "unit-a", content: "本项目使用 Jest 运行单元测试。" });
  memory.addMemory({ ...project, id: "unit-b", content: "本项目使用 Vitest 运行单元测试。" });
  other.addMemory({ ...project, id: "other", content: "本项目使用 Jest 运行单元测试。" });
  memory.addMemory({ ...project, id: "literal", content: "src/user_ID.ts 100% / Foo_Bar", pinned: true });
  memory.addMemory({ scope: "global", id: "not-project", content: "src/user_ID.ts 100% / Foo_Bar" });
  expect(list({ limit: 1 })).toMatchObject({ total: 4, conflicts: 2, records: [{ id: "literal" }] });
  expect(list({ conflicted: true, scope: "project" }).matches).toBe(2);
  expect(list({ projectPath, query: "100%  _ID.ts  foo_BAR" }).records.map(row => row.id)).toEqual(["literal"]);
  expect(list({ query: "___" }).matches).toBe(0);
  expect(list({ query: "' OR 1=1 --" }).matches).toBe(0);
  memory.updateMemory("unit-a", { state: "stale" });
  expect(list({ source: "manual" })).toMatchObject({ matches: 4, conflicts: 0 });
});
