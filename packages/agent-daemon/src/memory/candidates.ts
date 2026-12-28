import { createHash, randomUUID } from "node:crypto";
import os from "node:os";
import path from "node:path";
import { MEMORY_SUMMARY_CHECKS, type VerificationCandidate as MemoryCandidate, type TaskCheckReceipt } from "@myagent/protocol-sdk";
import type { DaemonDatabase } from "../db/sqlite.js";
import type { MemoryRow } from "./storage/records.js";
import { reviewedText, LegacyApprovalError } from "./review.js";

const recipes = new Map(Object.keys(MEMORY_SUMMARY_CHECKS).map(recipe => [digest(recipe), recipe]));
const PENDING_LIMIT = 100;
const MAX_MODEL_CHECKS = 256;

function digest(text: string) {
  return createHash("sha256").update(text).digest("hex");
}

/** Exact hashes only. A passing check has a host-verified, current workspace digest.
 * Preserve a known but invalid check as a veto, never as a rejected approach. */
export function knownChecks(checks: unknown) {
  if (!Array.isArray(checks) || checks.length > MAX_MODEL_CHECKS) return [];
  return checks.flatMap((entry: TaskCheckReceipt | undefined) => {
    const recipe = typeof entry?.key === "string" ? recipes.get(entry.key) : undefined;
    if (!recipe || !entry) return [];
    const passed = entry.status === "passed" && entry.exitCode === 0
      && typeof entry.digest === "string" && /^[a-f0-9]{64}$/u.test(entry.digest);
    return [{ recipe, passed }];
  });
}

export function recipeKey(recipe: string): string {
  return recipe.replace(/^(npm|pnpm|yarn) run test$/u, "$1 test");
}

export function singleCheckContent(recipe: string) {
  return `本次任务工作区的验证命令 \`${recipeKey(recipe)}\` 已通过。复用前请核对所在目录、依赖和当前改动，再选取并重新运行合适的检查。`;
}

/** Only a task settlement tying a checked worktree to the committed tree may
 * name a verified Git revision. Plain/local checks are historical without SHA. */
export function checkedCommitSha(proof: unknown): string | undefined {
  if (!proof || typeof proof !== "object") return;
  const row = proof as { status?: unknown; evidence?: unknown; delivery?: unknown; checkedCommit?: unknown; commitSha?: unknown };
  if (row.status === "completed" && row.evidence === "executor" && row.delivery === "task_branch" && row.checkedCommit === true &&
      typeof row.commitSha === "string" && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u.test(row.commitSha)) return row.commitSha;
}

/** Validate the current executor receipt both on staging and at review.
 * A contradictory result for the same normalized recipe vetoes success. */
function verifiedChecks(raw: string | null | undefined) {
  if (!raw || raw.length > 128 * 1024) return;
  try {
    const proof = JSON.parse(raw);
    if (proof?.status !== "completed" || proof.evidence !== "executor") return;
    const checks = knownChecks(proof.checks);
    const passed = new Set(checks.filter(check => check.passed).map(check => recipeKey(check.recipe)));
    for (const check of checks) if (!check.passed) passed.delete(recipeKey(check.recipe));
    return { passed, revision: checkedCommitSha(proof) };
  } catch { return; }
}

function safeProject(input: string | undefined): string | undefined {
  if (!input || !path.isAbsolute(input) || input.includes("\0")) return;
  const resolved = path.resolve(input);
  if (resolved !== input || resolved === path.parse(resolved).root || resolved === path.resolve(os.homedir())) return;
  return resolved;
}

const SELECT = `SELECT c.id, 'project' AS scope, c.project_path AS projectPath, c.content, c.source_task_id AS sourceTaskId,
  c.source_round AS sourceRound, a.receipt_json AS sourceReceipt, c.recipe AS recipe, c.created_at AS createdAt, c.revision, t.created_at AS taskCreatedAt
  FROM memory_candidates c JOIN projects p ON p.path = c.project_path AND p.created_at = c.project_created_at
  JOIN tasks t ON t.id = c.source_task_id AND t.archived_at IS NULL
  JOIN task_attempts a ON a.id = c.source_attempt_id AND a.task_id = t.id AND a.round = c.source_round AND a.status = 'completed'
  JOIN task_checkpoints proof ON proof.attempt_id=a.id AND proof.task_id=t.id AND proof.round=c.source_round
  LEFT JOIN task_memory_policy policy ON policy.task_id=t.id
  WHERE t.workspace_path=c.project_path AND a.instruction_id IS NULL AND COALESCE(policy.contribute,1)=1`;
type StoredCandidate = Omit<MemoryCandidate, "evidence"> & { recipe: string; taskCreatedAt: number; sourceReceipt: string | null };
type SourceAccess = (taskId: string, createdAt: number) => boolean;

function view({ recipe, taskCreatedAt: _, sourceReceipt: _receipt, ...row }: StoredCandidate): MemoryCandidate {
  return { ...row, evidence: { kind: "verification-command", check: recipe } };
}

