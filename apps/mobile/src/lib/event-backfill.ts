export const EVENT_PAGE_SIZE = 500;
const MAX_BACKFILL_PAGES = 1000;

export interface BackfillRecord {
  seq: number;
}

export interface EventGapResult<T extends BackfillRecord> {
  events: T[];
  nextSinceSeq?: number;
  hasMore?: boolean;
  historyPruned?: boolean;
}

/**
 * 流式事件缺口的分页排空器。
 *
 * 宿主在 ack 落后超过窗口后会暂停实时推送，因此不能只补一页：
 * 每页处理完都要推进 cursor 并调用 onAck，直到短页/空页。不能在最初的 gapTo 停止：
 * 暂停期间宿主还可能继续丢弃更高 seq 的实时事件。
 * 返回 completed=false 表示达到保护上限或游标不再前进，调用方保留状态以便下次重试。
 */
export async function drainEventGap<T extends BackfillRecord>(params: {
  fromSeq: number;
  toSeq?: number;
  fetchPage: (sinceSeq: number, limit: number) => Promise<EventGapResult<T>>;
  onRecord: (record: T) => void;
  onAck: (seq: number) => void | Promise<void | number>;
  onPruned?: () => void;
  shouldContinue?: () => boolean;
  pageSize?: number;
  maxPages?: number;
}): Promise<{ cursor: number; completed: boolean; pages: number; records: number }> {
  const pageSize = Math.max(1, Math.min(params.pageSize ?? EVENT_PAGE_SIZE, 2000));
  const maxPages = Math.max(1, params.maxPages ?? MAX_BACKFILL_PAGES);
  let cursor = Math.max(0, Math.floor(params.fromSeq) - 1);
  let records = 0;
  let pruned = false;

  for (let page = 0; page < maxPages; page += 1) {
    if (params.shouldContinue && !params.shouldContinue()) {
      return { cursor, completed: false, pages: page, records };
    }

    const result = await params.fetchPage(cursor, pageSize);
    // A device switch can happen during the fetch. Do not replay or ACK across connections.
    if (params.shouldContinue && !params.shouldContinue()) {
      return { cursor, completed: false, pages: page + 1, records };
    }
    const pageRecords = result.events ?? [];
    if (result.historyPruned && !pruned) {
      pruned = true;
      params.onPruned?.();
    }

    const pageStartCursor = cursor;
    for (const record of pageRecords) {
      if (!Number.isSafeInteger(record.seq) || record.seq <= cursor) continue;
      params.onRecord(record);
      cursor = Math.max(cursor, record.seq);
      records += 1;
    }

    // 宿主可能过滤了整页事件，仍应推进到该页实际读取的位置。
    if (Number.isSafeInteger(result.nextSinceSeq)) cursor = Math.max(cursor, result.nextSinceSeq!);
    const head = await params.onAck(cursor);
    if (cursor === pageStartCursor) {
      const completed = pageRecords.length === 0 && !result.hasMore && !(head && head > cursor);
      return { cursor, completed, pages: page + 1, records };
    }
    if (!(result.hasMore ?? pageRecords.length >= pageSize) && !(head && head > cursor)) {
      return { cursor, completed: true, pages: page + 1, records };
    }
  }

  return { cursor, completed: false, pages: maxPages, records };
}
