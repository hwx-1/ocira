type Kind = "approval" | "input" | "review" | "failure" | "interrupted";
type Claim = { token: string; kind: Kind } | { retryAfterMs: number | null };
type Result = "cancelled" | "submitted" | "transient" | "unknown";

export interface ReminderClient {
  request<T>(method: string, params?: object): Promise<T>;
  enabled(kind: Kind): boolean;
  focused(): boolean;
  permitted(): Promise<boolean>;
  submit(kind: Kind): Promise<boolean>;
}

/** Notifications are wake-ups, not instructions. The daemon owns the key and
 * ordering. A lost RPC response must not make us call the OS a second time. */
export async function drainBotReminders(client: ReminderClient, active: () => boolean) {
  for (let i = 0; i < 16 && active(); i++) {
    const claim = await client.request<Claim>("bot.reminder.claim");
    if (!("token" in claim)) return claim.retryAfterMs;
    const { token, kind } = claim;
    let outcome: Result = "cancelled";
    if (active() && client.enabled(kind)) {
      let permitted = false;
      try { permitted = await client.permitted(); }
      catch { outcome = "transient"; } // No notification could have been submitted.
      if (permitted && active() && client.enabled(kind)) {
        const confirmed = await client.request<boolean>("bot.reminder.confirm", { token, focused: client.focused() });
        if (!confirmed) continue;
        if (active() && client.enabled(kind)) {
          try { outcome = await client.submit(kind) ? "submitted" : "cancelled"; }
          catch { outcome = "unknown"; }
        }
      }
    }
    await client.request("bot.reminder.finish", { token, result: outcome });
  }
  return active() ? 0 : null;
}

/** Coalesce live events; only arm a timer for work the daemon says is due. */
export function botReminderPump(client: ReminderClient) {
  let active = true;
  let draining = false;
  let queued = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const wake = () => {
    if (!active) return;
    if (draining) { queued = true; return; }
    clearTimeout(timer);
    draining = true;
    void drainBotReminders(client, () => active).catch(() => null).then(delay => {
      draining = false;
      if (!active) return;
      if (queued) { queued = false; wake(); }
      else if (delay !== null) timer = setTimeout(wake, Math.max(50, delay));
    });
  };
  return { wake, stop() { active = false; clearTimeout(timer); } };
}
