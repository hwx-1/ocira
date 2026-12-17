import { isDeepStrictEqual } from "node:util";
import type { RunTaskContract, RunTaskInfo, TaskCheckReceipt } from "@myagent/protocol-sdk";
import { daemonDb as db, type RunRow, type RunTaskRow, type TaskRow } from "../db/sqlite.js";
import { assertChecks, parseContract, versionOf, type ProtectedRun } from "../orchestrator/run-contract.js";
import { parseRunDeps } from "../orchestrator/run-dependencies.js";
import { preflightWriteScope, scopesOverlap } from "../sandbox/write-scope.js";
import { inspectWorktreeCommit, type WorktreeInfo, type WorktreeRevision } from "../sandbox/git-worktree.js";
import {
  assembleRunIntegration, checkRunBaseline, runBaseline, scopedChanges, type RunBaseline
} from "../sandbox/run-integration.js";
import { readCheckpoint } from "./task-checkpoint.js";

type InputVersion = { id: string; version: string; attemptId?: string };
interface Manifest {
  baseline: RunBaseline;
  expectedTree?: string;
  inputs: InputVersion[];
  contract: ProtectedRun;
}

export function readContract(row: RunTaskRow) {
  return row.contract_json ? parseContract(JSON.parse(row.contract_json)) : undefined;
}

function parentsOf(row: RunTaskRow) {
  const ids = parseRunDeps(row.deps);
  if (!ids || ids.length !== JSON.parse(row.deps).length) throw new Error("依赖记录缺失或重复");
  return ids.map(id => {
    const parent = db.getRunTask(id);
    if (!parent || parent.run_id !== row.run_id || parent.id === row.id) throw new Error("依赖不属于本次 Run");
    return parent;
  });
}

function sourceScope(source: RunTaskRow) {
  const contract = readContract(source);
  if (contract?.kind !== "candidate") throw new Error("组合验收只能选择本次 Run 的候选任务");
  return contract;
}

function confirmedInput(rows: RunTaskRow[]) {
  const [input] = rows;
  if (rows.length !== 1 || input.status !== "completed" || readContract(input)?.kind !== "interface") {
    throw new Error("每个候选需要一份负责人已确认的接口约定");
  }
  return { id: input.id, version: versionOf(input.spec) };
}

/** Entrance used by the authenticated desktop Run RPC. Interface text is a human
 * decision, not a model's self-reported success or a new execution. */
export function createRunContract(run: RunRow, raw: unknown, deps: string[], spec: string) {
  if (raw === undefined) return {};
  const contract = parseContract(raw);
  if (!run.project_path || run.status === "cancelled") throw new Error("请指定有效的 Run 项目");
  if (new Set(deps).size !== deps.length) throw new Error("交付约定不能包含重复依赖");
  const baseline = JSON.stringify(runBaseline(run.project_path));
  const parents = deps.map(id => {
    const parent = db.getRunTask(id);
    if (!parent || parent.run_id !== run.id || parent.baseline_json !== baseline) throw new Error("上游项目或基线不一致");
    return parent;
  });
  if (contract.kind === "interface") {
    if (deps.length || !spec.trim() || spec.length > 6000) throw new Error("接口约定须为 1 至 6000 字且无前置任务");
    return { contract, baseline, status: "completed", note: "负责人已确认 · " + versionOf(spec).slice(0, 12) };
  }
  if (contract.kind === "candidate") {
    confirmedInput(parents);
    contract.writePaths = preflightWriteScope(run.project_path, contract.writePaths);
  } else {
    if (parents.length < 2 || parents.length > 8) throw new Error("请选择 2 到 8 个独立候选进行组合验收");
    const sources = parents.map(sourceScope);
    const references = parents.map(parent => confirmedInput(parentsOf(parent)));
    if (!references.every(ref => isDeepStrictEqual(ref, references[0]))) throw new Error("候选没有使用同一份接口约定");
    for (const [i, a] of sources.entries()) {
      if (sources.slice(0, i).some(b => scopesOverlap(a.writePaths, b.writePaths))) {
        throw new Error("候选写入范围重叠，不能自动组合，请调整边界");
      }
    }
    contract.checks = [...new Set([...sources.flatMap(c => c.checks), ...contract.checks])];
    if (contract.checks.length > 16) throw new Error("合并后检查超过 16 项，请拆分验收");
  }
  return { contract, baseline };
}

