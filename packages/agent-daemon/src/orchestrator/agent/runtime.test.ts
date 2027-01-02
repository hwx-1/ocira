import { expect, it, vi } from "vitest";
import { tool } from "ai";
import { z } from "zod";
import type { ModelStreamPart, StreamWithFallbackParams } from "../../model-pool/gateway/types.js";
import { nodeLimits, runAgent, type AgentModels, type AgentRun } from "./runtime.js";

const read = tool({ parameters: z.object({}), execute: async () => "ok" });
const call = { type: "tool-call", toolCallId: "c", toolName: "fs_readFile", args: { filePath: "test.ts" } };
const result = { type: "tool-result", toolCallId: "c", toolName: "fs_readFile", result: "source" };
const finish = { type: "finish", finishReason: "stop" };
const text = (textDelta: string) => ({ type: "text-delta", textDelta });
function fixture(...segments: ModelStreamPart[][]) {
  const requests: StreamWithFallbackParams[] = [];
  const models: AgentModels = {
    streamWithFallback(params) {
      const parts = segments[requests.length];
      if (!parts) throw new Error("unexpected replay");
      requests.push({ ...params, messages: params.messages?.slice() });
      params.onRoute?.({ endpointId: "endpoint", logicalModelId: "model", toolEventsObservable: true });
      return {
        fullStream: (async function* () { yield* parts; })(),
        textStream: (async function* () {})(), usage: Promise.resolve(undefined)
      };
    }
  };
  const observer = { text: vi.fn(), result: vi.fn(), replace: vi.fn(), repair: vi.fn(), response: vi.fn() };
  const run: AgentRun = {
    request: { system: "role", traceId: "task", expertId: "agent" },
    tools: () => ({ fs_readFile: read }), allowWrite: () => true, observer,
    messages: [{ role: "user", content: "test" }], limits: nodeLimits(4)
  };
  return { models, requests, run, observer };
}

it("replays exactly the corrected transcript, matches receipts and carries usage across segments", async () => {
  const { models, run, requests, observer } = fixture(
    [text("discard"), call, result, { type: "step-finish", replacement: "<think>private</think>read" },
      { ...finish, usage: { promptTokens: 91, completionTokens: 1, totalTokens: 92 } }],
    [text("answer<"), { type: "step-finish" }, { type: "finish", finishReason: "length" }],
    [text("end"), finish]
  );
  const answer = await runAgent(models, run);
  expect(answer).toMatchObject({ fullOutput: "readanswer<end", continuedBody: "answer<", finalText: "end", finishReason: "stop" });
  expect(requests[1]).toMatchObject({ strict: true, endpointId: "endpoint", lastInputTokens: 91 });
  expect(requests[1].messages?.map(m => m.role)).toEqual(["user", "assistant", "tool"]);
  expect(JSON.stringify(requests[2].messages)).not.toMatch(/private|discard/);
  expect(observer.replace).toHaveBeenCalledWith(7, "read");
  expect(observer.result).toHaveBeenCalledWith("c", expect.objectContaining({ target: "test.ts", toolName: "fs_readFile" }));
  expect(run.messages).toHaveLength(1);
});

it("stops on an orphan receipt even when a follow-up is queued", async () => {
  const { models, run, observer } = fixture([result, text("looks complete"), finish]);
  run.followUp = { kind: "append", pending: () => true, take: () => undefined };
  expect((await runAgent(models, run)).finishReason).toBe("interrupted");
  expect(observer.result).toHaveBeenCalledWith("c", undefined);
});

it.each(["append", "revise"] as const)("gates a late tool proposal according to the %s instruction", async kind => {
  const { models, run, requests } = fixture([text("done"), finish]);
  let changed = false;
  run.followUp = { kind, pending: () => changed, take: () => undefined };
  run.request.beforeStep = async at => { if (at === "tool") changed = true; };
  await runAgent(models, run);
  const tools = requests[0].getStepTools!();
  const receipt = await tools.fs_readFile.execute!({}, { toolCallId: "read", messages: [] });
  expect(changed).toBe(true);
  if (kind === "revise") expect(receipt).toMatchObject({ error: expect.stringContaining("本次调用未执行") });
  else expect(receipt).toBe("ok");
});

it("closes both tool routes and CLI writes in a forced summary", async () => {
  const { models, run, requests } = fixture([call, result, finish], [text("done"), finish]);
  run.limits.summarizeAfter = 1;
  expect((await runAgent(models, run)).finalText).toBe("done");
  expect(requests[1]).toMatchObject({ tools: {}, allowWrite: false, getStepTools: undefined });
});

