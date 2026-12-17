import { createHash, randomUUID } from "node:crypto";
import os from "node:os";
import path from "node:path";
import { memorySummaryFactText, type MemorySummaryStatus, type SummaryCandidate, type ThreadMemoryPolicy, type ThreadMemoryTarget } from "@myagent/protocol-sdk";
import type { DaemonDatabase } from "../db/sqlite.js";
import { assertNoSecretInMemory } from "./memory-privacy.js";
import { checkedCommitSha, recipeKey, singleCheckContent } from "./memory-candidates.js";
import { summarizeProjectEvidence, type SummaryExtract as Extract, type SummaryTurn } from "./memory-summary-evidence.js";

const MIN_IDLE = 15 * 60_000;
const MAX_AGE = 90 * 24 * 60 * 60_000;
const MAX_THREADS = 24;
const MAX_TURNS = 6;
const PERIOD = 5 * 60_000;
const CHECK = 30_000;
const unavailable = () => new Error("来源或权限已变化，请刷新后再试");
const hash = (s: string) => createHash("sha256").update(s).digest("hex");

type Scope = { owner: string; projectPath: string; born: number };
type Project = Scope & { token: string; lastScan: number | null };
type Turn = { turn: number; proof: string; completedAt: number };
type Source = Scope & ThreadMemoryTarget & { turns: string; enabled: number; touched: number; nonce: string };
type Review = { id: string; projectPath: string; content: string; sources: string; createdAt: number };
type Host = {
  owner: () => string;
  enabled: () => boolean;
  canRead: (target: ThreadMemoryTarget, createdAt: number) => boolean;
  busy: () => boolean;
  notify: () => void;
  now?: () => number;
};
const projectSelect = "SELECT owner, path AS projectPath, born, token, last_scan AS lastScan FROM memory_summary_projects";
const sourceSelect = "SELECT owner, path AS projectPath, born, kind, id, turns, enabled, touched, nonce FROM memory_summary_sources";
const reviewSelect = "SELECT id, path AS projectPath, content, sources, created_at AS createdAt FROM memory_summary_reviews";
const args = (p: Scope) => [p.owner, p.projectPath, p.born] as const;
const scope = "owner=? AND path=? AND born=?";

/** Desktop only. Turn attestations contain opaque row ids and timestamps, never
 * text. Consent is distinct from automatic 'remember:' and verified recipes.
 * The classifier and its immutable public vocabulary have no provider or tools. */
export class MemorySummaries {
  private timer?: NodeJS.Timeout;
  private epoch = 0;
  private running = false;
  private readonly now: () => number;

