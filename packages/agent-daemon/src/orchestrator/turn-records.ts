import type { TaskTranscriptEntry } from "../db/sqlite.js";

interface PastNode {
  round: number;
  title: string;
  status: string;
  output: string;
  failure?: string;
}

/** One projection for planner hints and role-separated executor history.
 * Queued or removed instructions are never user messages. Consumed steering
 * is stored alongside the original user message in transcript order. */
export function priorTurnRecords(
  original: string,
  rows: Array<{ event: Record<string, unknown> }>,
  round: number,
  transcript: TaskTranscriptEntry[]
) {
  const users = new Map<number, string>();
  if (round > 1) users.set(1, original);
  const nodes = new Map<string, PastNode>();
  const settled = new Map<number, string>();
  const failures = new Map<number, string>();
  const feedback: string[] = [];
  let active = 1;
  for (const { event: e } of rows) {
    if (e.type === "task.follow_up") {
      active = Number(e.round ?? active + 1);
      if (active >= round) break;
      users.set(active, String(e.prompt ?? ""));
    } else if ((e.type === "task.finished" || e.type === "task.round_settled") && typeof e.status === "string") {
      const id = typeof e.round === "number" ? e.round : active;
      if (id >= round) break;
      settled.set(id, e.status);
      failures.delete(id);
      if (e.status === "failed" && typeof e.error === "string" && e.error.trim()) failures.set(id, e.error.trim());
    } else if (e.type === "dag.node_update") {
      const id = String(e.nodeId ?? "");
      if (!id || /^(?:r\d+_)?(?:planner|summary|orchestrator-.*)$/.test(id)) continue;
      // The start marker can be outside the retained tail of a long task.
      const nodeRound = Number(/^r(\d+)_/.exec(id)?.[1] ?? active);
      if (nodeRound >= round) continue;
      const key = nodeRound + ":" + id;
      const node = nodes.get(key) ?? { round: nodeRound, title: id, status: "pending", output: "" };
      if (typeof e.title === "string" && e.title) node.title = e.title;
      if (typeof e.status === "string") node.status = e.status;
      if (typeof e.outputChunk === "string") {
        if (e.chunkKind !== "status") node.output += e.outputChunk;
        else if (e.status === "failed") node.failure = (node.failure ?? "") + e.outputChunk;
      }
      nodes.set(key, node);
    } else if ((e.type === "approval.resolved" || e.type === "plan.review_resolved") &&
      e.approved === false && typeof e.feedback === "string" && e.feedback.trim()) {
      feedback.push(e.feedback.trim());
    }
  }
  const recorded = new Set<number>();
  for (const entry of transcript) {
    if (entry.round >= round) continue;
    if (entry.role === "assistant") {
      if (entry.status && !settled.has(entry.round)) settled.set(entry.round, entry.status);
      continue;
    }
    const prior = recorded.has(entry.round) && users.get(entry.round);
    users.set(entry.round, prior ? prior + "\n" + entry.content : entry.content);
    recorded.add(entry.round);
  }
  const turns = [...users].sort(([a], [b]) => a - b).map(([round, user]) => ({ round, user }));
  return { turns, nodes, settled, failures, feedback };
}
