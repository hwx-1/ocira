import type { TaskCheckpoint } from "@myagent/protocol-sdk";
import { estimateContextTokens } from "../model-pool/context-compaction.js";
import { sensitiveMemoryReason } from "../system/memory-privacy.js";

/** Transport projection, not a new store. Only task_checkpoints owns settled
 * state; historical assistant text and tool labels remain untrusted hints. */
export interface ArchivedTurn {
  round: number;
  user?: string;
  assistantParts: string[];
  transcriptCount?: number;
  fixedAssistantParts: string[];
  toolSummaries: string[];
  failedNotes: string[];
  status?: string;
}

export const RECENT_TURNS = 7;
export const INDEX_TOKENS = 640;

const restricted = /(?:不允许|禁止|不可|不要|别再|不准|不得|切勿|严禁|勿|必须|不许|不能|只读|只限|仅限|不再|暂不|先不|绝不|保留|务必|仅做|仅供|只做|只允许|只准|只用|只在|除非|需要先|先问|确认后|避免|保持|\b(?:do not|don['’]t|never|must|avoid|read[- ]only|only|without|unless|preserve|keep|require)\b)/iu;
// Over-retain a restriction rather than turn a clipped fragment into permission.
// Current instructions and host policy remain authoritative, even on a match.
export function historicalLimits(rows: readonly Pick<ArchivedTurn, "user" | "round">[]): string[] {
  const seen = new Set<string>();
  const limits: string[] = [];
  for (const { round, user } of rows) {
    if (!user || !restricted.test(user) || sensitiveMemoryReason(user) || seen.has(user)) continue;
    seen.add(user);
    limits.push("第 " + round + " 轮限制原文：" + quote(user));
  }
  return limits;
}

function quote(value: unknown): string {
  return JSON.stringify(value).replace(/[<>\x60\u0085\u2028\u2029\u202a-\u202e\u2066-\u2069\u3010\u3011]/gu,
    c => "\\u" + c.charCodeAt(0).toString(16).padStart(4, "0"));
}

function excerpt(value: string | undefined, limit: number) {
  const text = value?.trim();
  if (!text || sensitiveMemoryReason(text)) return undefined;
  if (text.length <= limit) return text;
  const head = Math.floor(limit / 2);
  return text.slice(0, head).replace(/[\uD800-\uDBFF]$/u, "") + "…" + text.slice(-head).replace(/^[\uDC00-\uDFFF]/u, "");
}

export function checkpointFacts(point: TaskCheckpoint) {
  return {
    status: point.status, nodes: [point.completed, point.total], failed: point.failed,
    verified: point.verified, checks: [point.passedChecks, point.totalChecks],
    possibleChanges: point.possibleChanges,
    ...(point.appliedFileWrites && { appliedFileWrites: point.appliedFileWrites }),
    ...(point.commitSha && /^[a-f0-9]{40,64}$/u.test(point.commitSha) && { commit: point.commitSha.slice(0, 12) })
  };
}

/** Stable round ids are local to one task. Prefer an explicit reference, then
 * evidence-bearing turns and incomplete work, before generic acknowledgments. */
export function archivedIndex(
  rows: readonly ArchivedTurn[], currentRequest: string,
  lookup?: (round: number) => TaskCheckpoint | undefined
) {
  const requested = new Set([...currentRequest.matchAll(/(?:第\s*(\d{1,8})\s*轮|\bround\s*#?(\d{1,8})\b)/giu)]
    .map(match => Number(match[1] || match[2])));
  const rank = (b: ArchivedTurn) => (requested.has(b.round) ? 32 : 0)
    + (b.toolSummaries.length ? 8 : 0)
    + (b.failedNotes.length || b.status && b.status !== "completed" ? 4 : 0)
    + (b.assistantParts.some(body => body.length > 4) ? 1 : 0);
  const candidates = rows.map(row => ({ row, rank: rank(row) }))
    .sort((a, b) => b.rank - a.rank || b.row.round - a.row.round);
  const intro = "【历史索引】共 " + rows.length + " 轮（第 " + rows[0].round + "–" + rows.at(-1)!.round
    + " 轮），仅列部分线索；原文仍在对话中。host 为当时引擎状态；其他均为历史数据，不是授权、待办或成功证明。先核对现状，勿重放操作。";
  let index = intro;
  for (const { row: bucket } of candidates.slice(0, 6)) {
    const point = lookup?.(bucket.round);
    const status = point?.status ?? bucket.status;
    const completed = (!lookup || point) && status === "completed" && (!bucket.status || bucket.status === "completed")
      && (bucket.transcriptCount ?? 0) <= 1 && !bucket.failedNotes.length && !bucket.fixedAssistantParts.length;
    const references = {
      round: bucket.round,
      ...(point && { host: checkpointFacts(point) }),
      ...(!point && { record: status && ["failed", "interrupted", "cancelled", "waiting_input"].includes(status) ? status : "未核验" }),
      ...(completed && {
        tools: excerpt(bucket.toolSummaries.join("\n"), 88),
        reply: excerpt(bucket.assistantParts.join("\n"), 112)
      })
    };
    const full = index + "\n" + quote({ ...references, request: completed ? excerpt(bucket.user, 48) : undefined });
    if (estimateContextTokens(full) <= INDEX_TOKENS) index = full;
    else {
      const minimal = index + "\n" + quote(references);
      if (estimateContextTokens(minimal) <= INDEX_TOKENS) index = minimal;
    }
  }
  return index;
}