type CandidateStore = Pick<DaemonDatabase, "db" | "memory" | "getTask" | "getProject" | "getTaskRound" | "addMemory" | "attachProjectMemoryProvenance">;

/** Proposals live apart from memories. Only a real durable task receipt may
 * materialize a fixed recipe, and only a separate owner action can approve it. */
export class MemoryCandidateStore {
  constructor(private readonly storage: CandidateStore, private readonly mayReadSource: SourceAccess) {
    storage.db.exec(`
      CREATE TABLE IF NOT EXISTS memory_candidates (
        id TEXT PRIMARY KEY, owner TEXT NOT NULL, project_path TEXT NOT NULL, project_created_at INTEGER NOT NULL,
        recipe TEXT NOT NULL, state TEXT NOT NULL DEFAULT 'pending' CHECK(state IN ('pending','approved','rejected')),
        content TEXT NOT NULL, source_task_id TEXT, source_round INTEGER, source_attempt_id TEXT,
        revision INTEGER NOT NULL DEFAULT 1, created_at INTEGER NOT NULL,
        UNIQUE (owner, project_path, project_created_at, recipe)
      );
      CREATE INDEX IF NOT EXISTS idx_memory_candidates_pending ON memory_candidates(owner, state, created_at DESC, id);
      CREATE TRIGGER IF NOT EXISTS memory_candidates_global_revoke AFTER UPDATE OF enabled ON memory_policy_state
        WHEN NEW.enabled=0 AND OLD.enabled=1 BEGIN
        DELETE FROM memory_candidates WHERE state='pending';
      END;
      CREATE TRIGGER IF NOT EXISTS memory_candidates_revoke AFTER UPDATE OF contribute ON task_memory_policy
        WHEN NEW.contribute=0 BEGIN
        DELETE FROM memory_candidates WHERE source_task_id=NEW.task_id AND state='pending';
      END;
      CREATE TRIGGER IF NOT EXISTS memory_candidates_disable AFTER INSERT ON task_memory_policy
        WHEN NEW.contribute=0 BEGIN
        DELETE FROM memory_candidates WHERE source_task_id=NEW.task_id AND state='pending';
      END;
      CREATE TRIGGER IF NOT EXISTS memory_candidates_project_removed AFTER DELETE ON projects BEGIN
        DELETE FROM memory_candidates WHERE project_path = OLD.path;
      END;
      CREATE TRIGGER IF NOT EXISTS memory_candidates_task_removed AFTER DELETE ON tasks BEGIN
        DELETE FROM memory_candidates WHERE source_task_id = OLD.id AND state = 'pending';
      END;
      CREATE TRIGGER IF NOT EXISTS memory_candidates_checkpoint_removed AFTER DELETE ON task_checkpoints BEGIN
        DELETE FROM memory_candidates WHERE source_attempt_id = OLD.attempt_id AND state = 'pending';
      END;
      CREATE TRIGGER IF NOT EXISTS memory_candidates_attempt_removed AFTER DELETE ON task_attempts BEGIN
        DELETE FROM memory_candidates WHERE source_attempt_id = OLD.id AND state = 'pending';
      END;
    `);
  }

  list(owner: string, projectPath?: string): MemoryCandidate[] {
    const scope = projectPath === undefined ? null : safeProject(projectPath);
    if (scope === undefined) return [];
    return (this.storage.db.prepare(`${SELECT}
      AND c.owner = ? AND c.state = 'pending' AND (? IS NULL OR c.project_path = ?)
      ORDER BY c.created_at DESC, c.id LIMIT ${PENDING_LIMIT}`)
      .all(owner, scope, scope) as StoredCandidate[])
      .filter(row => this.eligible(row) && row.content === singleCheckContent(row.recipe)).map(view);
  }

  private eligible(row: StoredCandidate) {
    if (!this.mayReadSource(row.sourceTaskId, row.taskCreatedAt) || !safeProject(row.projectPath)) return false;
    const task = this.storage.getTask(row.sourceTaskId);
    if (!task || task.workspacePath !== row.projectPath || task.groupId || task.botId || task.workerId ||
        task.parentTaskId || task.untrustedEvent || task.archivedAt || row.sourceRound < 2) return false;
    const execution = this.storage.getTaskRound(task.id, row.sourceRound);
    if (!execution || execution.disableDocumentOutput || execution.attachmentIds.length) return false;
    return Boolean(verifiedChecks(row.sourceReceipt)?.passed.has(row.recipe));
  }

