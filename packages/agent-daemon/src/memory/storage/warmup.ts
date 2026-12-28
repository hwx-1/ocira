import type Database from "better-sqlite3";
import type { MemoryIdentity } from "./records.js";
import { canUseMemoryBot } from "./subject.js";
import { MemoryPolicyStore } from "./policy.js";

export type WarmStep = (() => boolean) & { dispose?: () => void };
export type DeferWarmup = (identity: MemoryIdentity, step: WarmStep) => void;

/** One short SQLite transaction per tick. Only routing state, scoped IDs
 * and statement handles survive yields. Release TEMP on every exit path. */
export class MemoryWarmup {
  private readonly jobs = new Map<string, { owner: string; botId: string | null; revision: number; step: WarmStep }>();
  private tick?: ReturnType<typeof setImmediate>;
  private failure?: { owner: string; revision: number };
  onChange?: () => void;
  private readonly policy: MemoryPolicyStore;

  constructor(private readonly db: Database.Database, private readonly owner: () => string | undefined) {
    this.policy = new MemoryPolicyStore(db);
  }

  private grant(owner: string) {
    if (this.owner() !== owner) return;
    const state = this.policy.current();
    if (state?.memoryEnabled && state.memorySemanticSearch) return state.revision;
  }

  status(owner: string) {
    const revision = this.grant(owner);
    if ([...this.jobs.values()].some(job => job.owner === owner && job.revision === revision)) return "building";
    if (this.failure?.owner === owner && this.failure.revision === revision) return "unavailable";
    return "local";
  }

  defer: DeferWarmup = (identity, step) => {
    const owner = identity.ownerId;
    const revision = this.grant(owner);
    if (revision === undefined) return;
    const key = JSON.stringify([owner, identity.scope, identity.scopeId]);
    const previous = this.jobs.get(key);
    if (previous?.revision === revision || (!previous && this.jobs.size >= 8)) return;
    previous?.step.dispose?.();
    const notify = !this.jobs.size;
    this.jobs.set(key, { owner, botId: identity.botId, revision, step });
    this.schedule();
    if (notify) this.onChange?.();
  };

  close() {
    if (this.tick) clearImmediate(this.tick);
    this.tick = undefined;
    for (const job of this.jobs.values()) job.step.dispose?.();
    this.jobs.clear();
    this.failure = undefined;
  }

  private schedule() {
    if (this.tick || !this.jobs.size) return;
    this.tick = setImmediate(() => {
      this.tick = undefined;
      const next = this.jobs.entries().next().value;
      if (!next) return;
      const [key, job] = next;
      this.jobs.delete(key);
      try {
        if (this.grant(job.owner) === job.revision && (!job.botId || canUseMemoryBot(this.db, job.botId, job.owner))) {
          if (!job.step()) this.jobs.set(key, job);
          else if (this.failure?.owner === job.owner && this.failure.revision === job.revision) this.failure = undefined;
        }
        if (!this.jobs.has(key)) job.step.dispose?.();
      } catch {
        // Incomplete partitions lack a published generation. A later
        // authorized query can recover them without a tight retry loop.
        try { job.step.dispose?.(); } catch { /* Connection close also releases TEMP. */ }
        this.failure = { owner: job.owner, revision: job.revision };
      }
      this.schedule();
      if (!this.jobs.size) this.onChange?.();
    });
    this.tick.unref?.();
  }
}
