import { MIN_IDLE, MAX_AGE, type Project, type Turn, type Source, type SummaryContext } from "./contracts.js";
import { resolveThread, optedSources } from "./consent.js";

export function isEligible(ctx: SummaryContext, source: Source) {
  const thread = resolveThread(ctx, source);
  if (!thread || thread.projectPath !== source.projectPath || thread.createdAt < source.born
    || source.touched < ctx.now() - MAX_AGE || Math.max(thread.updatedAt, source.touched) > ctx.now() - MIN_IDLE) return false;
  const [table, key] = source.kind === "task" ? ["task_memory_policy", "task_id"] : ["chat_memory_policy", "session_id"];
  const active = ctx.storage.db.prepare("SELECT 1 FROM " + table + " WHERE " + key + "=? AND read_memory=1 AND COALESCE(contribute,?)=1")
    .get(source.id, source.kind === "chat" ? 1 : 0);
  if (!active) return false;
  const last = (JSON.parse(source.turns) as Turn[]).at(-1);
  if (!last || last.completedAt !== source.touched) return false;
  if (source.kind === "task") {
    const checkpoint = ctx.storage.db.prepare("SELECT attempt_id FROM task_checkpoints WHERE task_id=? AND round=?")
      .get(source.id, last.turn) as { attempt_id: string } | undefined;
    return thread.round === last.turn && checkpoint?.attempt_id === last.proof && !ctx.storage.countQueuedFollowUps(source.id);
  }
  const newest = ctx.storage.db.prepare("SELECT id FROM chat_messages WHERE session_id=? ORDER BY id DESC LIMIT 1")
    .get(source.id) as { id: number } | undefined;
  return String(newest?.id) === last.proof && !ctx.storage.db.prepare("SELECT 1 FROM named_agent_runs WHERE session_id=? LIMIT 1").get(source.id);
}

export function captureSnapshot(ctx: SummaryContext, p: Project) {
  const opted = optedSources(ctx, p);
  const sources = opted.filter(source => isEligible(ctx, source));
  const key = JSON.stringify([ctx.epoch, p.token, opted.map(s => s.nonce), sources.map(s => s.nonce)]);
  return { sources, key };
}