  constructor(private readonly storage: DaemonDatabase, private readonly host: Host) {
    this.now = host.now ?? Date.now;
    const db = storage.db;
    db.exec(`
      CREATE TABLE IF NOT EXISTS memory_summary_projects (
        owner TEXT NOT NULL, path TEXT NOT NULL, born INTEGER NOT NULL, token TEXT NOT NULL, last_scan INTEGER,
        PRIMARY KEY(owner,path,born)
      );
      CREATE TABLE IF NOT EXISTS memory_summary_sources (
        owner TEXT NOT NULL, path TEXT NOT NULL, born INTEGER NOT NULL, kind TEXT NOT NULL, id TEXT NOT NULL,
        turns TEXT NOT NULL, enabled INTEGER NOT NULL DEFAULT 0, touched INTEGER NOT NULL, nonce TEXT NOT NULL,
        PRIMARY KEY(kind,id)
      );
      CREATE INDEX IF NOT EXISTS idx_summary_opted ON memory_summary_sources(owner,path,born,enabled,touched);
      CREATE TABLE IF NOT EXISTS memory_summary_reviews (
        id TEXT PRIMARY KEY, owner TEXT NOT NULL, path TEXT NOT NULL, born INTEGER NOT NULL, fact_key TEXT NOT NULL,
        content TEXT NOT NULL, sources TEXT NOT NULL, created_at INTEGER NOT NULL, pending INTEGER NOT NULL DEFAULT 1,
        UNIQUE(owner,path,born,fact_key)
      );
      CREATE INDEX IF NOT EXISTS idx_summary_pending ON memory_summary_reviews(owner,pending,path,born);
      CREATE TRIGGER IF NOT EXISTS summary_drop_project AFTER DELETE ON projects BEGIN
        DELETE FROM memory_summary_projects WHERE path=OLD.path;
        DELETE FROM memory_summary_reviews WHERE path=OLD.path;
        DELETE FROM memory_summary_sources WHERE path=OLD.path;
      END;
      CREATE TRIGGER IF NOT EXISTS summary_revoke_source AFTER DELETE ON memory_summary_sources WHEN OLD.enabled=1 BEGIN
        DELETE FROM memory_summary_reviews WHERE owner=OLD.owner AND path=OLD.path AND pending=1;
      END;
      CREATE TRIGGER IF NOT EXISTS summary_change_source AFTER UPDATE ON memory_summary_sources WHEN OLD.enabled=1 OR NEW.enabled=1 BEGIN
        DELETE FROM memory_summary_reviews WHERE owner=OLD.owner AND path=OLD.path AND pending=1;
      END;
      CREATE TRIGGER IF NOT EXISTS summary_chat_recall AFTER DELETE ON chat_messages BEGIN
        DELETE FROM memory_summary_sources WHERE kind='chat' AND id=OLD.session_id;
      END;
      CREATE TRIGGER IF NOT EXISTS summary_task_edit AFTER DELETE ON task_checkpoints BEGIN
        DELETE FROM memory_summary_sources WHERE kind='task' AND id=OLD.task_id;
      END;
      CREATE TRIGGER IF NOT EXISTS summary_task_retry AFTER DELETE ON task_rounds BEGIN
        DELETE FROM memory_summary_sources WHERE kind='task' AND id=OLD.task_id;
      END;
      CREATE TRIGGER IF NOT EXISTS summary_task_forget AFTER DELETE ON task_transcript BEGIN
        DELETE FROM memory_summary_sources WHERE kind='task' AND id=OLD.task_id;
      END;
    `);
    const columns = db.prepare("PRAGMA table_info(memory_summary_reviews)").all() as { name: string }[];
    if (!columns.some(column => column.name === "approved")) {
      db.exec("ALTER TABLE memory_summary_reviews ADD COLUMN approved INTEGER NOT NULL DEFAULT 0");
    }
    for (const [kind, table] of [["chat", "chat_sessions"], ["task", "tasks"]]) {
      db.exec(`
        CREATE TRIGGER IF NOT EXISTS summary_drop_${kind} AFTER DELETE ON ${table} BEGIN
          DELETE FROM memory_summary_sources WHERE kind='${kind}' AND id=OLD.id;
        END;
        CREATE TRIGGER IF NOT EXISTS summary_archive_${kind} AFTER UPDATE OF archived_at ON ${table} WHEN NEW.archived_at IS NOT NULL BEGIN
          UPDATE memory_summary_sources SET enabled=0, nonce=hex(randomblob(16)) WHERE kind='${kind}' AND id=OLD.id AND enabled=1;
        END;`);
    }
  }

  private getScope(projectPath: string): Scope {
    if (!path.isAbsolute(projectPath) || path.resolve(projectPath) !== projectPath || projectPath.includes("\0")
      || path.parse(projectPath).root === projectPath || projectPath === path.resolve(os.homedir())) throw unavailable();
    const project = this.storage.getProject(projectPath);
    if (!project) throw unavailable();
    return { owner: this.host.owner(), projectPath, born: project.createdAt };
  }

  private project(p: Scope): Project | undefined {
    return this.storage.db.prepare(projectSelect + " WHERE " + scope).get(...args(p)) as Project | undefined;
  }

  private source(target: ThreadMemoryTarget): Source | undefined {
    return this.storage.db.prepare(sourceSelect + " WHERE kind=? AND id=? AND owner=?")
      .get(target.kind, target.id, this.host.owner()) as Source | undefined;
  }

  private thread(target: ThreadMemoryTarget) {
    if (target.kind === "chat") {
      const chat = this.storage.getChatSession(target.id);
      if (!chat || chat.groupId || chat.botId || chat.archivedAt || !chat.projectPath || !this.host.canRead(target, chat.createdAt)) return;
      return { projectPath: chat.projectPath, updatedAt: chat.updatedAt, createdAt: chat.createdAt };
    }
    const task = this.storage.getTask(target.id);
    if (!task || task.status !== "completed" || task.groupId || task.botId || task.archivedAt || task.parentTaskId
      || task.workerId || task.claimedBy || task.untrustedEvent || (task.extraRootsJson && task.extraRootsJson !== "[]")
      || (task.attachmentIdsJson && task.attachmentIdsJson !== "[]") || !this.host.canRead(target, task.createdAt)) return;
    return { projectPath: task.workspacePath, updatedAt: task.updatedAt, createdAt: task.createdAt, round: task.round };
  }

