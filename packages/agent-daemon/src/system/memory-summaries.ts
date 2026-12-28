import { randomUUID } from "node:crypto";
import type { MemorySummaryStatus, ThreadMemoryPolicy, ThreadMemoryTarget } from "@myagent/protocol-sdk";
import {
  PERIOD,
  CHECK,
  unavailable,
  type Project,
  type Host,
  projectSelect,
  args,
  scope,
  type SummaryStore,
  type SummaryContext
} from "../memory/summary/contracts.js";
import { initializeSummaries } from "../memory/summary/schema.js";
import { getScope, findProject, attestTurn, threadPolicy, optedSources } from "../memory/summary/consent.js";
import { isEligible, captureSnapshot } from "../memory/summary/eligibility.js";
import { synthesize } from "../memory/summary/evidence.js";
import { reconcileReviews, listCandidates, decideCandidate } from "../memory/summary/reviews.js";

/** Desktop only. Turn attestations contain opaque row ids and timestamps, never
 * text. Consent is distinct from automatic 'remember:' and verified recipes.
 * The classifier and its immutable public vocabulary have no provider or tools. */
export class MemorySummaries {
  private timer?: NodeJS.Timeout;
  private readonly context: SummaryContext;
  private running = false;

  constructor(storage: SummaryStore, host: Host) {
    this.context = { storage, host, epoch: 0, now: host.now ?? Date.now };
    initializeSummaries(storage);
  }

  attest(target: ThreadMemoryTarget, owner: string, turn: number, proof: string, completedAt?: number) {
    return attestTurn(this.context, target, owner, turn, proof, completedAt);
  }

  policy(state: ThreadMemoryPolicy, change?: boolean): ThreadMemoryPolicy {
    return threadPolicy(this.context, state, change);
  }

  set(projectPath: string, enabled: boolean) {
    const p = getScope(this.context, projectPath);
    const db = this.context.storage.db;
    db.transaction(() => {
      if (enabled) {
        if (!this.context.host.enabled()) throw unavailable();
        db.prepare("INSERT OR IGNORE INTO memory_summary_projects(owner,path,born,token) VALUES(?,?,?,?)").run(...args(p), randomUUID());
      } else {
        db.prepare("DELETE FROM memory_summary_projects WHERE " + scope).run(...args(p));
        db.prepare("UPDATE memory_summary_sources SET enabled=0, nonce=hex(randomblob(16)) WHERE " + scope + " AND enabled=1").run(...args(p));
        db.prepare("DELETE FROM memory_summary_reviews WHERE " + scope + " AND pending=1").run(...args(p));
      }
    }).immediate();
    this.context.host.notify();
    return this.status(projectPath);
  }

  status(projectPath: string): MemorySummaryStatus {
    const p = getScope(this.context, projectPath);
    const project = findProject(this.context, p);
    const sources = optedSources(this.context, p);
    const memoryEnabled = this.context.host.enabled();
    const idle = memoryEnabled && project ? sources.filter(source => isEligible(this.context, source)).length : 0;
    const pending = memoryEnabled && project ? listCandidates(this.context, projectPath).length : 0;
    return { projectPath, enabled: Boolean(project), memoryEnabled, optedIn: sources.length,
      idle, lastScan: project?.lastScan ?? null, pending };
  }

  start() {
    if (this.timer) return;
    this.timer = setInterval(() => {
      void this.run().catch(() => console.warn("[Memory] Background summary unavailable"));
    }, CHECK);
    this.timer.unref();
  }

  invalidate() { ++this.context.epoch; }

  stop() {
    this.invalidate();
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }

  async run(projectPath?: string) {
    if (this.running || !this.context.host.enabled() || this.context.host.busy()) {
      if (projectPath) throw new Error("请在已开启记忆且对话空闲时重试");
      return;
    }
    const db = this.context.storage.db;
    const project = projectPath !== undefined ? findProject(this.context, getScope(this.context, projectPath))
      : db.prepare(projectSelect + " WHERE owner=? AND (last_scan IS NULL OR last_scan<=?) ORDER BY COALESCE(last_scan,0),path LIMIT 1")
        .get(this.context.host.owner(), this.context.now() - PERIOD) as Project | undefined;
    if (!project) {
      if (projectPath) throw unavailable();
      return;
    }
    this.running = true;
    try {
      const captured = captureSnapshot(this.context, project);
      // Yield before the bounded local pass. Re-resolve ownership, settings,
      // project registration, source consent and idleness in the write lock.
      await new Promise<void>(resolve => setImmediate(resolve));
      const changed = db.transaction(() => {
        if (!this.context.host.enabled() || this.context.host.busy() || project.owner !== this.context.host.owner()) return;
        const latest = findProject(this.context, getScope(this.context, project.projectPath));
        if (!latest) return;
        const fresh = captureSnapshot(this.context, latest);
        if (fresh.key !== captured.key) return;
        const extracts = synthesize(this.context, fresh.sources);
        const staged = reconcileReviews(this.context, latest, extracts);
        db.prepare("UPDATE memory_summary_projects SET last_scan=? WHERE " + scope).run(this.context.now(), ...args(latest));
        return staged;
      }).immediate();
      if (changed === undefined && projectPath) throw unavailable();
      if (changed) this.context.host.notify();
      if (projectPath) return this.status(projectPath);
    } finally { this.running = false; }
  }

  list(projectPath?: string, candidateId?: string) {
    return listCandidates(this.context, projectPath, candidateId);
  }

  decide(id: string, revision: number, edited?: string, replaces?: { id: string; updatedAt: number }, legacy = false) {
    return decideCandidate(this.context, id, revision, edited, replaces, legacy);
  }
}
