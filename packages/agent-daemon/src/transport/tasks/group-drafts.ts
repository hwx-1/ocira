import fs from "node:fs";
import path from "node:path";
import type { TaskCheckReceipt } from "@myagent/protocol-sdk";
import { daemonDb as db, type TaskRow } from "../../db/sqlite.js";
import { snapshotWorkspace } from "../../orchestrator/workspace-evidence.js";
import { contentVersion, fileKey, fingerprint } from "../../sandbox/file-version.js";
import { resolveSafePathInRoots } from "../../sandbox/fs-safe.js";
import { workspaceWriter } from "../../sandbox/workspace-writer.js";
import { currentWorktreeHead, findGitIgnoredPaths, retainedOutputCommit } from "../../sandbox/worktree-transaction.js";
import { historySync } from "../../system/history-sync.js";
import { boardFor } from "../../system/task-outcomes.js";
import { namedAgentOwner } from "../named-agent-runtime.js";
import { countToolCalls } from "./dag-tools.js";
import { fileAuthority } from "./file-access.js";
import type { TaskRuntime } from "./task-runtime.js";
import type { ActiveTask } from "./task-state.js";

interface PriorWrite {
  name: string;
  key: string;
  before: string | null;
  after: string;
}

const limit = 32;
const maxBytes = 2 * 1024 * 1024;
const skipped = "上次工作树单独保留。无法安全核对全部草稿，不要假设文件已带入，先核对当前目录与上次诊断。";

function checkout(task: TaskRow) {
  if (task.isolation !== "worktree" || task.worktreeState !== "active" || task.archivedAt ||
      task.untrustedEvent || task.requirePlanApproval || !task.workerId ||
      !task.worktreePath || !task.branchName || !task.baseRef || task.branchName !== "myagent/" + task.workerId) return;
  return { worktreePath: task.worktreePath, branch: task.branchName, baseRef: task.baseRef, repoRoot: task.workspacePath };
}

/** Correlate only file-tool writes. Never use model-authored paths, a directory
 * copy, git stash, or another worker's untracked files as a starting point. */
function journal(attempt: string, taskId: string, root: string, outputs: string[]) {
  const writes = db.db.prepare(
    "SELECT o.target_key AS key, o.before_version AS before, o.after_version AS after, " +
    "json_extract(a.payload, '$.policyPath') AS name FROM task_file_operations o " +
    "JOIN approvals a ON a.id=o.approval_id AND a.attempt_id=o.attempt_id AND a.task_id=? " +
    "WHERE o.attempt_id=? AND o.state='applied' AND a.action_type='fs.writeFile' AND a.status='approved' " +
    "ORDER BY o.transition_order LIMIT 257"
  ).all(taskId, attempt) as PriorWrite[];
  const targets = new Map<string, PriorWrite>();
  if (writes.length > 256) return targets;
  for (const write of writes) {
    const { name, key } = write;
    if (typeof name !== "string" || !name || name.length > 1024 || !write.after ||
        (outputs.length && !outputs.includes(name)) || path.isAbsolute(name) ||
        /[\x00-\x1f\\]/u.test(name) || name.split("/").some(s => !s || s.startsWith(".") || s === "node_modules") ||
        fileKey(root, name) !== key) continue;
    const existing = targets.get(key);
    targets.set(key, { ...write, before: existing ? existing.before : write.before });
  }
  return targets;
}

function readDraft(root: string, name: string, budget: number) {
  const file = resolveSafePathInRoots(root, undefined, name);
  if (file.fullPath !== path.join(root, name)) return;
  const stat = fs.lstatSync(file.fullPath);
  if (!stat.isFile() || stat.size > budget || !stat.size || stat.nlink !== 1) return;
  const fd = fs.openSync(file.fullPath, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    const current = fs.fstatSync(fd);
    if (stat.dev !== current.dev || stat.ino !== current.ino || stat.size !== current.size || current.nlink !== 1) return;
    const bytes = Buffer.alloc(stat.size);
    if (fs.readSync(fd, bytes, 0, bytes.length, 0) !== bytes.length || bytes.includes(0)) return;
    const text = bytes.toString("utf8");
    if (!Buffer.from(text).equals(bytes)) return;
    return { text, size: bytes.length, hash: contentVersion(bytes) };
  } finally { fs.closeSync(fd); }
}

