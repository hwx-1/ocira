/**
 * Keep saves ordered even when adjacent controls are changed before an IPC reply.
 * A bad write must not poison the queue. Never send a write queued for a
 * different connection: requests may carry configuration for another engine.
 */
export function createSettingsWriteQueue() {
  let tail: Promise<void> = Promise.resolve();
  let generation = 0;
  return {
    invalidate() { generation++; },
    enqueue<T>(invoke: () => Promise<T>, disconnected: () => Error): Promise<T> {
      const current = generation;
      const result = tail.then(() => {
        if (current !== generation) throw disconnected();
        return invoke();
      });
      tail = result.then(() => undefined, () => undefined);
      return result;
    }
  };
}