  /** Called only after a successful, single owner-authored local text turn.
   * Metadata alone cannot authorize a scan. Never adopt another owner's row. */
  attest(target: ThreadMemoryTarget, owner: string, turn: number, proof: string, completedAt = this.now()) {
    if (owner !== this.host.owner() || !Number.isSafeInteger(turn) || turn < 1 || !proof || !this.host.enabled()) return;
    const thread = this.thread(target);
    if (!thread || !this.storage.getProject(thread.projectPath)) return;
    const p = this.getScope(thread.projectPath);
    if (p.born > thread.createdAt) return;
    const prior = this.source(target);
    if (prior && (prior.projectPath !== p.projectPath || prior.born !== p.born)) return;
    const turns: Turn[] = prior ? JSON.parse(prior.turns) : [];
    const next = [...turns.filter(t => t.turn < turn), { turn, proof, completedAt }].slice(-MAX_TURNS);
    this.storage.db.prepare(`INSERT INTO memory_summary_sources(owner,path,born,kind,id,turns,touched,nonce)
      VALUES (?,?,?,?,?,?,?,?) ON CONFLICT(kind,id) DO UPDATE SET turns=excluded.turns,touched=excluded.touched,nonce=excluded.nonce
      WHERE owner=excluded.owner AND path=excluded.path AND born=excluded.born`)
      .run(...args(p), target.kind, target.id, JSON.stringify(next), completedAt, randomUUID());
  }

  /** Upgrade path: only an existing proposal with a local owner binding proves
   * a legacy task turn came from stdio. A bare transcript is not provenance. */
  private legacy(target: ThreadMemoryTarget) {
    if (target.kind !== "task" || !this.host.enabled()) return;
    const row = this.storage.db.prepare(`SELECT c.source_round AS turn, c.source_attempt_id AS proof, c.created_at AS completedAt
      FROM memory_candidates c JOIN tasks t ON t.id=c.source_task_id AND t.round=c.source_round AND t.workspace_path=c.project_path
      JOIN projects p ON p.path=c.project_path AND p.created_at=c.project_created_at
      JOIN task_checkpoints k ON k.task_id=t.id AND k.attempt_id=c.source_attempt_id AND k.round=t.round
      WHERE c.owner=? AND c.source_task_id=? AND c.state='pending' LIMIT 1`)
      .get(this.host.owner(), target.id) as Turn | undefined;
    if (row) this.attest(target, this.host.owner(), row.turn, row.proof, row.completedAt);
  }

  policy(state: ThreadMemoryPolicy, change?: boolean): ThreadMemoryPolicy {
    if (!this.source(state)) this.legacy(state);
    const source = this.source(state);
    if (!source) {
      if (change) throw unavailable();
      return state;
    }
    const project = this.project(source);
    if (change && (!this.host.enabled() || !state.read || !state.contribute || !project)) throw unavailable();
    const next = state.read && state.contribute && (change ?? Boolean(source.enabled));
    if (next !== Boolean(source.enabled)) {
      if (next && this.opted(source).length >= MAX_THREADS) throw new Error("此项目已达 24 个会话，请先移除其他来源");
      this.storage.db.prepare("UPDATE memory_summary_sources SET enabled=?,nonce=? WHERE owner=? AND kind=? AND id=?")
        .run(Number(next), randomUUID(), source.owner, source.kind, source.id);
    }
    return { ...state, summarize: next, summaryProjectEnabled: Boolean(project) };
  }

  private opted(p: Scope) {
    return this.storage.db.prepare(sourceSelect + " WHERE " + scope + " AND enabled=1 ORDER BY touched DESC, kind, id LIMIT ?")
      .all(...args(p), MAX_THREADS) as Source[];
  }

