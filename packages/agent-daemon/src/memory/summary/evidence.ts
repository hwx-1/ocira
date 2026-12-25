import { memorySummaryFactText } from "@myagent/protocol-sdk";
import { checkedCommitSha, recipeKey, singleCheckContent } from "../candidates.js";
import { summarizeProjectEvidence, type SummaryExtract as Extract, type SummaryTurn } from "./synthesis.js";
import { MIN_IDLE, MAX_AGE, MAX_TURNS, hash, type Scope, type Turn, type Source, args, type SummaryContext } from "./contracts.js";

/** Only load a bounded owner message and structured host check ledger. Do not fetch assistant content, work
 * logs, instructions, tool results, attachments, or unrelated history. */
export function turnEvidence(ctx: SummaryContext, source: Source, turn: Turn): SummaryTurn | undefined {
  if (turn.completedAt < ctx.now() - MAX_AGE || turn.completedAt > ctx.now() - MIN_IDLE) return;
  const row = source.kind === "chat"
    ? ctx.storage.db.prepare(`SELECT u.content FROM chat_messages u JOIN chat_messages a ON a.session_id=u.session_id
        WHERE u.session_id=? AND u.id=? AND a.id=? AND a.id>u.id AND u.role='user' AND a.role='assistant'
        AND u.named_agent_owner IS NULL AND a.named_agent_owner IS NULL AND u.task_id IS NULL AND a.task_id IS NULL
        AND u.images IS NULL AND u.attachment_ids IS NULL AND u.artifact_ids IS NULL
        AND a.images IS NULL AND a.attachment_ids IS NULL AND a.artifact_ids IS NULL
        AND length(CAST(u.content AS BLOB)) BETWEEN 1 AND 1040
        AND NOT EXISTS (SELECT 1 FROM chat_messages WHERE session_id=u.session_id AND id>u.id AND id<a.id)`)
      .get(source.id, turn.turn, turn.proof)
    : ctx.storage.db.prepare(`SELECT u.content,
        CASE WHEN length(CAST(a.receipt_json AS BLOB))<=131072 AND json_valid(a.receipt_json)
          THEN CASE WHEN json_type(a.receipt_json,'$.checks')='array'
            THEN json_extract(a.receipt_json,'$.checks') END END AS checks,
        CASE WHEN length(CAST(a.receipt_json AS BLOB))<=131072 AND json_valid(a.receipt_json)
          THEN json_object('status',json_extract(a.receipt_json,'$.status'),'evidence',json_extract(a.receipt_json,'$.evidence'),
            'checkedCommit',json(CASE WHEN json_type(a.receipt_json,'$.checkedCommit')='true' THEN 'true' ELSE 'false' END), 'delivery',json_extract(a.receipt_json,'$.delivery'),
            'commitSha',json_extract(a.receipt_json,'$.commitSha')) END AS revisionProof
        FROM task_transcript u
        JOIN task_attempts a ON a.task_id=u.task_id AND a.round=u.round
        JOIN task_checkpoints c ON c.attempt_id=a.id AND c.task_id=a.task_id AND c.round=a.round
        JOIN task_rounds r ON r.task_id=a.task_id AND r.round=a.round
        WHERE u.task_id=? AND u.round=? AND a.id=? AND u.role='user' AND u.tool_summary IS NULL
        AND length(CAST(u.content AS BLOB)) BETWEEN 1 AND 1040
        AND a.status='completed' AND a.instruction_id IS NULL AND a.receipt_seq IS NOT NULL
        AND CASE WHEN length(CAST(a.receipt_json AS BLOB))>131072 THEN 0 WHEN json_valid(a.receipt_json)
          THEN json_extract(a.receipt_json,'$.status')='completed' AND json_extract(a.receipt_json,'$.evidence')='executor' END
        AND CASE WHEN length(CAST(r.execution AS BLOB))>32768 THEN 0 WHEN json_valid(r.execution)
          THEN json_extract(r.execution,'$.rawPrompt')=u.content AND json_extract(r.execution,'$.attachmentIds')='[]'
            AND json_extract(r.execution,'$.disableDocumentOutput')=0 END
        LIMIT 1`).get(source.id, turn.turn, turn.proof);
  if (!row) return;
  const { content, checks, revisionProof } = row as Pick<SummaryTurn, "content" | "checks"> & { revisionProof?: string | null };
  const verifiedRevision = checks && revisionProof ? checkedCommitSha(JSON.parse(revisionProof)) : undefined;
  return { content, checks, source: { kind: source.kind, id: source.id, turn: turn.turn, completedAt: turn.completedAt,
    ...(verifiedRevision && { verifiedRevision }) } };
}

export function synthesize(ctx: SummaryContext, sources: Source[]): Extract[] {
  if (!sources.length) return [];
  const turns: SummaryTurn[] = [];
  for (const source of sources) {
    for (const turn of (JSON.parse(source.turns) as Turn[]).slice(-MAX_TURNS)) {
      const evidence = turnEvidence(ctx, source, turn);
      if (evidence) turns.push(evidence);
    }
  }
  // Keep one-off task candidates and corroborated recipes in one decision
  // namespace. Rejecting/deleting either must never resurrect it via the other.
  const p = sources[0];
  const reviewed = ctx.storage.db.prepare(`SELECT 1 FROM memory_summary_reviews
    WHERE owner=? AND path=? AND born=? AND fact_key=? AND pending=0 AND approved=1`);
  const reviewedClaims = new Map<string, boolean>();
  return summarizeProjectEvidence(turns, insight => {
    const fact = memorySummaryFactText(insight);
    const result = reviewedClaims.get(fact) ?? (Boolean(reviewed.get(...args(p), hash(fact)))
      || ctx.storage.projectMemoryHasReviewedClaim(p.projectPath, p.owner, insight));
    reviewedClaims.set(fact, result);
    return result;
  }).filter(({ insight }) => {
    if (insight?.kind !== "verification") return true;
    return !isDuplicate(ctx, p, singleCheckContent(insight.check))
      && !ctx.storage.db.prepare(`SELECT 1 FROM memory_candidates WHERE owner=? AND project_path=?
         AND project_created_at=? AND recipe=? AND state!='pending'`).get(...args(p), recipeKey(insight.check));
  });
}

export function isDuplicate(ctx: SummaryContext, p: Scope, content: string) {
  const key = hash(content.normalize("NFC").trim().replace(/\s+/gu, " ").toLowerCase());
  return ctx.storage.db.prepare(`SELECT 1 FROM memories WHERE scope='project' AND project_path=? AND content_key=?
    UNION ALL SELECT 1 FROM memory_tombstones WHERE scope='project' AND scope_id=? AND content_key=? LIMIT 1`)
    .get(p.projectPath, key, p.projectPath, key);
}
