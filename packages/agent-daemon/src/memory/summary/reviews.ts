import { randomUUID } from "node:crypto";
import { memorySummaryFactText, type SummaryCandidate } from "@myagent/protocol-sdk";
import { LegacyApprovalError, reviewedText } from "../review.js";
import { recipeKey } from "../candidates.js";
import type { SummaryExtract as Extract } from "./synthesis.js";
import { unavailable, hash, type Scope, type Review, reviewSelect, args, scope, type SummaryContext } from "./contracts.js";
import { getScope, findProject } from "./consent.js";
import { captureSnapshot } from "./eligibility.js";
import { synthesize, isDuplicate } from "./evidence.js";

export function reconcileReviews(ctx: SummaryContext, p: Scope, extracts: Extract[]) {
  const db = ctx.storage.db;
  const rows = db.prepare(reviewSelect + " WHERE " + scope + " AND pending=1").all(...args(p)) as Review[];
  let changed = 0;
  for (const row of rows) {
    if (!extracts.some(e => e.content === row.content && row.sources === JSON.stringify(e.sources))) {
      changed += db.prepare("DELETE FROM memory_summary_reviews WHERE id=?").run(row.id).changes;
    }
  }
  const insert = db.prepare(`INSERT OR IGNORE INTO memory_summary_reviews(id,owner,path,born,fact_key,content,sources,created_at)
    VALUES (?,?,?,?,?,?,?,?)`);
  for (const { content, sources, insight } of extracts) {
    const identity = insight ? memorySummaryFactText(insight) : content;
    if (isDuplicate(ctx, p, content) || (identity !== content && isDuplicate(ctx, p, identity))) continue;
    changed += insert.run("mems_" + randomUUID(), ...args(p), hash(identity), content, JSON.stringify(sources), ctx.now()).changes;
  }
  return changed;
}

export function listCandidates(ctx: SummaryContext, projectPath?: string, candidateId?: string): SummaryCandidate[] {
  if (!ctx.host.enabled()) return [];
  const rows = ctx.storage.db.prepare(reviewSelect + ` WHERE owner=? AND pending=1
    AND (? IS NULL OR path=?) AND (? IS NULL OR id=?) ORDER BY created_at DESC,id LIMIT 100`)
    .all(ctx.host.owner(), projectPath ?? null, projectPath ?? null, candidateId ?? null, candidateId ?? null) as Review[];
  const live = new Map<string, Extract[]>();
  const peers = new Map<string, Map<string, Array<{ id: string; updatedAt: number }>>>();
  return rows.flatMap(row => {
    if (!live.has(row.projectPath)) {
      const project = findProject(ctx, getScope(ctx, row.projectPath));
      live.set(row.projectPath, project ? synthesize(ctx, captureSnapshot(ctx, project).sources) : []);
    }
    const found = live.get(row.projectPath)?.find(item => item.content === row.content && JSON.stringify(item.sources) === row.sources);
    if (!found) return [];
    let projects = peers.get(row.projectPath);
    if (!projects) peers.set(row.projectPath, projects = new Map());
    const fact = found.insight && memorySummaryFactText(found.insight);
    const conflicts = fact ? projects.get(fact) ?? ctx.storage.projectMemoryConflicts(row.projectPath, ctx.host.owner(), found.insight) : [];
    if (fact) projects.set(fact, conflicts);
    const revision = conflicts.length ? 2 + Number.parseInt(hash(JSON.stringify(conflicts)).slice(0, 12), 16) : 1;
    return [{ id: row.id, projectPath: row.projectPath, scope: "project" as const, createdAt: row.createdAt,
      revision, content: row.content, evidence: { kind: "session-summary" as const,
        sources: found.insight?.kind === "verification" ? found.sources : found.sources.map(({ verifiedRevision: _, ...source }) => source),
        ...(found.insight && { insight: found.insight }), ...(conflicts.length && { conflicts }) } }];
  });
}

export function decideCandidate(ctx: SummaryContext, id: string, revision: number, edited?: string, replaces?: { id: string; updatedAt: number }, legacy = false) {
  return ctx.storage.db.transaction(() => {
    const [item] = listCandidates(ctx, undefined, id);
    if (!item || item.revision !== revision) {
      if (legacy) throw new LegacyApprovalError("stale");
      throw unavailable();
    }
    const content = edited === undefined ? undefined : reviewedText(item.content, edited, legacy);
    if (content !== undefined) {
      if (isDuplicate(ctx, getScope(ctx, item.projectPath), content)) throw new Error("该项目中已有或已移除相同记忆");
    }
    // Keep only a scoped digest to prevent re-suggesting a dismissed fact.
    const result = ctx.storage.db.prepare(`UPDATE memory_summary_reviews SET content='',sources='[]',pending=0,approved=?
      WHERE id=? AND owner=? AND pending=1`).run(Number(content === item.content), id, ctx.host.owner());
    if (!result.changes) throw unavailable();
    const insight = item.evidence.insight;
    if (insight?.kind === "verification") {
      const p = getScope(ctx, item.projectPath);
      ctx.storage.db.prepare(`INSERT INTO memory_candidates
        (id,owner,project_path,project_created_at,recipe,state,content,created_at) VALUES (?,?,?,?,?,?,'',?)
        ON CONFLICT(owner,project_path,project_created_at,recipe) DO UPDATE SET
          state=excluded.state,revision=revision+1,content='',source_task_id=NULL,source_round=NULL,source_attempt_id=NULL
          WHERE state='pending'`)
        .run("memc_" + randomUUID(), ...args(p), recipeKey(insight.check), content ? "approved" : "rejected", ctx.now());
    }
    if (!content) return { rejected: true as const };
    const saved = ctx.storage.addMemory({ id: "mem_" + randomUUID(), scope: "project", projectPath: item.projectPath, content });
    return ctx.storage.attachProjectMemoryProvenance(saved.id, ctx.host.owner(), {
      edited: content !== item.content,
      // A completed turn can have both a decision and a check. Only the
      // matched verified recipe can claim the reference is a tested commit.
      sources: content === item.content && insight?.kind === "verification" ? item.evidence.sources
        : item.evidence.sources.map(({ verifiedRevision: _, ...source }) => source),
      ...(content === item.content && insight?.kind === "verification" && { historicalCheck: insight.check })
    }, replaces, insight);
  }).immediate();
}
