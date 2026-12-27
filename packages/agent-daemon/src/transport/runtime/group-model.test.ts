import { afterEach, expect, it, vi } from "vitest";
import type { BotRow } from "../../db/sqlite.js";
import { modelPool } from "../../model-pool/gateway.js";
import { prepareGroupModels } from "./group-model.js";

vi.mock("../../model-pool/gateway.js", () => ({
  modelPool: { platform: { restore: vi.fn() }, syncOfficialModels: vi.fn() }
}));

const bots = [{ preferred_model_id: "evose-original" }] as BotRow[];
afterEach(() => { vi.useRealTimers(); vi.clearAllMocks(); });

it("waits for a slow cold Evose catalog, without delaying a local model", async () => {
  vi.useFakeTimers();
  let ready = false;
  vi.mocked(modelPool.platform.restore).mockReturnValueOnce(new Promise<void>(resolve => setTimeout(resolve, 24_000)));
  const turn = prepareGroupModels(bots).then(() => { ready = true; });
  await prepareGroupModels([{ preferred_model_id: "local-codex" }] as BotRow[]);
  await vi.advanceTimersByTimeAsync(23_999);
  expect(ready).toBe(false);
  expect(modelPool.platform.restore).toHaveBeenCalledOnce();
  await vi.advanceTimersByTimeAsync(1);
  await turn;
  expect(vi.getTimerCount()).toBe(0);
});

it("honors turn cancellation and bounds catalog waits even for manual dispatch", async () => {
  vi.useFakeTimers();
  vi.mocked(modelPool.platform.restore).mockReturnValue(new Promise<void>(() => {}));
  const stop = new AbortController();
  const cold = prepareGroupModels(bots, stop.signal);
  stop.abort(new Error("cancelled"));
  await expect(cold).rejects.toThrow("cancelled");
  expect(vi.getTimerCount()).toBe(0);
  const manual = prepareGroupModels(bots);
  await vi.advanceTimersByTimeAsync(60_000);
  await manual;
  expect(vi.getTimerCount()).toBe(0);
});
