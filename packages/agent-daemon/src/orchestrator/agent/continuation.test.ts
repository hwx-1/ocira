import type { CoreMessage } from "ai";
import { expect, it, vi } from "vitest";
import { StreamContinuationCapture } from "../stream-continuation.js";
import { AgentContinuation } from "./continuation.js";

it("locks a continuation to the physical fallback route and leaves the next node independent", () => {
  const selection = { strict: false, endpointId: "original", logicalModelId: "logical", actualModelName: "original-model" };
  const first = new AgentContinuation(selection);
  const notify = vi.fn();
  const request = first.routing(notify);
  expect(request.endpointId).toBeUndefined();
  request.onRoute({ endpointId: "rejected", logicalModelId: "logical" });
  request.onRoute({ endpointId: "fallback", logicalModelId: "alternate" });
  expect(notify).toHaveBeenCalledTimes(2);
  expect(first.routing(notify)).toMatchObject({
    endpointId: "fallback", preferredModelId: "alternate", logicalModelId: "alternate", strict: true, actualModelName: undefined
  });
  expect(new AgentContinuation(selection).routing(notify)).toMatchObject({ endpointId: undefined, strict: false });
});

it.each(["duplicate", "orphan", "mismatch"])("never retries ambiguous receipts after a format error (%s)", variant => {
  const turn = new AgentContinuation();
  const capture = new StreamContinuationCapture();
  capture.addCall("id", "write", {});
  if (variant === "duplicate") capture.addCall("id", "read", {});
  else capture.addResult(variant === "orphan" ? "missing" : "id", "read", "ok");
  const messages: CoreMessage[] = [{ role: "user", content: "request" }];
  const error = Object.assign(new Error("invalid"), { name: "AI_InvalidToolArgumentsError" });
  expect(() => turn.repair(error, capture, messages, {})).toThrow(/无法配对/);
  expect(messages).toHaveLength(1);
});

it("treats an unpaired tool as interrupted even when the gateway reports stop", () => {
  const capture = new StreamContinuationCapture();
  capture.addCall("id", "write", {});
  expect(new AgentContinuation().finish(capture, true, "stop")).toBe("interrupted");
});
