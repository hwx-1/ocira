/** Drain a forward task.events cursor. Per-task sequences are sparse and filtered rows can leave an empty page. */
export async function drainTaskEvents<Row extends { seq: number }>(options: {
  after: number;
  limit: number;
  fetch: (after: number, limit: number) => Promise<{
    events: Row[]; nextSinceSeq?: number; hasMore?: boolean; historyPruned?: boolean;
  }>;
  onEvent: (row: Row) => void;
  onPruned?: () => void;
  /** Return the new head if more events were held back between fetching and acknowledging. */
  onPage?: (cursor: number) => Promise<number | undefined>;
  shouldContinue?: () => boolean;
}): Promise<number> {
  let cursor = options.after;
  let reported = false;
  while (options.shouldContinue?.() !== false) {
    const page = await options.fetch(cursor, options.limit);
    if (options.shouldContinue?.() === false) break;
    if (page.historyPruned && !reported) {
      reported = true;
      options.onPruned?.();
    }
    const before = cursor;
    for (const row of page.events) {
      if (!Number.isSafeInteger(row.seq) || row.seq <= cursor) continue;
      options.onEvent(row);
      cursor = row.seq;
    }
    if (Number.isSafeInteger(page.nextSinceSeq)) cursor = Math.max(cursor, page.nextSinceSeq!);
    if (options.shouldContinue?.() === false) break;
    const head = await options.onPage?.(cursor);
    if (cursor <= before || (!(page.hasMore ?? page.events.length >= options.limit) && !(head && head > cursor))) break;
  }
  return cursor;
}
