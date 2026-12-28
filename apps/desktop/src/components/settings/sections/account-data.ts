import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { BillingOverview, DesktopCloudAccount, UsageStats } from "@myagent/protocol-sdk";
import { cloudOverview, cloudRequiresEngine } from "../../../lib/cloud-client";
import { daemonRpc } from "../../../lib/daemon-rpc";

/** Request state belongs to one committed account/range/connection. Old responses cannot paint a new scope. */
export class AccountRequestScope {
  private sequence = 0;
  constructor(readonly key: string | null) {}
  ticket() {
    const sequence = ++this.sequence;
    return () => this.sequence === sequence;
  }
  invalidate() { this.sequence++; }
}

export function useScopedSettingsData<T>(key: string | null, load: () => Promise<T>) {
  const scope = useRef<AccountRequestScope | null>(null);
  const [state, setState] = useState<{
    scope: AccountRequestScope; data?: T; loading: boolean; error?: string
  } | null>(null);
  useLayoutEffect(() => {
    const active = new AccountRequestScope(key);
    scope.current = active;
    return () => { active.invalidate(); scope.current = null; };
  }, [key]);
  const refresh = useCallback(async () => {
    const active = scope.current;
    if (!active || !key || active.key !== key) return;
    const current = active.ticket();
    setState((prev) => ({ scope: active, data: prev?.scope === active ? prev.data : undefined, loading: true }));
    try {
      const data = await load();
      if (current()) setState({ scope: active, data, loading: false });
    } catch (error) {
      if (current()) setState({ scope: active, loading: false, error: errorText(error) });
    }
  }, [key, load]);
  useEffect(() => { void refresh(); }, [refresh]);
  const visible = key && state?.scope === scope.current && state.scope.key === key ? state : null;
  return { data: visible?.data, loading: visible?.loading ?? Boolean(key), error: visible?.error, refresh };
}

export const errorText = (error: unknown) => error instanceof Error ? error.message : String(error);

export function useLocalUsage(connected: boolean, days: number) {
  const load = useCallback(() => daemonRpc.request<UsageStats>("usage.stats", { days }), [days]);
  return useScopedSettingsData(connected ? `local:${days}` : null, load);
}

export function useCloudOverview(base: string, session: DesktopCloudAccount | null, connected: boolean) {
  const available = Boolean(session && (!cloudRequiresEngine || connected));
  const key = available && session
    ? JSON.stringify([base.trim().replace(/\/+$/, ""), session.user.id, session.sessionId])
    : null;
  const load = useCallback(() => cloudOverview(base, session!), [base, session]);
  return useScopedSettingsData<BillingOverview>(key, load);
}

/** Rolling usage is not a subscription-period meter. Dates are based on the actual relay cycle. */
export function nextGrantAt(overview: BillingOverview): number | null {
  const next = overview.periodStartedAt + overview.plan.periodDays * 86_400_000;
  return overview.plan.periodCredits > 0 && overview.periodStartedAt > 0 &&
    Number.isSafeInteger(next) && Math.abs(next) <= 8.64e15 &&
    (overview.planExpiresAt === null || next < overview.planExpiresAt) ? next : null;
}
