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
  live: Record<string, unknown>[]
): Promise<TaskDetail | undefined> {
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
