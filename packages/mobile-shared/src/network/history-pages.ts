import { useEffect, useMemo, useSyncExternalStore } from "react";

type Cursor = string | number;
type Mode = "refresh" | "older";
type FetchPage<T, C extends Cursor> = (cursor: C | null, signal: AbortSignal) => Promise<{
  rows: readonly T[];
  next: C | null;
}>;
interface HistoryState<T, C> {
  rows: readonly T[];
  next: C | null;
  busy: Mode | null;
  error: { message: string; mode: Mode } | null;
}

/**
 * One pager per account / query. An explicit refresh supersedes an in-flight
 * older page, but tapping twice cannot fetch the same page twice. Track request
 * identity even when a transport ignores abort or finishes just before it.
 */
export function createHistoryPager<T, C extends Cursor>(fetchPage: FetchPage<T, C>, key: (row: T) => Cursor) {
  let state: HistoryState<T, C> = { rows: [], next: null, busy: "refresh", error: null };
  let active: AbortController | undefined;
  const listeners = new Set<() => void>();
  const publish = (value: HistoryState<T, C>) => {
    state = value;
    for (const notify of listeners) notify();
  };
  const cancel = () => {
    const request = active;
    active = undefined;
    request?.abort();
  };
  const load = async (mode: Mode = "refresh") => {
    if (active && (mode === "older" || state.busy === "refresh")) return;
    const cursor = mode === "older" ? state.next : null;
    if (mode === "older" && cursor === null) return;
    cancel();
    const request = new AbortController();
    active = request;
    publish({ ...state, busy: mode, error: null });
    try {
      const { rows, next } = await fetchPage(cursor, request.signal);
      if (active !== request) return;
      const previous = mode === "older" ? state.rows : [];
      const seen = new Set(previous.map(key));
      const combined = [...previous];
      for (const row of rows) {
        const id = key(row);
        if (seen.has(id)) continue;
        seen.add(id);
        combined.push(row);
      }
      const stalled = next !== null && next === cursor;
      publish({
        rows: combined, next: stalled ? null : next, busy: null,
        error: stalled ? { mode: "refresh", message: "分页位置未更新，请刷新后重试。" } : null
      });
    } catch (err) {
      if (active !== request) return;
      publish({ ...state, busy: null, error: { mode, message: err instanceof Error ? err.message : String(err) } });
    } finally {
      if (active === request) active = undefined;
    }
  };
  return {
    subscribe(notify: () => void) {
      listeners.add(notify);
      return () => { listeners.delete(notify); };
    },
    snapshot: () => state,
    load,
    cancel
  };
}

export function useHistoryPages<T, C extends Cursor>(fetchPage: FetchPage<T, C>, key: (row: T) => Cursor) {
  const pager = useMemo(() => createHistoryPager(fetchPage, key), [fetchPage, key]);
  const state = useSyncExternalStore(pager.subscribe, pager.snapshot, pager.snapshot);
  useEffect(() => {
    void pager.load();
    return pager.cancel;
  }, [pager]);
  return { ...state, load: pager.load };
}
