import { afterEach, expect, it, vi } from "vitest";

const invoke = vi.hoisted(() => vi.fn());
vi.mock("@tauri-apps/api/core", () => ({ invoke }));

afterEach(() => { vi.unstubAllGlobals(); vi.resetModules(); invoke.mockReset(); });

it("preserves native errors and a caller-selected retry identity across invocations", async () => {
  vi.stubGlobal("window", { __TAURI_INTERNALS__: {}, addEventListener: vi.fn(), location: { search: "" } });
  const { daemonRpc, RpcError } = await import("./daemon-rpc");
  invoke.mockRejectedValueOnce({ code: -32000, source: "transport", acceptance: "unknown", message: "timeout" });
  const original = await daemonRpc.request("task.start", { prompt: "test" }).catch(error => error);
  if (!(original instanceof RpcError)) throw new Error("expected typed RPC failure");
  expect(original).toMatchObject({ code: -32000, acceptance: "unknown", retryable: false, requestId: expect.any(String) });
  expect(original.requestId).toBe(invoke.mock.calls[0][1].params.requestId);
  invoke.mockRejectedValueOnce({ code: -32602, message: "invalid", data: { field: "prompt" } });
  await expect(daemonRpc.request("task.start", { prompt: "test", requestId: original.requestId })).rejects.toMatchObject({
    code: -32602, requestId: original.requestId, source: "daemon", acceptance: "rejected", data: { field: "prompt" }
  });
  expect(invoke.mock.calls[1][1].params).toEqual(invoke.mock.calls[0][1].params);
});
