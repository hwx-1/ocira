import { STREAM_FLUSH_MS } from "./group-stream-coalesce";
import { applyTaskEvent, type TaskDetail } from "./workspace-types";

type TaskEvent = Record<string, unknown>;
type Details = Record<string, TaskDetail>;

/** Batch publications only. The replay reducer must see every seq, timestamp and correction in order. */
export function createTaskStreamBatch(publish: (update: (details: Details) => Details) => void) {
  let pending = new Map<string, TaskEvent[]>();
  let timer: ReturnType<typeof setTimeout> | undefined;

  function flush() {
    clearTimeout(timer);
    timer = undefined;
    if (!pending.size) return;
    const batch = pending;
    pending = new Map();
    publish(prev => {
      let result = prev;
      for (const [id, events] of batch) {
        const current = prev[id];
        if (!current?.loaded) continue;
        const next = events.reduce<TaskDetail>(applyTaskEvent, current);
        if (current === next) continue;
        if (result === prev) result = { ...prev };
        result[id] = next;
      }
      return result;
    });
  }

  function tick() {
    const active = pending.size > 0;
    flush();
    if (active) timer = setTimeout(tick, STREAM_FLUSH_MS);
  }

  function push(id: string, event: TaskEvent) {
    const events = pending.get(id);
    if (events) events.push(event);
    else pending.set(id, [event]);
    const chunk = event.type === "dag.node_update" && event.status === "running" &&
      (event.outputChunk || event.thinkingChunk) && !event.phase && !event.toolStatus &&
      !event.textCorrection && !event.modelRetry && event.contextCompacting === undefined;
    if (!chunk) return flush();
    if (timer === undefined) tick();
  }

  return { push, flush };
}
