import { expect, it } from "vitest";
import { commandContracts } from "./command-contracts.js";
import { commandParams, remoteRequestTimeout, RpcError } from "./rpc-client.js";

it("rejects invalid command inputs before dispatch and distinguishes receipts", () => {
  expect(commandContracts["task.start"].input.safeParse({ prompt: {} }).success).toBe(false);
  expect(commandContracts["task.followUp"].input.safeParse({ taskId: "task", prompt: [] }).success).toBe(false);
  expect(commandContracts["chat.send"].input.safeParse({ messages: [] }).success).toBe(false);
  expect(commandContracts["group.send"].input.safeParse({ groupId: "g", content: {} }).success).toBe(false);
  expect(commandContracts["task.start"].result.safeParse({ taskId: 1 }).success).toBe(false);
  expect(commandContracts["task.followUp"].result.safeParse({ taskId: "t", queued: true }).success).toBe(false);
});

it("keeps the business request identity across transport attempts and preserves failure semantics", () => {
  const first = commandParams("task.start", { prompt: "hello" }, () => "first");
  expect(commandParams("task.start", first, () => "new")).toEqual(first);
  expect(commandParams("task.list", {}, () => "new")).toEqual({});
  const denial = { code: -32001, message: "denied", data: { detail: true } };
  expect(RpcError.from(denial, "first")).toMatchObject({ ...denial, source: "daemon", acceptance: "rejected", requestId: "first" });
  expect(RpcError.from(RpcError.transport("not open", "first", false))).toMatchObject({ retryable: true, acceptance: "not_sent" });
  expect(RpcError.from(RpcError.transport("timeout", "first"))).toMatchObject({ retryable: false, acceptance: "unknown" });
});

it("keeps event recovery responsive without changing approval deadlines", () => {
  expect(remoteRequestTimeout("remote.ack", 120000)).toBe(8000);
  expect(remoteRequestTimeout("task.events", 60000)).toBe(20000);
  expect(remoteRequestTimeout("approval.resolve", 0)).toBe(0);
});
