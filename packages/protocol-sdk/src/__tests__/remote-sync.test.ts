import { describe, expect, it } from "vitest";
import {
  RemoteAckParamsSchema,
  RemoteSubscribeParamsSchema,
  RemoteUnsubscribeParamsSchema,
  TaskListSyncParamsSchema,
  canonicalJson
} from "../remote-sync.js";

describe("canonicalJson", () => {
  it("对象键顺序不影响结果", () => {
    expect(canonicalJson({ b: 1, a: 2 })).toBe(canonicalJson({ a: 2, b: 1 }));
    expect(canonicalJson({ a: { z: 1, y: 2 } })).toBe('{"a":{"y":2,"z":1}}');
  });

  it("数组保持顺序、undefined 字段被丢弃", () => {
    expect(canonicalJson({ list: [3, 1, 2], skip: undefined })).toBe('{"list":[3,1,2]}');
  });

  it("标量与 null 稳定序列化", () => {
    expect(canonicalJson(null)).toBe("null");
    expect(canonicalJson("x")).toBe('"x"');
    expect(canonicalJson(12)).toBe("12");
  });
});

describe("同步参数 schema", () => {
  it("task.list 同步参数", () => {
    expect(TaskListSyncParamsSchema.safeParse({ limit: 50 }).success).toBe(true);
    expect(TaskListSyncParamsSchema.safeParse({ acceptRowDelta: true, afterSnapshotId: "abc" }).success).toBe(true);
    expect(TaskListSyncParamsSchema.safeParse({ limit: 0 }).success).toBe(false);
    expect(TaskListSyncParamsSchema.safeParse({ afterSnapshotId: "" }).success).toBe(false);
  });

  it("subscribe 的 resume 必须严格且带 lastSeq", () => {
    expect(RemoteSubscribeParamsSchema.safeParse({}).success).toBe(true);
    expect(RemoteSubscribeParamsSchema.safeParse({ resume: { streamToken: "t", lastSeq: 0 } }).success).toBe(true);
    expect(RemoteSubscribeParamsSchema.safeParse({ resume: { streamToken: "t" } }).success).toBe(false);
    expect(RemoteSubscribeParamsSchema.safeParse({ resume: { streamToken: "t", lastSeq: -1 } }).success).toBe(false);
  });

  it("ack / unsubscribe 参数", () => {
    expect(RemoteAckParamsSchema.safeParse({ streamToken: "t", seq: 12 }).success).toBe(true);
    expect(RemoteAckParamsSchema.safeParse({ streamToken: "t", seq: 1, units: 3 }).success).toBe(true);
    expect(RemoteAckParamsSchema.safeParse({ streamToken: "", seq: 1 }).success).toBe(false);
    expect(RemoteUnsubscribeParamsSchema.safeParse({ streamToken: "t" }).success).toBe(true);
  });
});