function manifestFor(taskId: string): Manifest | undefined {
  const row = db.db.prepare("SELECT manifest FROM run_candidate_manifests WHERE task_id = ?").get(taskId) as { manifest: string } | undefined;
  return row && JSON.parse(row.manifest) as Manifest;
}

function candidateRow(task: TaskRow, status: "completed" | "dispatched") {
  if (!task.workerId) return;
  const worker = db.getWorker(task.workerId);
  const row = worker?.run_task_id && db.getRunTask(worker.run_task_id);
  if (!row || !row.contract_json) {
    if (manifestFor(task.id)) throw new Error("候选已失去所属 Run，拒绝交付");
    return;
  }
  if (!worker || worker.agent_kind !== "builtin" || row.worker_id !== worker.id || worker.task_id !== task.id ||
      row.task_id !== task.id || worker.run_id !== row.run_id || row.status !== status || !row.baseline_json ||
      task.groupId || task.botId || task.untrustedEvent || task.isolation !== "worktree" ||
      !["active", "completed", "failed"].includes(db.getRun(row.run_id)?.status ?? "")) {
    throw new Error("任务已取消、被替换或不属于当前候选流程");
  }
  const contract = readContract(row);
  if (!contract || contract.kind === "interface") throw new Error("交付约定与执行任务不匹配");
  return { row, contract, baseline: JSON.parse(row.baseline_json) as RunBaseline };
}

export function executionContract(task: TaskRow) {
  return candidateRow(task, "dispatched")?.contract;
}

export function candidatePrompt(row: RunTaskRow) {
  const contract = readContract(row);
  if (!contract || contract.kind === "interface") return "";
  const deps = parentsOf(row);
  const input = contract.kind === "candidate"
    ? "【负责人确认的接口版本 " + confirmedInput(deps).version + "】\n" + deps[0].spec +
      "\n【候选边界】仅使用文件工具修改以下路径：" + JSON.stringify(contract.writePaths)
    : "【组合验收】宿主将在隔离工作树中组合这些候选，禁止修改文件：" +
      JSON.stringify(deps.map(parent => ({ id: parent.id, commit: parent.task_id && readCheckpoint(parent.task_id)?.commitSha })));
  return input + "\n【验收】在最终文件版本上逐条前台运行以下命令；不要另行提交、切换分支、应用或推送。\n" +
    contract.checks.join("\n");
}

function checkout(task: TaskRow): WorktreeInfo {
  if (task.worktreeState !== "active" || !task.worktreePath || !task.branchName || !task.baseRef) throw new Error("隔离工作树已不可用");
  return { worktreePath: task.worktreePath, repoRoot: task.workspacePath, baseRef: task.baseRef, branch: task.branchName };
}

function liveProof(task: TaskRow, contract: ProtectedRun) {
  const point = readCheckpoint(task.id);
  if (task.status !== "completed" || point?.status !== "completed" || !point.commitSha ||
      point.delivery !== "task_branch" || !point.operationId) throw new Error("缺少已经结算的分支回执");
  const attempt = db.db.prepare("SELECT receipt_json FROM task_attempts WHERE task_id=? AND id=? AND status='completed'")
    .get(task.id, point.attemptId) as { receipt_json: string } | undefined;
  const proof = JSON.parse(attempt?.receipt_json ?? "{}") as {
    revision?: WorktreeRevision; checks?: TaskCheckReceipt[]; checkedCommit?: boolean; evidence?: string
  };
  const info = checkout(task);
  if (!proof.checkedCommit || proof.evidence !== "executor" || !proof.revision || proof.revision.parent !== info.baseRef) {
    throw new Error("候选不是来自同一基线的已检查提交");
  }
  assertChecks(contract, proof.checks);
  const pinned = inspectWorktreeCommit(info, proof.revision, point.operationId);
  if (!pinned.hasChanges || pinned.commitSha !== point.commitSha) throw new Error("候选分支与回执不一致");
  return { version: point.commitSha, attemptId: point.attemptId, tree: proof.revision.tree };
}

