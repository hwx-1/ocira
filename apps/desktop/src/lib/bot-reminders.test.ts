import { describe, expect, it, vi } from "vitest";
import { botReminderPump, drainBotReminders, type ReminderClient } from "./bot-reminders";

function fixture() {
  const claim = vi.fn().mockResolvedValueOnce({ kind: "review", token: "one" }).mockResolvedValue({ retryAfterMs: null });
  const confirm = vi.fn(async () => true);
  const finish = vi.fn(async (_params: object) => true);
  const client = {
    request: async <T>(method: string, params: object = {}) => {
      if (method === "bot.reminder.claim") return await claim() as T;
      if (method === "bot.reminder.confirm") return await confirm() as T;
      if (method === "bot.reminder.finish") return await finish(params) as T;
      throw new Error("unexpected RPC");
    },
    enabled: vi.fn(() => true), focused: () => false,
    permitted: vi.fn(async () => true), submit: vi.fn(async () => true)
  } satisfies ReminderClient;
  return { client, claim, confirm, finish };
}

describe("desktop Bot reminder submission", () => {
  it("does not prompt or submit on revoked permission, stale confirmation or unmount", async () => {
    for (const failure of ["muted", "denied", "stale", "disposed"]) {
      const { client, confirm } = fixture();
      let active = true;
      if (failure === "muted") client.enabled.mockReturnValue(false);
      if (failure === "denied") client.permitted.mockResolvedValue(false);
      if (failure === "stale") confirm.mockResolvedValue(false);
      if (failure === "disposed") client.permitted.mockImplementation(async () => { active = false; return true; });
      await drainBotReminders(client, () => active);
      expect(client.submit).not.toHaveBeenCalled();
      expect(confirm).toHaveBeenCalledTimes(failure === "stale" ? 1 : 0);
    }
  });

  it("distinguishes known preflight failure, API submission and possible OS delivery", async () => {
    for (const outcome of ["transient", "submitted", "unknown", "cancelled"]) {
      const { client, finish } = fixture();
      if (outcome === "transient") client.permitted.mockRejectedValue(new Error("permission service"));
      if (outcome === "unknown") client.submit.mockRejectedValue(new Error("possible OS acceptance"));
      if (outcome === "cancelled") client.submit.mockResolvedValue(false);
      expect(await drainBotReminders(client, () => true)).toBeNull();
      expect(finish).toHaveBeenCalledWith({ token: "one", result: outcome });
      expect(client.submit).toHaveBeenCalledTimes(outcome === "transient" ? 0 : 1);
    }
  });

  it("does not resubmit on a missing acknowledgement or duplicate wake-ups", async () => {
    const { client, claim, finish } = fixture();
    finish.mockRejectedValue(new Error("lost ACK"));
    const pump = botReminderPump(client);
    pump.wake(); pump.wake(); pump.wake();
    await vi.waitFor(() => expect(claim).toHaveBeenCalledTimes(2));
    expect(client.submit).toHaveBeenCalledOnce();
    pump.stop();
    pump.wake();
    expect(claim).toHaveBeenCalledTimes(2);
  });

  it("uses the daemon retry deadline and never spins on an empty outbox", async () => {
    vi.useFakeTimers();
    try {
      const { client, claim } = fixture();
      claim.mockResolvedValueOnce({ retryAfterMs: 30_000 });
      const pump = botReminderPump(client);
      pump.wake();
      await vi.advanceTimersByTimeAsync(29_999);
      expect(claim).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(1);
      expect(claim).toHaveBeenCalledTimes(3);
      await vi.advanceTimersByTimeAsync(1_000_000);
      expect(claim).toHaveBeenCalledTimes(3);
      pump.stop();
    } finally { vi.useRealTimers(); }
  });
});