  set(projectPath: string, enabled: boolean) {
    const p = this.getScope(projectPath);
    const db = this.storage.db;
    db.transaction(() => {
      if (enabled) {
        if (!this.host.enabled()) throw unavailable();
        db.prepare("INSERT OR IGNORE INTO memory_summary_projects(owner,path,born,token) VALUES(?,?,?,?)").run(...args(p), randomUUID());
      } else {
        db.prepare("DELETE FROM memory_summary_projects WHERE " + scope).run(...args(p));
        db.prepare("UPDATE memory_summary_sources SET enabled=0, nonce=hex(randomblob(16)) WHERE " + scope + " AND enabled=1").run(...args(p));
        db.prepare("DELETE FROM memory_summary_reviews WHERE " + scope + " AND pending=1").run(...args(p));
      }
    }).immediate();
    this.host.notify();
    return this.status(projectPath);
  }

  status(projectPath: string): MemorySummaryStatus {
    const p = this.getScope(projectPath);
    const project = this.project(p);
    const sources = this.opted(p);
    const memoryEnabled = this.host.enabled();
    const idle = memoryEnabled && project ? sources.filter(source => this.eligible(source)).length : 0;
    const pending = memoryEnabled && project ? this.list(projectPath).length : 0;
    return { projectPath, enabled: Boolean(project), memoryEnabled, optedIn: sources.length,
      idle, lastScan: project?.lastScan ?? null, pending };
  }

  private eligible(source: Source) {
    const thread = this.thread(source);
    if (!thread || thread.projectPath !== source.projectPath || thread.createdAt < source.born
      || source.touched < this.now() - MAX_AGE || Math.max(thread.updatedAt, source.touched) > this.now() - MIN_IDLE) return false;
    const [table, key] = source.kind === "task" ? ["task_memory_policy", "task_id"] : ["chat_memory_policy", "session_id"];
    const active = this.storage.db.prepare("SELECT 1 FROM " + table + " WHERE " + key + "=? AND read_memory=1 AND COALESCE(contribute,?)=1")
      .get(source.id, source.kind === "chat" ? 1 : 0);
    if (!active) return false;
    const last = (JSON.parse(source.turns) as Turn[]).at(-1);
    if (!last || last.completedAt !== source.touched) return false;
    if (source.kind === "task") {
      const checkpoint = this.storage.db.prepare("SELECT attempt_id FROM task_checkpoints WHERE task_id=? AND round=?")
        .get(source.id, last.turn) as { attempt_id: string } | undefined;
      return thread.round === last.turn && checkpoint?.attempt_id === last.proof && !this.storage.countQueuedFollowUps(source.id);
    }
    const newest = this.storage.db.prepare("SELECT id FROM chat_messages WHERE session_id=? ORDER BY id DESC LIMIT 1")
      .get(source.id) as { id: number } | undefined;
    return String(newest?.id) === last.proof && !this.storage.db.prepare("SELECT 1 FROM named_agent_runs WHERE session_id=? LIMIT 1").get(source.id);
  }

