export type ExecutionFilter = "all" | "active" | "approval" | "completed" | "failed";

export function matchesExecutionNode(
  node: { status: string; round: number; title: string; agentName: string; nodeId: string; latestPhase: string },
  filter: ExecutionFilter,
  round: number | null,
  query: string
): boolean {
  if (round !== null && round !== node.round) return false;
  if (filter === "active" && !["running", "pending", "waiting_approval"].includes(node.status)) return false;
  if (filter === "approval" && node.status !== "waiting_approval") return false;
  if ((filter === "failed" || filter === "completed") && node.status !== filter) return false;
  const haystack = [node.title, node.agentName, node.nodeId, node.latestPhase].join(" ").toLocaleLowerCase();
  return query.trim().toLocaleLowerCase().split(/\s+/).every((term) => haystack.includes(term));
}

export const clampGraphZoom = (value: number) => Math.max(0.4, Math.min(1.6, Math.round(value * 100) / 100));
