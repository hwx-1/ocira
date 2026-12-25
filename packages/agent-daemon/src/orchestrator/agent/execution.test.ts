import { expect, it } from "vitest";
import { executeAgentLoop } from "./execution.js";

it("emits buffered output before retry progress, including a synchronous initial retry", async () => {
  const received: string[] = [];
  const retry = { attempt: 1, limit: 3, reason: "timeout", delayMs: 10 };
  const result = await executeAgentLoop({
    taskId: "task", round: 1, prompt: "run", workspaceRoot: "/workspace", systemPrompt: "system",
    expert: { id: "worker", modelPreference: { tier: "coding", temperature: 0.2 } },
    node: { id: "node", title: "run" }, tools: {}, allowWrite: false,
    broadcast: event => { if (event.outputChunk) received.push(String(event.outputChunk)); },
    progress: (_, event) => { if (event) received.push(event.phase); }
  }, {
    streamWithFallback({ onRetry }) {
      onRetry?.({ ...retry, phase: "request" });
      return {
        usage: Promise.resolve(undefined),
        textStream: (async function* () {})(),
        fullStream: (async function* () {
          yield { type: "text-delta", textDelta: "first" };
          yield { type: "text-delta", textDelta: "second" };
          onRetry?.({ ...retry, phase: "stream" });
          yield { type: "text-delta", textDelta: "third" };
          yield { type: "finish", finishReason: "stop" };
        })()
      };
    }
  });
  expect(received).toEqual(["request", "first", "second", "stream", "third"]);
  expect(result.finalText).toBe("firstsecondthird");
});
