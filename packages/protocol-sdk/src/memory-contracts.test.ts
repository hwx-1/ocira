import { describe, expect, it } from "vitest";
import { MemoryV2Contracts as api } from "./memory-contracts.js";
import { LegacyMemoryApprovalSchema } from "./memory.js";
import { RpcRequestSchema } from "./rpc.js";

const sessionId = "b39d644f-6900-47b8-b629-f2ed62240f6f";
const requestId = "c3346b93-08cd-41a4-a6fa-3771c142e4f1";
const write = { sessionId, requestId };
const existing = { ...write, id: "m1", expectedRevision: 1 };
const content = "allow local inspection";
const candidate = { candidateId: "memc_" + requestId, expectedRevision: 1 };
const digest = "a".repeat(64);
const inputs = {
  "memory.v2.list": [{ sessionId }],
  "memory.v2.search": [{ sessionId, query: "abc" }],
  "memory.v2.get": [{ sessionId, id: "m1" }],
  "memory.v2.sources": [{ sessionId, id: "m1" }],
  "memory.v2.create": [{ ...write, content, scope: { kind: "project", projectPath: "/somewhere" } }],
  "memory.v2.update": [{ ...existing, content }],
  "memory.v2.setStatus": [{ ...existing, status: "disabled" }],
  "memory.v2.delete": [existing],
  "memory.v2.clear": [{ sessionId, action: "preview" }, { ...write, expectedRevision: digest, action: "confirm" }],
  "memory.v2.resolveConflict": [
    { sessionId, action: "preview", id: "m1", expectedRevision: 1 },
    { ...existing, action: "keep", expectedGroupRevision: digest }
  ],
  "memory.v2.review": [
    { ...write, ...candidate, action: "approve", content },
    { ...write, ...candidate, action: "reject" }
  ],
  "memory.v2.policy": [{ op: "get" }, { sessionId, op: "get" }],
  "memory.v2.usage": [{ sessionId }, { sessionId, threadKind: "chat", threadId: "cs_1", limit: 20 }],
  "memory.v2.usageClear": [write, { ...write, threadKind: "task", threadId: "task_1" }],
  "memory.v2.indexStatus": [{ sessionId }],
  "memory.v2.rebuildIndex": [write, { ...write, includeVectors: true }]
} satisfies Record<keyof typeof api, object[]>;

describe("local Memory V2 contracts", () => {
  it("pairs every wired method with an exported request and result validator", () => {
    expect(Object.keys(api).sort()).toEqual(RpcRequestSchema.shape.method.options.filter(k => k.startsWith("memory.v2.")).sort());
  });
  for (const method of Object.keys(inputs) as (keyof typeof api)[]) {
    it(method + " rejects client identities, unversioned edits and incomplete requests", () => {
      const { request, response } = api[method];
      for (const value of inputs[method]) {
        expect(request.parse(value)).toEqual(value);
        expect(request.safeParse({ ...value, ownerId: "desktop" }).success).toBe(false);
        for (const field of ["sessionId", "requestId", "expectedRevision", "expectedGroupRevision"]) {
          if (!(field in value) || field === "sessionId" && method === "memory.v2.policy") continue;
          const partial: Record<string, unknown> = { ...value };
          delete partial[field];
          expect(request.safeParse(partial).success, field).toBe(false);
        }
      }
      expect(response.safeParse({ content: "unverified", extra: true }).success).toBe(false);
    });
  }
  it("rejects unexpected nested fields, unconfirmed global scope and empty updates", () => {
    const create = api["memory.v2.create"].request;
    for (const scope of [{ kind: "project", projectPath: "/a", ownerId: "desktop" }, { kind: "global" },
      { kind: "global", confirmCrossProject: false }, { kind: "bot", botId: "b", projectPath: "/a" }]) {
      expect(create.safeParse({ ...write, scope, content }).success).toBe(false);
    }
    expect(api["memory.v2.update"].request.safeParse(existing).success).toBe(false);
    expect(api["memory.v2.update"].request.safeParse({ ...existing, category: "decision", importance: 0.9 }).success).toBe(true);
    expect(api["memory.v2.usage"].request.safeParse({ sessionId, threadKind: "chat" }).success).toBe(false);
    expect(api["memory.v2.usageClear"].request.safeParse({ ...write, threadId: "t1" }).success).toBe(false);
    expect(api["memory.v2.delete"].response.safeParse({ deleted: true, recallBlocked: false }).success).toBe(false);
    expect(api["memory.v2.clear"].response.safeParse({ count: 1, revision: digest, deleted: true }).success).toBe(false);
  });
  it("separates exact V1 approval text from editable V2 text", () => {
    const old = { ...candidate, content: " " + "甲".repeat(501) + "\n" };
    expect(LegacyMemoryApprovalSchema.parse(old)).toEqual(old);
    const review = api["memory.v2.review"].request;
    const value = { ...write, ...candidate, action: "approve", content: "😀".repeat(2000) };
    expect(review.parse(value)).toEqual(value);
    expect(review.safeParse({ ...value, supersedesId: "m1" }).success).toBe(false);
    for (const invalid of [value.content + "a", "a\0b", "\ud800", "a\udfff", "  "]) {
      expect(review.safeParse({ ...value, content: invalid }).success).toBe(false);
    }
  });
});
