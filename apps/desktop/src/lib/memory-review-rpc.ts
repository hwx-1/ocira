import { daemonRpc, RpcError } from "./daemon-rpc";
import { type ReplacementTarget, validReplacementTarget } from "./memory-manager";
import { memoryConflictRefs, memorySources } from "./memory-evidence";
import { LEGACY_APPROVAL_LIMIT, MemoryTextSchema, formatMemorySummaryInsight, isMemorySummaryInsight, isSingleSourceInsight, MEMORY_SUMMARY_CHECKS,
  type MemoryCandidate, type MemorySummaryStatus } from "@myagent/protocol-sdk";
export type { MemoryCandidate, MemorySummaryStatus } from "@myagent/protocol-sdk";

export type ThreadMemoryTarget = { kind: "task" | "chat"; id: string };
export type ThreadMemory = ThreadMemoryTarget & {
  read: boolean;
  contribute: boolean;
  contributionMode: "candidate" | "explicit";
  effectiveRead: boolean;
  effectiveContribute: boolean;
  summarize?: boolean;
  summaryProjectEnabled?: boolean;
};
export type ThreadMemoryPatch = Partial<Pick<ThreadMemory, "read" | "contribute" | "summarize">>;

function object(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}
const positiveInt = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 1;
export const memoryTextValid = (text: string) => MemoryTextSchema.safeParse(text).success;
export function isMemoryMethodUnsupported(error: unknown): boolean {
  // Native transport forwards the message, not the numeric JSON-RPC code.
  return error instanceof Error && ((error instanceof RpcError && error.code === -32601) || /^(?:method not found|未知方法)(?:$|[:：])/iu.test(error.message));
}

export async function listMemoryCandidates(sessionId?: string): Promise<MemoryCandidate[]> {
  const result = sessionId ? await daemonRpc.request<unknown>("memory.candidates.list", { sessionId })
    : await daemonRpc.request<unknown>("memory.candidates.list");
  if (!Array.isArray(result)) throw new Error("Invalid memory review response");
  return result.flatMap<MemoryCandidate>((row) => {
    const { id, revision, scope, projectPath, content, sourceTaskId, sourceRound, evidence, createdAt } = object(row);
    const { kind, check, sources, insight, conflicts } = object(evidence);
    if (scope !== "project" || typeof id !== "string" || !id || !positiveInt(revision) ||
        typeof projectPath !== "string" || !projectPath || typeof content !== "string" || !memoryTextValid(content) ||
        !positiveInt(createdAt)) return [];
    const targets = memoryConflictRefs(conflicts);
    if (!targets || (targets.length && (kind !== "session-summary" || !isMemorySummaryInsight(insight) || insight.kind === "verification"))) return [];
    if (kind === "session-summary") {
      const refs = memorySources(sources);
      if (!refs.length || (refs.length === 1 && !isSingleSourceInsight(insight)) || !/^mems_[a-f0-9-]{36}$/u.test(id)) return [];
      // A legacy summary without insight is a preference. Never silently downgrade
      // malformed evidence to one, or accept a free-text body in its place.
      if (insight === undefined) return [{ id, revision, scope, projectPath, content, evidence: { kind, sources: refs }, createdAt }];
      if (!isMemorySummaryInsight(insight) || content !== formatMemorySummaryInsight(insight) ||
          (insight.kind === "verification" && refs.some(ref => ref.kind !== "task"))) return [];
      return [{ id, revision, scope, projectPath, content, evidence: {
        kind, sources: refs, insight, ...(targets.length && { conflicts: targets })
      }, createdAt }];
    }
    if (typeof sourceTaskId !== "string" || !/^task_[a-z0-9_\-]+$/iu.test(sourceTaskId) || !positiveInt(sourceRound) ||
        kind !== "verification-command" || typeof check !== "string" || !Object.hasOwn(MEMORY_SUMMARY_CHECKS, check)) return [];
    // Reconstruct, never retain unrecognized fields such as source text or Bot metadata.
    return [{ id, revision, scope, projectPath, content, sourceTaskId, sourceRound, evidence: { kind, check }, createdAt }];
  });
}

