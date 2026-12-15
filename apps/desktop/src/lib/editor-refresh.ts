/**
 * A fixed window, not a trailing debounce: long write streams still refresh.
 * While one request runs we keep only a single trailing refresh.
 */
export function createRefreshBatch(flush: () => Promise<void>, delay = 120) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let pending = false;
  let running = false;
  let disposed = false;

  const request = () => {
    if (disposed) return;
    pending = true;
    if (running || timer !== undefined) return;
    timer = setTimeout(async () => {
      timer = undefined;
      pending = false;
      running = true;
      try {
        await flush();
      } catch (error) {
        // Callers handle RPC failures in their UI. Keep unexpected failures
        // visible without creating an unhandled timer rejection.
        console.error("Editor refresh failed", error);
      } finally {
        running = false;
        if (pending) request();
      }
    }, delay);
  };
  return {
    request,
    dispose() {
      disposed = true;
      if (timer !== undefined) clearTimeout(timer);
    }
  };
}

/** No prefix collisions between sibling workspaces; keep relative notifications. */
export function belongsToRoot(path: string, root: string) {
  const normalize = (s: string) => s.replace(/\\/g, "/").replace(/\/+$/, "");
  const file = normalize(path);
  const base = normalize(root);
  if (!root || !/^(?:[a-z]:\/|\/)/i.test(file)) return true;
  const windows = /^[a-z]:/i.test(file) || file.startsWith("//");
  const actual = windows ? file.toLowerCase() : file;
  const expected = windows ? base.toLowerCase() : base;
  return actual === expected || actual.startsWith(expected + "/");
}

/** A disk reload may not race an edit or clear the dirty flag of a newer draft. */
export function canReload(tab: { dirty: boolean } | undefined, explicit: boolean, unchanged: boolean) {
  return !!tab && unchanged && (explicit || !tab.dirty);
}