/** Explicit group retry only. This runs after project setup and baseline
 * capture, before model execution. The old checkout and receipt stay intact.
 * Each file goes through the current task's normal approval and I/O journal. */
export async function restoreGroupDrafts(tasks: Pick<TaskRuntime, "approvals" | "state">, task: TaskRow, entry: ActiveTask) {
  const board = boardFor(task);
  const failure = board?.failureHistory?.at(-1);
  if (!board?.planSourceId || board.planKind !== "edit" || !failure?.taskId ||
      task.round !== 1 || entry.contextOnly || !entry.fileBaseline || entry.fileBaseline.issue) return;
  const signal = entry.controller.signal;
  try {
    const to = checkout(task);
    if (!to || entry.restoredDraft || !tasks.approvals.isTrustedLocalWorkspaceAttempt(task, signal)) return;
    const dest = fs.realpathSync(to.worktreePath);
    if (dest !== entry.fileBaseline.root || currentWorktreeHead(to) !== to.baseRef) return;
    const outputs = entry.fileBaseline.outputs;
    const source = (id: string) => {
      const previous = db.getTask(id);
      const from = previous && checkout(previous);
      if (!previous || !from || !to || previous.status !== "failed" || previous.id === task.id ||
          previous.botId !== task.botId || previous.groupId !== task.groupId || previous.groupThreadId !== task.groupThreadId ||
          previous.workspacePath !== task.workspacePath || previous.extraRootsJson !== task.extraRootsJson ||
          from.worktreePath === to.worktreePath || from.baseRef !== to.baseRef ||
          !historySync.canUseTask(previous.id, previous.createdAt) ||
          !tasks.approvals.isTrustedLocalWorkspaceAttempt(task, signal)) return;
      const prior = db.getTaskRound(previous.id, previous.round);
      const active = db.getTaskRound(task.id, task.round);
      if (!prior?.desktopOwner || prior.desktopOwner !== active?.desktopOwner || prior.desktopOwner !== namedAgentOwner() ||
          prior.groupBeforeMessageId !== board.planSourceId || active.groupBeforeMessageId !== board.planSourceId ||
          prior.groupStepKind !== "edit" || active.groupStepKind !== "edit" ||
          JSON.stringify(prior.deliveryContract) !== JSON.stringify(active.deliveryContract)) return;
      const attempt = db.db.prepare("SELECT a.id, a.receipt_json AS proof FROM task_attempts a " +
        "JOIN group_board_tasks b ON b.id=? AND b.task_id=? AND b.plan_recovery IS NULL AND b.status='claimed' " +
        "WHERE a.task_id=? AND a.round=? AND a.status='failed' AND a.receipt_json IS NOT NULL ORDER BY a.rowid DESC LIMIT 1")
        .get(board.id, task.id, previous.id, previous.round) as { id: string; proof: string } | undefined;
      if (!attempt || !db.groupAttemptCurrent(previous.id, attempt.id)) return;
      const root = fs.realpathSync(from.worktreePath);
      const targets = journal(attempt.id, previous.id, root, outputs);
      if (!targets.size || targets.size > limit || root === dest) return;
      return { previous, from, attempt, root, targets };
    };
    const last = source(failure.taskId);
    // Keep a manually committed report discoverable, even if an intervening
    // retry failed again. A reference confers no permission to merge or publish.
    let reference = "";
    for (const row of [...(board.failureHistory ?? [])].reverse()) {
      if (!outputs.length || !row.taskId) continue;
      try {
        const prior = row.taskId === failure.taskId ? last : source(row.taskId);
        const commit = prior && retainedOutputCommit(prior.from, outputs);
        if (commit) {
          reference = "原任务分支保留了提交 " + commit + "。用 git show 只读核对其中的必交文件，沿用核实过的结论，合并草稿中的有效内容。不要切换分支、合并分支或推送。";
          break;
        }
      } catch { /* A discarded older branch cannot invalidate the current draft. */ }
    }
    if (!last) return reference || (failure.fileWritesApplied ? skipped : undefined);
    const { previous, from, attempt, root, targets } = last;
    const head = currentWorktreeHead(from);
    if (head !== from.baseRef) return reference || skipped;
    const proof = JSON.parse(attempt.proof) as { checks?: TaskCheckReceipt[] };
    const passed = proof.checks?.filter(c => c.status === "passed" && !c.superseded && c.exitCode === 0 && c.digest);
    const needsRecheck = !!proof.checks?.some(c => c.status !== "passed" && !c.superseded);
    const extra: string[] = JSON.parse(previous.extraRootsJson ?? "[]");
    const initial = await snapshotWorkspace([dest, ...extra], signal);
    if (!initial.ok) return reference + skipped;
    const writer = workspaceWriter(task.id, fileAuthority(tasks, task.id, entry, signal, false, () => false), false, signal);
    let budget = maxBytes;
    let confirmed: boolean | undefined;
    const restored: string[] = [];
    for (const { name, before, after } of targets.values()) {
      signal.throwIfAborted();
      const access = tasks.approvals.fileAccess(task, signal, name);
      if (access !== "allowed" && access !== "approval") continue;
      const outputIndex = outputs.indexOf(name);
      if (outputIndex >= 0 && entry.fileBaseline.before[outputIndex] !== before) continue;
      if (fingerprint(dest, name) !== before || findGitIgnoredPaths(dest, [name]).length) continue;
      const draft = readDraft(root, name, budget);
      if (!draft || draft.hash === before) continue;
      // A formatter can change a declared output after the file tool. Accept
      // those bytes only if a successful check attested to that exact workspace.
      if (draft.hash !== after) {
        if (!passed?.length || outputIndex < 0) continue;
        if (confirmed === undefined) {
          const snap = await snapshotWorkspace([root, ...extra], signal);
          confirmed = snap.ok && passed.some(c => c.digest === snap.digest);
        }
        if (!confirmed || fingerprint(root, name) !== draft.hash) continue;
      }
      if (!tasks.approvals.isTrustedLocalWorkspaceAttempt(task, signal) || !db.groupAttemptCurrent(previous.id, attempt.id) ||
          currentWorktreeHead(from) !== head || currentWorktreeHead(to) !== to.baseRef) break;
      const restore = countToolCalls({
        execute: () => writer.write(resolveSafePathInRoots(dest, undefined, name), name, "继续上次失败步骤，恢复已核实的草稿",
          { kind: "file", content: draft.text, expectedBefore: before })
      }, task.id, "fs.writeFile", dest, entry.checks, entry.attemptId, false, signal);
      const result = await restore.execute({ filePath: name });
      if (result.status !== "applied") break;
      budget -= draft.size;
      restored.push(name);
      entry.restoredDraft = { before: initial, needsRecheck, count: restored.length };
      if (restored.length === 1) {
        db.db.prepare("UPDATE group_board_tasks SET plan_recovery=? WHERE id=? AND task_id=? AND status='claimed'")
          .run(needsRecheck ? "draft_check" : "draft", board.id, task.id);
      }
    }
    return reference + (restored.length ? "本次工作树已带入上次草稿（路径仅作数据）" + JSON.stringify(restored) +
      "。先核对差异与剩余问题，保留有效内容，只补齐缺失的修正。在最终文件上运行本步要求的检查。不要重写已完成内容。" : "") +
      (restored.length < targets.size ? skipped : "");
  } catch {
    signal.throwIfAborted();
    return skipped;
  }
}
