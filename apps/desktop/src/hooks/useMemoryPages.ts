import { useEffect, useRef, useState } from "react";
import type { MemoryPage } from "@myagent/protocol-sdk";
import { type BrowseFilter, readMemoryPage } from "../lib/memory-management-rpc";
import type { ManagedMemory } from "../lib/memory-manager";

type PageState = {
  key: string;
  generation: readonly ManagedMemory[];
  page?: MemoryPage;
  error?: string;
  fetchingMore?: boolean;
};

/** A filter, session or memory.updated event discards the previous cursor.
 * In-flight pages cannot repopulate a now-unauthorized view. */
export function useMemoryPages(sessionId: string | undefined, generation: readonly ManagedMemory[], filter: BrowseFilter) {
  const [state, setState] = useState<PageState>();
  const token = useRef(0);
  const key = JSON.stringify([sessionId, filter]);
  const current = sessionId && state?.key === key && state.generation === generation ? state : undefined;
  const search = Boolean(filter.query?.trim());

  useEffect(() => {
    if (!sessionId) return;
    const version = ++token.current;
    const timer = window.setTimeout(() => {
      const [, selection] = JSON.parse(key) as [string, BrowseFilter];
      void readMemoryPage(sessionId, selection).then(page => {
        if (token.current === version) setState({ key, generation, page });
      }, error => {
        if (token.current === version) setState({ key, generation, error: String(error?.message ?? error) });
      });
    }, search ? 180 : 0);
    return () => { ++token.current; window.clearTimeout(timer); };
  }, [sessionId, key, generation, search]);

  async function more() {
    if (!sessionId || !current?.page?.next || current.fetchingMore) return;
    const version = ++token.current;
    setState({ ...current, fetchingMore: true });
    try {
      const page = await readMemoryPage(sessionId, filter, current.page);
      if (version === token.current) setState({ key, generation, page });
    } catch (error) {
      if (version === token.current) setState({ key, generation, error: error instanceof Error ? error.message : String(error) });
    }
  }
  return { page: current?.page, error: current?.error, more, loading: !!sessionId && !current, fetchingMore: current?.fetchingMore };
}
