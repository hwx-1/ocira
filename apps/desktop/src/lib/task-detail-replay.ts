import { drainTaskEvents } from "@myagent/protocol-sdk";
import { applyTaskEvent, emptyDetail, type TaskDetail } from "./workspace-types";

interface TaskEventRow {
  seq: number;
  taskId?: string;
  event: Record<string, unknown>;
  createdAt?: number;
}

export interface TaskEventsResult {
  events: TaskEventRow[];
  hasMore?: boolean;
  nextSinceSeq?: number;
  historyPruned?: boolean;
}

/** Build a fresh timeline, then fold in events received during the read. An edit cancels older generations. */
export async function readTaskDetail(
  taskId: string,
  fetch: (sinceSeq: number, limit: number) => Promise<TaskEventsResult>,
  current: () => boolean,
  live: Record<string, unknown>[],
  onFailure?: (retrying: boolean) => void
): Promise<TaskDetail | undefined> {
  const backoff = [250, 750, 1500, 3000];
  for (let attempt = 0; current(); attempt++) {
    try {
      return await readOnce(taskId, fetch, current, live);
    } catch {
      if (!current()) return;
      const retrying = attempt < backoff.length;
      onFailure?.(retrying);
      if (!retrying) return;
      await new Promise(resolve => setTimeout(resolve, backoff[attempt]));
    }
  }
}

async function readOnce(
  taskId: string,
  fetch: (sinceSeq: number, limit: number) => Promise<TaskEventsResult>,
  current: () => boolean,
  live: Record<string, unknown>[]
) {
  let detail = emptyDetail(true);
  await drainTaskEvents<TaskEventRow>({
    after: 0, limit: 2000, fetch, shouldContinue: current,
    onPruned: () => { detail.historyPruned = true; },
    onEvent: ({ seq, taskId: owner, event, createdAt }) => {
      if ((owner && owner !== taskId) || (event.taskId && event.taskId !== taskId)) return;
      const timestamp = typeof event.timestamp === "number" ? event.timestamp : createdAt;
      detail = applyTaskEvent(detail, { ...event, taskId, seq, timestamp });
    }
  });
  if (!current()) return;
  for (const event of live) {
    if (event.taskId === taskId) detail = applyTaskEvent(detail, event);
  }
  return detail;
}