  stage(input: { owner: string; taskId: string; round: number; attemptId: string; projectCreatedAt: number; canContribute: () => boolean }): number {
    return this.storage.db.transaction(() => {
      if (!input.canContribute()) return 0;
      const task = this.storage.getTask(input.taskId);
      if (!task || task.status !== "completed" || task.round !== input.round || input.round < 2 || task.archivedAt
          || task.groupId || task.botId || task.workerId || task.parentTaskId || task.untrustedEvent) return 0;
      if (!this.mayReadSource(task.id, task.createdAt)) return 0;
      const projectPath = safeProject(task.workspacePath);
      const project = projectPath && this.storage.getProject(projectPath);
      if (!project || !projectPath || input.projectCreatedAt !== project.createdAt) return 0;
      const execution = this.storage.getTaskRound(task.id, input.round);
      if (!execution || execution.disableDocumentOutput || execution.attachmentIds.length
          || (task.attachmentIdsJson && task.attachmentIdsJson !== "[]") || (task.extraRootsJson && task.extraRootsJson !== "[]")) return 0;

      // The host stores check receipts for execution attempts. Never examine
      // assistant prose, stdout, owner prompts, or tool argument strings here.
      const row = this.storage.db.prepare(`SELECT a.receipt_json AS proof FROM task_attempts a
        JOIN task_checkpoints c ON c.attempt_id = a.id AND c.task_id = a.task_id AND c.round = a.round
        WHERE a.id = ? AND a.task_id = ? AND a.round = ? AND a.status = 'completed' AND a.instruction_id IS NULL`)
        .get(input.attemptId, task.id, input.round) as { proof?: string } | undefined;
      const known = verifiedChecks(row?.proof)?.passed;
      if (!known?.size) return 0;
      const insert = this.storage.db.prepare(`INSERT INTO memory_candidates
        (id, owner, project_path, project_created_at, recipe, content, source_task_id, source_round, source_attempt_id, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(owner, project_path, project_created_at, recipe) DO NOTHING`);
      let count = 0;
      let slots = PENDING_LIMIT - Number((this.storage.db.prepare(`SELECT COUNT(*) AS count FROM memory_candidates c
        JOIN projects p ON p.path = c.project_path AND p.created_at = c.project_created_at
        JOIN tasks t ON t.id = c.source_task_id AND t.archived_at IS NULL
        JOIN task_attempts a ON a.id = c.source_attempt_id AND a.status = 'completed'
        JOIN task_checkpoints proof ON proof.attempt_id = a.id
        AND c.owner = ? AND c.state = 'pending'`).get(input.owner) as { count: number }).count);
      for (const recipe of known) {
        if (slots <= 0) break;
        // Tasks using different package managers may need different recipes;
        // collapse equivalent npm/pnpm "test" vs "run test" executions.
        const normalized = recipeKey(recipe);
        const content = singleCheckContent(normalized);
        if (this.storage.memory.hasProjectContent(projectPath, content)) continue;
        const added = Number(insert.run(`memc_${randomUUID()}`, input.owner, projectPath, project.createdAt, normalized,
          content, task.id, input.round, input.attemptId, Date.now()).changes);
        count += added;
        slots -= added;
      }
      return count;
    }).immediate();
  }

  private decide(owner: string, id: string, revision: number, state: "approved" | "rejected", legacy = false) {
    const pending = this.storage.db.prepare(`${SELECT}
      AND c.id = ? AND c.owner = ? AND c.revision = ? AND c.state = 'pending'`)
      .get(id, owner, revision) as StoredCandidate | undefined;
    if (!pending || !this.eligible(pending)) {
      if (legacy) throw new LegacyApprovalError("stale");
      throw new Error("这条候选已处理或不再可用，请刷新记忆列表");
    }
    this.storage.db.prepare(`UPDATE memory_candidates SET state = ?, revision = revision + 1, content = '',
      source_task_id = NULL, source_round = NULL, source_attempt_id = NULL
      WHERE id = ? AND owner = ? AND revision = ?`).run(state, id, owner, revision);
    return pending;
  }

  approve(owner: string, id: string, revision: number, input: string, replaces?: { id: string; updatedAt: number }, legacy = false): MemoryRow {
    return this.storage.db.transaction(() => {
      const pending = this.decide(owner, id, revision, "approved", legacy);
      const content = reviewedText(pending.content, input, legacy);
      if (pending.content !== singleCheckContent(pending.recipe)) throw new Error("验证证据已变化，请刷新后核对");
      if (this.storage.memory.hasProjectContent(pending.projectPath, content)) throw new Error("该项目已存在内容相同的记忆");
      const row = this.storage.addMemory({ scope: "project", projectPath: pending.projectPath, content, id: `mem_${randomUUID()}` });
      // Keep user-facing provenance on the accepted memory. Do not make this
      // an automatic record or a rule; explicit manual pinning is separate.
      this.storage.db.prepare("UPDATE memories SET source_task_id = ? WHERE id = ?").run(pending.sourceTaskId, row.id);
      const edited = content !== pending.content;
      const verifiedRevision = !edited && verifiedChecks(pending.sourceReceipt)?.revision;
      return this.storage.attachProjectMemoryProvenance(row.id, owner, {
        ...(!edited && { historicalCheck: pending.recipe }), edited,
        sources: [{ kind: "task", id: pending.sourceTaskId, turn: pending.sourceRound, completedAt: pending.createdAt,
          ...(verifiedRevision && { verifiedRevision }) }]
      }, replaces);
    }).immediate();
  }

  reject(owner: string, id: string, revision: number) {
    return this.storage.db.transaction(() => {
      this.decide(owner, id, revision, "rejected");
      return { rejected: true as const };
    }).immediate();
  }
}
