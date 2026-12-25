import { randomUUID } from "node:crypto";
import os from "node:os";
import path from "node:path";
import type { ThreadMemoryPolicy, ThreadMemoryTarget } from "@myagent/protocol-sdk";
import {
  MAX_THREADS,
  MAX_TURNS,
  unavailable,
  type Scope,
  type Project,
  type Turn,
  type Source,
  projectSelect,
  sourceSelect,
  args,
  scope,
  type SummaryContext
} from "./contracts.js";

export function getScope(ctx: SummaryContext, projectPath: string): Scope {
  if (!path.isAbsolute(projectPath) || path.resolve(projectPath) !== projectPath || projectPath.includes("\0")
    || path.parse(projectPath).root === projectPath || projectPath === path.resolve(os.homedir())) throw unavailable();
  const project = ctx.storage.getProject(projectPath);
  if (!project) throw unavailable();
  return { owner: ctx.host.owner(), projectPath, born: project.createdAt };
}

export function findProject(ctx: SummaryContext, p: Scope): Project | undefined {
  return ctx.storage.db.prepare(projectSelect + " WHERE " + scope).get(...args(p)) as Project | undefined;
}

export function findSource(ctx: SummaryContext, target: ThreadMemoryTarget): Source | undefined {
  return ctx.storage.db.prepare(sourceSelect + " WHERE kind=? AND id=? AND owner=?")
    .get(target.kind, target.id, ctx.host.owner()) as Source | undefined;
}

export function resolveThread(ctx: SummaryContext, target: ThreadMemoryTarget) {
  if (target.kind === "chat") {
    const chat = ctx.storage.getChatSession(target.id);
    if (!chat || chat.groupId || chat.botId || chat.archivedAt || !chat.projectPath || !ctx.host.canRead(target, chat.createdAt)) return;
    return { projectPath: chat.projectPath, updatedAt: chat.updatedAt, createdAt: chat.createdAt };
  }
  const task = ctx.storage.getTask(target.id);
  if (!task || task.status !== "completed" || task.groupId || task.botId || task.archivedAt || task.parentTaskId
    || task.workerId || task.claimedBy || task.untrustedEvent || (task.extraRootsJson && task.extraRootsJson !== "[]")
    || (task.attachmentIdsJson && task.attachmentIdsJson !== "[]") || !ctx.host.canRead(target, task.createdAt)) return;
  return { projectPath: task.workspacePath, updatedAt: task.updatedAt, createdAt: task.createdAt, round: task.round };
}

/** Called only after a successful, single owner-authored local text turn.
 * Metadata alone cannot authorize a scan. Never adopt another owner's row. */
export function attestTurn(ctx: SummaryContext, target: ThreadMemoryTarget, owner: string, turn: number, proof: string, completedAt = ctx.now()) {
  if (owner !== ctx.host.owner() || !Number.isSafeInteger(turn) || turn < 1 || !proof || !ctx.host.enabled()) return;
  const thread = resolveThread(ctx, target);
  if (!thread || !ctx.storage.getProject(thread.projectPath)) return;
  const p = getScope(ctx, thread.projectPath);
  if (p.born > thread.createdAt) return;
  const prior = findSource(ctx, target);
  if (prior && (prior.projectPath !== p.projectPath || prior.born !== p.born)) return;
  const turns: Turn[] = prior ? JSON.parse(prior.turns) : [];
  const next = [...turns.filter(t => t.turn < turn), { turn, proof, completedAt }].slice(-MAX_TURNS);
  ctx.storage.db.prepare(`INSERT INTO memory_summary_sources(owner,path,born,kind,id,turns,touched,nonce)
    VALUES (?,?,?,?,?,?,?,?) ON CONFLICT(kind,id) DO UPDATE SET turns=excluded.turns,touched=excluded.touched,nonce=excluded.nonce
    WHERE owner=excluded.owner AND path=excluded.path AND born=excluded.born`)
    .run(...args(p), target.kind, target.id, JSON.stringify(next), completedAt, randomUUID());
}

/** Upgrade path: only an existing proposal with a local owner binding proves
 * a legacy task turn came from stdio. A bare transcript is not provenance. */
export function attestLegacy(ctx: SummaryContext, target: ThreadMemoryTarget) {
  if (target.kind !== "task" || !ctx.host.enabled()) return;
  const row = ctx.storage.db.prepare(`SELECT c.source_round AS turn, c.source_attempt_id AS proof, c.created_at AS completedAt
    FROM memory_candidates c JOIN tasks t ON t.id=c.source_task_id AND t.round=c.source_round AND t.workspace_path=c.project_path
    JOIN projects p ON p.path=c.project_path AND p.created_at=c.project_created_at
    JOIN task_checkpoints k ON k.task_id=t.id AND k.attempt_id=c.source_attempt_id AND k.round=t.round
    WHERE c.owner=? AND c.source_task_id=? AND c.state='pending' LIMIT 1`)
    .get(ctx.host.owner(), target.id) as Turn | undefined;
  if (row) attestTurn(ctx, target, ctx.host.owner(), row.turn, row.proof, row.completedAt);
}

export function threadPolicy(ctx: SummaryContext, state: ThreadMemoryPolicy, change?: boolean): ThreadMemoryPolicy {
  if (!findSource(ctx, state)) attestLegacy(ctx, state);
  const source = findSource(ctx, state);
  if (!source) {
    if (change) throw unavailable();
    return state;
  }
  const project = findProject(ctx, source);
  if (change && (!ctx.host.enabled() || !state.read || !state.contribute || !project)) throw unavailable();
  const next = state.read && state.contribute && (change ?? Boolean(source.enabled));
  if (next !== Boolean(source.enabled)) {
    if (next && optedSources(ctx, source).length >= MAX_THREADS) throw new Error("此项目已达 24 个会话，请先移除其他来源");
    ctx.storage.db.prepare("UPDATE memory_summary_sources SET enabled=?,nonce=? WHERE owner=? AND kind=? AND id=?")
      .run(Number(next), randomUUID(), source.owner, source.kind, source.id);
  }
  return { ...state, summarize: next, summaryProjectEnabled: Boolean(project) };
}

export function optedSources(ctx: SummaryContext, p: Scope) {
  return ctx.storage.db.prepare(sourceSelect + " WHERE " + scope + " AND enabled=1 ORDER BY touched DESC, kind, id LIMIT ?")
    .all(...args(p), MAX_THREADS) as Source[];
}
