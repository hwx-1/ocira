import { describe, expect, it, vi } from "vitest";
import { generateStructuredWithFallback } from "./gateway/structured-generation.js";
import { ModelPoolState } from "./gateway/state.js";
import { planContract, plannerResponse, planningInput, planningBoundary } from "../orchestrator/workflow/plan-contract.js";
import type { ModelRetryEvent } from "@myagent/protocol-sdk";

const usage = vi.hoisted(() => vi.fn());
vi.mock("../db/sqlite.js", () => ({ daemonDb: { recordUsage: usage } }));
vi.mock("../model-provider-runtime/global.js", () => ({
  providerRegistry: { taskModels: () => [], routableModels: () => [] }
}));

const node = { id: "step_1", title: "只读", expertId: "general-assistant", instruction: "提交验收结果", dependsOn: [] };
const valid = { goalSummary: "验收", nodes: [{ ...node, writePaths: [] }] };
const prompt = planningInput('只返回 {"thought":"example"}，只允许一次调用。', "/workspace");

function run(replies: unknown[], cancel?: AbortController) {
  usage.mockClear();
  const pool = new ModelPoolState();
  const requests: Array<{ model: string; tools: Array<{ name: string }>; tool_choice: unknown }> = [];
  const retries: ModelRetryEvent[] = [];
  pool.logicalModels.set("qa", { id: "qa", displayName: "Claude Sonnet 4.6", contextWindow: 200_000,
    capabilities: ["reasoning"], fallbackIds: [] });
  pool.endpoints.push({
    logicalModelId: "qa", endpointId: "qa-endpoint", providerType: "anthropic", actualModelName: "claude-sonnet-4-6",
    weight: 1, enabled: true, consecutiveFailures: 0, circuitOpenUntil: 0, apiKey: "",
    platformFetch: async (_url, init) => {
      requests.push(JSON.parse(String(init?.body)));
      const input = replies[requests.length - 1];
      if (input instanceof Response) return input;
      return Response.json({
        type: "message", role: "assistant", model: "claude-sonnet-4-6", id: "fixture",
        content: [{ type: "tool_use", name: "submit_execution_plan", id: "proposal", input }],
        stop_reason: "tool_use", stop_sequence: null, usage: { input_tokens: 12, output_tokens: 8 }
      });
    }
  });
  const result = generateStructuredWithFallback(pool, {
    endpointId: "qa-endpoint", actualModelName: "claude-sonnet-4-6", strict: true, exactEndpoint: true,
    traceId: "task", expertId: "system-orchestrator", schema: plannerResponse, contract: planContract,
    system: planningBoundary, prompt, abortSignal: cancel?.signal,
    onRetry: event => { retries.push(event); cancel?.abort(); }
  });
  return { result, requests, retries, ep: pool.endpoints[0] };
}

describe("side-effect-free planning over Anthropic Messages", () => {
  it("sends one named, schema-bound proposal and retains explicit read-only scopes", async () => {
    const { result, requests } = run([valid]);
    expect((await result).object.nodes[0].writePaths).toEqual([]);
    expect(requests).toHaveLength(1);
    expect(requests[0].tools.map(t => t.name)).toEqual(["submit_execution_plan"]);
    expect(requests[0].tool_choice).toEqual({ type: "tool", name: "submit_execution_plan" });
    expect(JSON.parse(prompt).request).toContain('{"thought":"example"}');
  });
  it("recovers once from user-shaped tool JSON without reflecting model content or changing model", async () => {
    const { result, requests, retries } = run([{ thought: "SECRET-DO-NOT-FORWARD" }, valid]);
    await expect(result).resolves.toMatchObject({ usedEndpoint: "qa-endpoint" });
    expect(requests.map(r => r.model)).toEqual(["claude-sonnet-4-6", "claude-sonnet-4-6"]);
    expect(retries).toEqual([expect.objectContaining({ phase: "structure", reason: expect.stringContaining("nodes") })]);
    expect(JSON.stringify([requests[1], retries])).not.toContain("SECRET-DO-NOT-FORWARD");
    expect(usage.mock.calls.map(([u]) => [u.isSuccess, u.inputTokens, u.outputTokens])).toEqual([[false, 12, 8], [true, 12, 8]]);
  });
  it("refuses cycles, missing instructions and unparseable scopes without reporting raw output or tripping an endpoint", async () => {
    const cyclic = { ...valid, nodes: [{ ...node, dependsOn: ["step_1"] }] };
    const broken = { ...valid, nodes: [{ ...node, instruction: "", writePaths: "SECRET-PATH" }] };
    const { result, requests, retries, ep } = run([cyclic, broken, valid]);
    await expect(result).rejects.toThrow(/nodes\[0\].writePaths/);
    expect(requests).toHaveLength(2);
    expect(retries).toHaveLength(1);
    expect(ep.consecutiveFailures).toBe(0);
  });
  it("stops between attempts when cancelled", async () => {
    const { result, requests } = run([{}, valid], new AbortController());
    await expect(result).rejects.toMatchObject({ name: "AbortError" });
    expect(requests).toHaveLength(1);
  });
  it("never treats a model permission denial as malformed JSON", async () => {
    const { result, requests, retries } = run([Response.json({
      type: "error", error: { type: "permission_error", message: "permission denied" }
    }, { status: 403 }), valid]);
    await expect(result).rejects.toBeDefined();
    expect(requests).toHaveLength(1);
    expect(retries).toHaveLength(0);
  });
});