  /** Only load a bounded owner message and structured host check ledger. Do not fetch assistant content, work
   * logs, instructions, tool results, attachments, or unrelated history. */
  private turnEvidence(source: Source, turn: Turn): SummaryTurn | undefined {
    if (turn.completedAt < this.now() - MAX_AGE || turn.completedAt > this.now() - MIN_IDLE) return;
    const row = source.kind === "chat"
      ? this.storage.db.prepare(`SELECT u.content FROM chat_messages u JOIN chat_messages a ON a.session_id=u.session_id
          WHERE u.session_id=? AND u.id=? AND a.id=? AND a.id>u.id AND u.role='user' AND a.role='assistant'
          AND u.named_agent_owner IS NULL AND a.named_agent_owner IS NULL AND u.task_id IS NULL AND a.task_id IS NULL
          AND u.images IS NULL AND u.attachment_ids IS NULL AND u.artifact_ids IS NULL
          AND a.images IS NULL AND a.attachment_ids IS NULL AND a.artifact_ids IS NULL
          AND length(CAST(u.content AS BLOB)) BETWEEN 1 AND 1040
          AND NOT EXISTS (SELECT 1 FROM chat_messages WHERE session_id=u.session_id AND id>u.id AND id<a.id)`)
        .get(source.id, turn.turn, turn.proof)
      : this.storage.db.prepare(`SELECT u.content,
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

  private snapshot(p: Project) {
    const opted = this.opted(p);
    const sources = opted.filter(source => this.eligible(source));
    const key = JSON.stringify([this.epoch, p.token, opted.map(s => s.nonce), sources.map(s => s.nonce)]);
    return { sources, key };
  }

  private synthesize(sources: Source[]): Extract[] {
    if (!sources.length) return [];
    const turns: SummaryTurn[] = [];
    for (const source of sources) {
      for (const turn of (JSON.parse(source.turns) as Turn[]).slice(-MAX_TURNS)) {
        const evidence = this.turnEvidence(source, turn);
        if (evidence) turns.push(evidence);
      }
    }
    // Keep one-off task candidates and corroborated recipes in one decision
    // namespace. Rejecting/deleting either must never resurrect it via the other.
    const p = sources[0];
    const reviewed = this.storage.db.prepare(`SELECT 1 FROM memory_summary_reviews
      WHERE owner=? AND path=? AND born=? AND fact_key=? AND pending=0 AND approved=1`);
    const reviewedClaims = new Map<string, boolean>();
    return summarizeProjectEvidence(turns, insight => {
      const fact = memorySummaryFactText(insight);
      const result = reviewedClaims.get(fact) ?? (Boolean(reviewed.get(...args(p), hash(fact)))
        || this.storage.projectMemoryHasReviewedClaim(p.projectPath, p.owner, insight));
      reviewedClaims.set(fact, result);
      return result;
    }).filter(({ insight }) => {
      if (insight?.kind !== "verification") return true;
      return !this.duplicate(p, singleCheckContent(insight.check))
        && !this.storage.db.prepare(`SELECT 1 FROM memory_candidates WHERE owner=? AND project_path=?
           AND project_created_at=? AND recipe=? AND state!='pending'`).get(...args(p), recipeKey(insight.check));
    });
  }

  start() {
    if (this.timer) return;
    this.timer = setInterval(() => {
      void this.run().catch(() => console.warn("[Memory] Background summary unavailable"));
    }, CHECK);
    this.timer.unref();
  }

  invalidate() { ++this.epoch; }

  stop() {
    this.invalidate();
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }

  async run(projectPath?: string) {
    if (this.running || !this.host.enabled() || this.host.busy()) {
      if (projectPath) throw new Error("请在已开启记忆且对话空闲时重试");
      return;
    }
    const db = this.storage.db;
    const project = projectPath !== undefined ? this.project(this.getScope(projectPath))
      : db.prepare(projectSelect + " WHERE owner=? AND (last_scan IS NULL OR last_scan<=?) ORDER BY COALESCE(last_scan,0),path LIMIT 1")
        .get(this.host.owner(), this.now() - PERIOD) as Project | undefined;
    if (!project) {
      if (projectPath) throw unavailable();
      return;
    }
    this.running = true;
    try {
      const captured = this.snapshot(project);
      // Yield before the bounded local pass. Re-resolve ownership, settings,
      // project registration, source consent and idleness in the write lock.
      await new Promise<void>(resolve => setImmediate(resolve));
      const changed = db.transaction(() => {
        if (!this.host.enabled() || this.host.busy() || project.owner !== this.host.owner()) return;
        const latest = this.project(this.getScope(project.projectPath));
        if (!latest) return;
        const fresh = this.snapshot(latest);
        if (fresh.key !== captured.key) return;
        const extracts = this.synthesize(fresh.sources);
        const staged = this.reconcile(latest, extracts);
        db.prepare("UPDATE memory_summary_projects SET last_scan=? WHERE " + scope).run(this.now(), ...args(latest));
        return staged;
      }).immediate();
      if (changed === undefined && projectPath) throw unavailable();
      if (changed) this.host.notify();
      if (projectPath) return this.status(projectPath);
    } finally { this.running = false; }
  }

  private reconcile(p: Scope, extracts: Extract[]) {
    const db = this.storage.db;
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
      if (this.duplicate(p, content) || (identity !== content && this.duplicate(p, identity))) continue;
      changed += insert.run("mems_" + randomUUID(), ...args(p), hash(identity), content, JSON.stringify(sources), this.now()).changes;
    }
    return changed;
  }

  private duplicate(p: Scope, content: string) {
    const key = hash(content.normalize("NFC").trim().replace(/\s+/gu, " ").toLowerCase());
    return this.storage.db.prepare(`SELECT 1 FROM memories WHERE scope='project' AND project_path=? AND content_key=?
      UNION ALL SELECT 1 FROM memory_tombstones WHERE scope='project' AND scope_id=? AND content_key=? LIMIT 1`)
      .get(p.projectPath, key, p.projectPath, key);
  }

  list(projectPath?: string, candidateId?: string): SummaryCandidate[] {
    if (!this.host.enabled()) return [];
    const rows = this.storage.db.prepare(reviewSelect + ` WHERE owner=? AND pending=1
      AND (? IS NULL OR path=?) AND (? IS NULL OR id=?) ORDER BY created_at DESC,id LIMIT 100`)
      .all(this.host.owner(), projectPath ?? null, projectPath ?? null, candidateId ?? null, candidateId ?? null) as Review[];
    const live = new Map<string, Extract[]>();
    const peers = new Map<string, Map<string, Array<{ id: string; updatedAt: number }>>>();
    return rows.flatMap(row => {
      if (!live.has(row.projectPath)) {
        const project = this.project(this.getScope(row.projectPath));
        live.set(row.projectPath, project ? this.synthesize(this.snapshot(project).sources) : []);
      }
      const found = live.get(row.projectPath)?.find(item => item.content === row.content && JSON.stringify(item.sources) === row.sources);
      if (!found) return [];
      let projects = peers.get(row.projectPath);
      if (!projects) peers.set(row.projectPath, projects = new Map());
      const fact = found.insight && memorySummaryFactText(found.insight);
      const conflicts = fact ? projects.get(fact) ?? this.storage.projectMemoryConflicts(row.projectPath, this.host.owner(), found.insight) : [];
      if (fact) projects.set(fact, conflicts);
      const revision = conflicts.length ? 2 + Number.parseInt(hash(JSON.stringify(conflicts)).slice(0, 12), 16) : 1;
      return [{ id: row.id, projectPath: row.projectPath, scope: "project" as const, createdAt: row.createdAt,
        revision, content: row.content, evidence: { kind: "session-summary" as const,
          sources: found.insight?.kind === "verification" ? found.sources : found.sources.map(({ verifiedRevision: _, ...source }) => source),
          ...(found.insight && { insight: found.insight }), ...(conflicts.length && { conflicts }) } }];
    });
  }

  decide(id: string, revision: number, edited?: string, replaces?: { id: string; updatedAt: number }) {
    return this.storage.db.transaction(() => {
      const [item] = this.list(undefined, id);
      if (!item || item.revision !== revision) throw unavailable();
      const content = edited?.trim();
      if (edited !== undefined) {
        if (!content || content.length > 500) throw unavailable();
        assertNoSecretInMemory(content);
        if (this.duplicate(this.getScope(item.projectPath), content)) throw new Error("该项目中已有或已移除相同记忆");
      }
      // Keep only a scoped digest to prevent re-suggesting a dismissed fact.
      const result = this.storage.db.prepare(`UPDATE memory_summary_reviews SET content='',sources='[]',pending=0,approved=?
        WHERE id=? AND owner=? AND pending=1`).run(Number(content === item.content), id, this.host.owner());
      if (!result.changes) throw unavailable();
      const insight = item.evidence.insight;
      if (insight?.kind === "verification") {
        const p = this.getScope(item.projectPath);
        this.storage.db.prepare(`INSERT INTO memory_candidates
          (id,owner,project_path,project_created_at,recipe,state,content,created_at) VALUES (?,?,?,?,?,?,'',?)
          ON CONFLICT(owner,project_path,project_created_at,recipe) DO UPDATE SET
            state=excluded.state,revision=revision+1,content='',source_task_id=NULL,source_round=NULL,source_attempt_id=NULL
            WHERE state='pending'`)
          .run("memc_" + randomUUID(), ...args(p), recipeKey(insight.check), content ? "approved" : "rejected", this.now());
      }
      if (!content) return { rejected: true as const };
      const saved = this.storage.addMemory({ id: "mem_" + randomUUID(), scope: "project", projectPath: item.projectPath, content });
      return this.storage.attachProjectMemoryProvenance(saved.id, this.host.owner(), {
        edited: content !== item.content,
        // A completed turn can have both a decision and a check. Only the
        // matched verified recipe can claim the reference is a tested commit.
        sources: insight?.kind === "verification" ? item.evidence.sources
          : item.evidence.sources.map(({ verifiedRevision: _, ...source }) => source),
        ...(insight?.kind === "verification" && { historicalCheck: insight.check })
      }, replaces, insight);
    }).immediate();
  }
}