const emptyCall = { type: "finish", finishReason: "tool-calls" };
it("allows one text-only answer for an observable empty call without inventing a tool receipt", async () => {
  const { models, run, requests } = fixture([emptyCall], [text("answer"), finish]);
  expect(await runAgent(models, run)).toMatchObject({ finalText: "answer", finishReason: "stop" });
  expect(requests).toHaveLength(2);
  expect(requests[1]).toMatchObject({ strict: true, endpointId: "endpoint", tools: {}, allowWrite: false, getStepTools: undefined });
  expect(requests[1].messages?.map(m => m.role)).toEqual(["user", "user"]);
});

it("rejects a repeated empty call and never replays partial text or an unpaired operation", async () => {
  for (const [parts, count] of [[[emptyCall], 2], [[text("partial"), emptyCall], 1], [[call, emptyCall], 1]] as const) {
    const { models, run, requests } = fixture([...parts], [emptyCall]);
    expect((await runAgent(models, run)).finishReason).toBe("interrupted");
    expect(requests).toHaveLength(count);
  }
});

it("does not apply text-only recovery to a queued follow-up", async () => {
  const { models, run, requests } = fixture([emptyCall], [text("first"), finish], [text("next"), finish]);
  run.followUp = {
    kind: "revise",
    pending: () => requests.length === 2,
    take: () => requests.length === 2 ? { role: "user", content: "follow-up" } : undefined
  };
  expect((await runAgent(models, run)).finalText).toBe("next");
  expect(requests[2].tools).toHaveProperty("fs_readFile");
  expect(requests[2].messages?.at(-1)?.content).toBe("follow-up");
});

it("never recovers an empty tool finish from an opaque provider", async () => {
  const { models, run, requests } = fixture([emptyCall]);
  const opaque: AgentModels = { streamWithFallback(params) {
    params.onRoute?.({ endpointId: "cli", logicalModelId: "cli", toolEventsObservable: false });
    return models.streamWithFallback({ ...params, onRoute: undefined });
  } };
  expect((await runAgent(opaque, run)).finishReason).toBe("interrupted");
  expect(requests).toHaveLength(1);
});

it("keeps the earlier exchange but delivers only the answer to a pending follow-up", async () => {
  const { models, run, requests, observer } = fixture([text("initial"), finish], [text("updated"), finish]);
  run.followUp = {
    kind: "append",
    pending: () => requests.length === 1,
    take: () => requests.length === 1 ? { role: "user", content: "recheck" } : undefined
  };
  expect(await runAgent(models, run)).toMatchObject({ fullOutput: "updated", finalText: "updated" });
  expect(requests[1].messages?.map(m => m.role)).toEqual(["user", "assistant", "user"]);
  expect(observer.response).toHaveBeenCalledTimes(2);
});

it("never auto-repairs an aborted invocation or pulls a second request", async () => {
  const controller = new AbortController();
  const { models, run, requests, observer } = fixture([text("partial"), finish]);
  run.request.abortSignal = controller.signal;
  observer.text.mockImplementation(() => controller.abort(new Error("cancel")));
  await expect(runAgent(models, run)).rejects.toThrow("cancel");
  expect(requests).toHaveLength(1);
  expect(observer.repair).not.toHaveBeenCalled();
});

it("recovers an empty stop turn after completed tool calls with one tool-free summary turn", async () => {
  const { models, run, requests } = fixture(
    [call, result, { type: "step-finish" }, { type: "finish", finishReason: "tool-calls" }],
    [finish],
    [text("已完成读取并确认实现。"), finish]
  );
  const res = await runAgent(models, run);
  expect(res).toMatchObject({ finalText: "已完成读取并确认实现。", finishReason: "stop" });
  expect(requests).toHaveLength(3);
  expect(requests[2]).toMatchObject({ tools: {}, allowWrite: false, getStepTools: undefined });
});

it("still closes with a summary turn when maxSegments is reached before summarizeAfter", async () => {
  const { models, run, requests } = fixture(
    [call, result, { type: "step-finish" }, { type: "finish", finishReason: "tool-calls" }],
    [text("已汇总完成情况。"), finish]
  );
  run.limits = { maxSteps: 4, summarizeAfter: 10, maxSegments: 2, retryIntro: true };
  const res = await runAgent(models, run);
  expect(res).toMatchObject({ finalText: "已汇总完成情况。", finishReason: "stop" });
  expect(requests).toHaveLength(2);
  expect(requests[1]).toMatchObject({ tools: {}, allowWrite: false, getStepTools: undefined });
});