export async function decideMemoryCandidate(candidate: MemoryCandidate, decision: { content: string; replacement?: ReplacementTarget } | "reject", sessionId?: string) {
  const params = { candidateId: candidate.id, expectedRevision: candidate.revision };
  if (decision === "reject") {
    const result = sessionId ? await daemonRpc.request<{ rejected: boolean }>("memory.v2.review",
      { ...params, sessionId, requestId: crypto.randomUUID(), action: "reject" })
      : await daemonRpc.request<{ rejected: boolean }>("memory.candidates.reject", params);
    return result?.rejected === true;
  }
  const { replacement } = decision;
  if (!memoryTextValid(decision.content) || (replacement !== undefined && !validReplacementTarget(replacement))) return false;
  const content = decision.content.trim();
  const approval = { ...params, content, ...(replacement && { supersedesId: replacement.id, supersedesUpdatedAt: replacement.updatedAt }) };
  // A V1 client can only accept an exact, complete suggestion. An edited
  // draft must never be retried as an unedited or shortened V1 approval.
  if (!sessionId && (content !== candidate.content || candidate.content.length > LEGACY_APPROVAL_LIMIT)) return false;
  const result = await daemonRpc.request<{ id: string; scope: string; projectPath: string }>(
    sessionId ? "memory.v2.review" : "memory.candidates.approve",
    sessionId ? { ...approval, sessionId, requestId: crypto.randomUUID(), action: "approve" } : approval);
  return Boolean(result?.id) && result.id !== replacement?.id && result.scope === "project" && result.projectPath === candidate.projectPath;
}

async function requestThreadMemory(target: ThreadMemoryTarget, patch?: ThreadMemoryPatch): Promise<ThreadMemory> {
  const { kind, id } = target;
  const result = object(await daemonRpc.request(patch ? "memory.thread.update" : "memory.thread.get",
    patch ? { kind, id, ...patch } : { kind, id }));
  const { read, contribute, contributionMode, effectiveRead, effectiveContribute } = result;
  if (result.kind !== kind || result.id !== id || typeof read !== "boolean" || typeof contribute !== "boolean" ||
      (contributionMode !== "candidate" && contributionMode !== "explicit") || typeof effectiveRead !== "boolean" || typeof effectiveContribute !== "boolean") {
    throw new Error("Invalid memory controls response");
  }
  const { summarize, summaryProjectEnabled } = result;
  if (patch?.summarize !== undefined && summarize !== patch.summarize) throw new Error("Unconfirmed summary consent");
  return { kind, id, read, contribute, contributionMode, effectiveRead, effectiveContribute,
    ...(typeof summarize === "boolean" && typeof summaryProjectEnabled === "boolean" ? { summarize, summaryProjectEnabled } : {}) };
}
export const readThreadMemory = (target: ThreadMemoryTarget) => requestThreadMemory(target);
export const updateThreadMemory = (target: ThreadMemoryTarget, patch: ThreadMemoryPatch) => requestThreadMemory(target, patch);

export async function requestMemorySummaries(projectPath: string, command: "get" | "run" | boolean = "get"): Promise<MemorySummaryStatus> {
  const result = object(await daemonRpc.request(typeof command === "boolean" ? "memory.summaries.set" : "memory.summaries." + command,
    typeof command === "boolean" ? { projectPath, enabled: command } : { projectPath }));
  const { enabled, memoryEnabled, optedIn, idle, lastScan, pending } = result;
  const count = (n: unknown): n is number => n === 0 || positiveInt(n);
  if (result.projectPath !== projectPath || typeof enabled !== "boolean" || typeof memoryEnabled !== "boolean"
    || typeof command === "boolean" && command !== enabled || !count(optedIn) || !count(idle) || idle > optedIn
    || !count(pending) || lastScan !== null && !positiveInt(lastScan)) throw new Error("Invalid memory summary response");
  return { projectPath, enabled, memoryEnabled, optedIn, idle, lastScan, pending };
}
