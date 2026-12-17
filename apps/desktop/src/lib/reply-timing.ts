/** Ephemeral, numeric-only diagnostics. Deliberately no persistence, IDs, text or logging. */
const fields = [
  "engineMs", "queueMs", "preparedMs", "firstAttemptMs", "firstSignalMs", "firstTextMs",
  "calls", "attempts", "retries", "fallbacks", "retryWaitMs", "summaries", "compactionMs",
  "contextWindow", "contextEstimatedTokens", "contextOmittedDetails", "contextOmittedMessages",
  "contextInputLimit", "contextSystemTokens", "contextToolsTokens", "contextMessageTokens",
  "contextProjectedAssistantMessages", "contextCompactions", "contextRejections",
  "contextPolicyBlocks", "contextMemoryBlocks", "contextMemoryOmitted", "contextSkillBodies", "contextSkillDeferred", "contextSkillIndexesOmitted",
  "plans", "planMs", "relayPrepareMs", "relayFirstMs", "relayAttempts"
] as const;
type Metrics = Partial<Record<typeof fields[number] | "acceptedMs" | "bridgeMs" | "commitMs" | "frameMs" | "totalMs", number>>;
type Status = "cancelled" | "error" | "done" | "waiting";
export type TimingRow = Metrics & { kind: "chat" | "group" | "task"; status: Status };
let samples: readonly TimingRow[] = [];
let epoch = 0;
const listeners = new Set<() => void>();
function publish(next: readonly TimingRow[]) {
  samples = next;
  for (const subscriber of listeners) subscriber();
}
export const replyTimings = {
  subscribe(fn: () => void) { listeners.add(fn); return () => { listeners.delete(fn); }; },
  getSnapshot: () => samples,
  clear() { epoch++; publish([]); }
};
function sanitized(value: unknown): Metrics {
  const metrics: Metrics = {};
  if (value && typeof value === "object") {
    for (const key of fields) {
      const n = (value as Record<string, unknown>)[key];
      if (typeof n === "number" && Number.isSafeInteger(n) && n >= 0) metrics[key] = n;
    }
  }
  return metrics;
}
function save(row: TimingRow) {
  publish([row, ...samples.slice(0, 19)]);
}
/** Only consume the dedicated local-only event. An unrelated task event can include sensitive fields. */
export function recordEngineTiming(event: Record<string, unknown>) {
  if (event.type !== "inference.timing" || (event.kind !== "group" && event.kind !== "task")) return;
  if (event.status !== "done" && event.status !== "cancelled" && event.status !== "error" && event.status !== "waiting") return;
  const metrics = sanitized(event.timing);
  if (metrics.engineMs !== undefined) save({ ...metrics, kind: event.kind, status: event.status });
}

const bodyRef = Symbol("reply-commit");
type Measured = { [bodyRef]?: (node: HTMLDivElement | null) => void };
export const getReplyTimingRef = (message: object) => (message as Measured)[bodyRef];

export function startReplyTiming(now = () => performance.now()) {
  const generation = epoch;
  const start = now();
  const elapsed = () => Math.max(0, Math.round(now() - start));
  const metrics: Metrics = {};
  let saved: TimingRow | undefined;
  function update() {
    if (!saved || generation !== epoch) return;
    const prev = saved;
    if (!samples.includes(prev)) return;
    const updated = { ...prev, ...metrics };
    saved = updated;
    publish(samples.map(row => row === prev ? updated : row));
  }
  function committed(node: HTMLDivElement | null) {
    if (!node || generation !== epoch || metrics.commitMs !== undefined) return;
    metrics.commitMs = elapsed();
    update();
    // At best a visible frame opportunity, NOT a compositor/pixel timestamp.
    // Don't count hidden, scrolled-away or unmounted replies.
    if (document.visibilityState !== "visible" || typeof requestAnimationFrame !== "function") return;
    requestAnimationFrame(() => {
      if (!node.isConnected || document.visibilityState !== "visible" || generation !== epoch) return;
      const rect = node.getBoundingClientRect();
      if (!rect.width || !rect.height || rect.bottom <= 0 || rect.right <= 0 ||
          rect.top >= window.innerHeight || rect.left >= window.innerWidth) return;
      metrics.frameMs = elapsed();
      update();
    });
  }
  return {
    binding: { [bodyRef]: committed },
    accepted() { metrics.acceptedMs ??= elapsed(); update(); },
    received() { metrics.bridgeMs ??= elapsed(); },
    finish(status: Status, engine?: unknown) {
      if (generation !== epoch || saved) return;
      saved = { ...sanitized(engine), ...metrics, kind: "chat", status, totalMs: elapsed() };
      save(saved);
    }
  };
}

if (typeof window !== "undefined") window.addEventListener("myagent:cloud-changed", replyTimings.clear);