function sourcesFor(row: RunTaskRow) {
  const refs = parentsOf(row);
  if (refs.length < 2 || refs.length > 8) throw new Error("候选依赖不完整");
  return refs.map(parent => {
    const contract = sourceScope(parent);
    const task = parent.task_id && db.getTask(parent.task_id);
    if (!task || parent.baseline_json !== row.baseline_json || candidateRow(task, "completed")?.row.id !== parent.id) {
      throw new Error("候选未结算或基线不一致");
    }
    const manifest = manifestFor(task.id);
    if (!manifest || !isDeepStrictEqual(manifest.inputs, [confirmedInput(parentsOf(parent))]) ||
        !isDeepStrictEqual(manifest.contract, contract) || !isDeepStrictEqual(manifest.baseline, JSON.parse(row.baseline_json!))) {
      throw new Error("候选接口或检查约定已变化");
    }
    return { id: parent.id, scope: contract.writePaths, ...liveProof(task, contract) };
  });
}

const versions = (sources: ReturnType<typeof sourcesFor>) =>
  sources.map(({ id, version, attemptId }) => ({ id, version, attemptId }));

export function initializeRunCandidate(task: TaskRow, info: WorktreeInfo) {
  const binding = candidateRow(task, "dispatched");
  if (!binding) return;
  const { row, baseline, contract } = binding;
  checkRunBaseline(info.repoRoot, baseline);
  if (info.baseRef !== baseline.head || manifestFor(task.id)) throw new Error("候选基线已变化或已初始化");
  const manifest: Manifest = { baseline, contract, inputs: [] };
  if (contract.kind === "candidate") {
    preflightWriteScope(info.worktreePath, contract.writePaths);
    manifest.inputs = [confirmedInput(parentsOf(row))];
  } else {
    const sources = sourcesFor(row);
    manifest.inputs = versions(sources);
    manifest.expectedTree = assembleRunIntegration(info, baseline, sources);
  }
  db.db.prepare("INSERT INTO run_candidate_manifests(task_id,run_task_id,manifest) VALUES (?,?,?)")
    .run(task.id, row.id, JSON.stringify(manifest));
}

export function validateRunCandidate(task: TaskRow, revision?: WorktreeRevision, checks?: TaskCheckReceipt[]) {
  const binding = candidateRow(task, "dispatched");
  if (!binding) return;
  const { row, baseline, contract } = binding;
  const info = checkout(task);
  const manifest = manifestFor(task.id);
  checkRunBaseline(task.workspacePath, baseline);
  if (!manifest || !isDeepStrictEqual(manifest.baseline, baseline) || !isDeepStrictEqual(manifest.contract, contract) ||
      !revision || revision.parent !== baseline.head || info.baseRef !== baseline.head || revision.branch !== info.branch) {
    throw new Error("候选基线、分支或检查版本不一致");
  }
  assertChecks(contract, checks);
  if (contract.kind === "candidate") {
    if (!isDeepStrictEqual(manifest.inputs, [confirmedInput(parentsOf(row))])) throw new Error("接口约定版本已变化");
    scopedChanges(info, revision.tree, contract.writePaths);
  } else if (!isDeepStrictEqual(manifest.inputs, versions(sourcesFor(row))) || manifest.expectedTree !== revision.tree) {
    throw new Error("组合候选或直接依赖版本已变化，必须重新验收");
  }
}

export function validatedApplication(task: TaskRow): string | undefined {
  const binding = candidateRow(task, "completed");
  if (!binding) return;
  const { row, baseline, contract } = binding;
  if (contract.kind !== "integration") throw new Error("单项候选不可直接应用，请先创建组合验收");
  checkRunBaseline(task.workspacePath, baseline);
  const manifest = manifestFor(task.id);
  const proof = liveProof(task, contract);
  if (!manifest || !isDeepStrictEqual(manifest.baseline, baseline) || !isDeepStrictEqual(manifest.contract, contract) ||
      manifest.expectedTree !== proof.tree || !isDeepStrictEqual(manifest.inputs, versions(sourcesFor(row)))) {
    throw new Error("直接依赖或已验收的内容发生变化，未应用");
  }
  return proof.version;
}

export function runEvidence(row: RunTaskRow): RunTaskInfo["evidence"] {
  if (!row.contract_json || !row.task_id) return;
  const manifest = manifestFor(row.task_id);
  if (!manifest) return;
  const point = readCheckpoint(row.task_id);
  return {
    baseRef: manifest.baseline.head, commitSha: point?.commitSha, delivery: point?.delivery,
    passedChecks: point?.passedChecks ?? 0, totalChecks: point?.totalChecks ?? 0,
    inputs: manifest.inputs.map(({ id, version }) => ({ id, version }))
  };
}
