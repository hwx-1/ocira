/**
 * Git 协同操作记录基础（RFC-001 §4.3、§4.5、§6、§7）。
 *
 * 本模块只提供「与存储无关」的账本能力：
 * - planId / targetKey / 第二确认令牌的确定性派生（同输入稳定，前后端同口径）；
 * - 状态机校验（复用 `@myagent/protocol-sdk` 的 allowed transitions）；
 * - 幂等命中判定（同 planId 已执行 → 返回既有回执，绝不重放 Git）；
 * - 一份内存实现（供单测与未接 DB 的调用方）以及供 SQLite 层实现的 `OperationJournal` 接口。
 *
 * 真正的表结构（db/schema/git-collab.ts + sqlite 迁移）由后端按 RFC §6 落地，本文件不建表。
 */
import { randomUUID } from "node:crypto";
import {
  SECOND_CONFIRM_PREFIX,
  canReconcileOpState,
  canTransitionOpState,
  isReplayableOpState,
  type ExecutionOrigin,
  type GitAction,
  type GitOperationReceipt,
  type GitOperationTargetReceipt,
  type OpState,
  type TargetStatus
} from "@myagent/protocol-sdk";
import { GitCollabError } from "./errors.js";
import { sha256Hex } from "./repository.js";

/** 稳定键排序序列化，保证同输入 planId 稳定（对象键顺序无关）。 */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return `[${value.map(item => canonicalJson(item)).join(",")}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(",")}}`;
}

/** planId = sha256(action + "\0" + fingerprint + "\0" + canonicalRequest)（§4.5）。 */
export function computePlanId(action: GitAction, fingerprint: string, canonicalRequest: unknown): string {
  return sha256Hex(`${action}\0${fingerprint}\0${canonicalJson(canonicalRequest)}`);
}

/** targetKey = sha256(worktreePath + "\0" + branch).slice(0,16)（§2.1）。 */
export function computeTargetKey(worktreePath: string, branch: string): string {
  return sha256Hex(`${worktreePath}\0${branch}`).slice(0, 16);
}

/** 第二确认令牌 = sha256("confirm2:" + fingerprint)（§3.2；服务端重算比对，不单独存库）。 */
export function computeSecondConfirmToken(fingerprint: string): string {
  return sha256Hex(SECOND_CONFIRM_PREFIX + fingerprint);
}

export function verifySecondConfirmToken(fingerprint: string, token: string | undefined | null): boolean {
  if (!token) return false;
  return computeSecondConfirmToken(fingerprint) === token;
}

export function newOperationId(): string {
  return `op_${randomUUID()}`;
}

/* ------------------------------------------------------------------ */
/* 账本记录模型（与 RFC §6 表字段一一对应）                               */
/* ------------------------------------------------------------------ */

export interface GitOperationRecord {
  id: string;
  planId: string;
  repoId: string;
  action: GitAction;
  planFingerprint: string;
  /** 规范化请求（targets/paths/message/options），用于执行前重算指纹 */
  requestJson: string;
  state: OpState;
  approvalId: string | null;
  origin: ExecutionOrigin;
  taskId: string | null;
  resultJson: string | null;
  createdAt: number;
  updatedAt: number;
  finishedAt: number | null;
}

export interface GitOperationTargetRecord {
  operationId: string;
  targetKey: string;
  worktreePath?: string;
  branch?: string;
  status: TargetStatus;
  beforeSha?: string | null;
  afterSha?: string | null;
  errorCode?: string | null;
  errorMessage?: string | null;
  resultJson?: string | null;
  updatedAt: number;
}

export interface CreateOperationInput {
  planId: string;
  repoId: string;
  action: GitAction;
  planFingerprint: string;
  requestJson: string;
  state?: "planned" | "approved" | "executing";
  approvalId?: string | null;
  origin?: ExecutionOrigin;
  taskId?: string | null;
  now?: number;
}

/** SQLite 层需实现的账本接口（RFC §6 四张表的最小读写面）。 */
export interface OperationJournal {
  findById(id: string): GitOperationRecord | undefined;
  findByPlanId(planId: string): GitOperationRecord | undefined;
  insert(record: GitOperationRecord): void;
  updateState(id: string, state: OpState, patch?: { approvalId?: string | null; resultJson?: string | null; finishedAt?: number | null; now?: number }): void;
  listTargets(operationId: string): GitOperationTargetRecord[];
  upsertTarget(target: GitOperationTargetRecord): void;
}

/** 纯内存实现：单测、无 DB 场景与契约验证用。 */
export class InMemoryOperationJournal implements OperationJournal {
  readonly operations = new Map<string, GitOperationRecord>();
  readonly targets = new Map<string, Map<string, GitOperationTargetRecord>>();

  findById(id: string): GitOperationRecord | undefined {
    return this.operations.get(id);
  }

  findByPlanId(planId: string): GitOperationRecord | undefined {
    for (const record of this.operations.values()) {
      if (record.planId === planId) return record;
    }
    return undefined;
  }

  insert(record: GitOperationRecord): void {
    if (this.findByPlanId(record.planId)) {
      throw new GitCollabError("INTERNAL", "同一 planId 的操作记录已存在");
    }
    this.operations.set(record.id, { ...record });
  }

  updateState(
    id: string,
    state: OpState,
    patch: { approvalId?: string | null; resultJson?: string | null; finishedAt?: number | null; now?: number } = {}
  ): void {
    const current = this.operations.get(id);
    if (!current) throw new GitCollabError("OPERATION_NOT_FOUND", "操作记录不存在");
    if (!canTransitionOpState(current.state, state) && current.state !== state) {
      throw new GitCollabError("OPERATION_STATE_INVALID", `操作状态不能从 ${current.state} 变为 ${state}`);
    }
    const now = patch.now ?? Date.now();
    this.operations.set(id, {
      ...current,
      state,
      approvalId: patch.approvalId === undefined ? current.approvalId : patch.approvalId,
      resultJson: patch.resultJson === undefined ? current.resultJson : patch.resultJson,
      updatedAt: now,
      finishedAt: patch.finishedAt === undefined
        ? (state === "done" || state === "failed" || state === "aborted" ? now : current.finishedAt)
        : patch.finishedAt
    });
  }

  listTargets(operationId: string): GitOperationTargetRecord[] {
    return [...(this.targets.get(operationId)?.values() ?? [])];
  }

  upsertTarget(target: GitOperationTargetRecord): void {
    const bucket = this.targets.get(target.operationId) ?? new Map<string, GitOperationTargetRecord>();
    bucket.set(target.targetKey, { ...target });
    this.targets.set(target.operationId, bucket);
  }
}

/* ------------------------------------------------------------------ */
/* 执行准入与幂等                                                       */
/* ------------------------------------------------------------------ */

export interface BeginExecutionInput {
  planId: string;
  repoId: string;
  action: GitAction;
  planFingerprint: string;
  requestJson: string;
  origin?: ExecutionOrigin;
  approvalId?: string | null;
  taskId?: string | null;
  now?: number;
  /** 计划过期时间戳（createdAt + 10min）；now > expiresAt → PLAN_EXPIRED */
  expiresAt?: number;
}

export type BeginExecutionResult =
  | { replayed: true; receipt: GitOperationReceipt }
  | { replayed: false; operationId: string; record: GitOperationRecord };

/**
 * 在锁内调用：同 planId 已有非 planned/approved 记录 → 直接返回既有回执（replayed=true），
 * 不再次执行任何 Git；否则新建 executing 记录并返回 operationId。
 */
export function beginExecution(journal: OperationJournal, input: BeginExecutionInput): BeginExecutionResult {
  const now = input.now ?? Date.now();
  const existing = journal.findByPlanId(input.planId);
  if (existing) return replayOrReject(journal, existing, input);
  if (input.expiresAt !== undefined && now > input.expiresAt) {
    throw new GitCollabError("PLAN_EXPIRED", "计划已过期，请重新生成计划");
  }
  const record: GitOperationRecord = {
    id: newOperationId(),
    planId: input.planId,
    repoId: input.repoId,
    action: input.action,
    planFingerprint: input.planFingerprint,
    requestJson: input.requestJson,
    state: "executing",
    approvalId: input.approvalId ?? null,
    origin: input.origin ?? "desktop",
    taskId: input.taskId ?? null,
    resultJson: null,
    createdAt: now,
    updatedAt: now,
    finishedAt: null
  };
  journal.insert(record);
  return { replayed: false, operationId: record.id, record };
}

function replayOrReject(journal: OperationJournal, existing: GitOperationRecord, input: BeginExecutionInput): BeginExecutionResult {
  if (existing.planFingerprint !== input.planFingerprint || existing.action !== input.action) {
    throw new GitCollabError("PLAN_STALE", "计划指纹与既有记录不一致，请重新核对后生成新计划");
  }
  if (existing.state === "planned" || existing.state === "approved") {
    if (input.expiresAt !== undefined && (input.now ?? Date.now()) > input.expiresAt) {
      throw new GitCollabError("PLAN_EXPIRED", "计划已过期，请重新生成计划");
    }
    journal.updateState(existing.id, "executing", { now: input.now });
    return { replayed: false, operationId: existing.id, record: journal.findById(existing.id)! };
  }
  if (!isReplayableOpState(existing.state)) {
    throw new GitCollabError("OPERATION_STATE_INVALID", `操作状态 ${existing.state} 不可执行`);
  }
  return { replayed: true, receipt: buildReceipt(journal, existing, true) };
}

/** 由账本记录装配回执（replayed 标记幂等命中）。 */
export function buildReceipt(journal: OperationJournal, record: GitOperationRecord, replayed = false): GitOperationReceipt {
  const targets: GitOperationTargetReceipt[] = journal.listTargets(record.id).map(target => {
    let extra: Record<string, unknown> = {};
    if (target.resultJson) {
      try {
        const parsed = JSON.parse(target.resultJson);
        if (parsed && typeof parsed === "object") extra = parsed as Record<string, unknown>;
      } catch {
        extra = {};
      }
    }
    return {
      targetKey: target.targetKey,
      ...(target.worktreePath ? { worktreePath: target.worktreePath } : {}),
      ...(target.branch ? { branch: target.branch } : {}),
      status: target.status,
      ...(target.beforeSha ? { beforeSha: target.beforeSha } : {}),
      ...(target.afterSha ? { afterSha: target.afterSha } : {}),
      ...extra,
      ...(target.errorCode
        ? { error: { code: target.errorCode as GitOperationTargetReceipt["error"] extends infer E ? (E extends { code: infer C } ? C : never) : never, message: target.errorMessage ?? target.errorCode } }
        : {}),
      retryable: extra.retryable === true
    } as GitOperationTargetReceipt;
  });
  let finishedAt: number | undefined;
  if (record.finishedAt !== null) finishedAt = record.finishedAt;
  return {
    operationId: record.id,
    planId: record.planId,
    action: record.action,
    state: record.state,
    targets,
    startedAt: record.createdAt,
    ...(finishedAt !== undefined ? { finishedAt } : {}),
    ...(replayed ? { replayed: true } : {})
  };
}

/** 记录单目标回执（逐目标更新，不改变整体状态）。 */
export function recordTargetResult(
  journal: OperationJournal,
  operationId: string,
  target: Omit<GitOperationTargetRecord, "operationId" | "updatedAt"> & { updatedAt?: number }
): void {
  const record = journal.findById(operationId);
  if (!record) throw new GitCollabError("OPERATION_NOT_FOUND", "操作记录不存在");
  journal.upsertTarget({
    ...target,
    operationId,
    updatedAt: target.updatedAt ?? Date.now()
  });
}

/**
 * 汇总整体终态：任一目标 uncertain → uncertain；任一 failed → failed；全部 done → done。
 * `skipped` 目标不计为失败（映射为 not_run，见 §7.2）。
 */
export function finalizeOperation(
  journal: OperationJournal,
  operationId: string,
  options: { resultJson?: string | null; now?: number } = {}
): GitOperationRecord {
  const record = journal.findById(operationId);
  if (!record) throw new GitCollabError("OPERATION_NOT_FOUND", "操作记录不存在");
  const targets = journal.listTargets(operationId);
  const statuses = targets.map(target => target.status);
  const state: OpState = statuses.includes("uncertain")
    ? "uncertain"
    : statuses.includes("failed")
      ? "failed"
      : "done";
  const now = options.now ?? Date.now();
  journal.updateState(operationId, state, { resultJson: options.resultJson, now });
  return journal.findById(operationId)!;
}

/** 取消/作废（`git.approvalCancel`：只改账本，无 Git 副作用）。 */
export function abortOperation(journal: OperationJournal, operationId: string, now = Date.now()): GitOperationRecord {
  const record = journal.findById(operationId);
  if (!record) throw new GitCollabError("OPERATION_NOT_FOUND", "操作记录不存在");
  if (!canTransitionOpState(record.state, "aborted") && record.state !== "aborted") {
    throw new GitCollabError("OPERATION_STATE_INVALID", `操作状态 ${record.state} 不可取消`);
  }
  if (record.state !== "aborted") journal.updateState(operationId, "aborted", { now });
  return journal.findById(operationId)!;
}

/** 仅 uncertain 可核对落定（§4.5、§7.1）。 */
export function assertReconcilable(journal: OperationJournal, operationId: string, expectedPlanFingerprint?: string): GitOperationRecord {
  const record = journal.findById(operationId);
  if (!record) throw new GitCollabError("OPERATION_NOT_FOUND", "操作记录不存在");
  if (!canReconcileOpState(record.state)) {
    throw new GitCollabError("OPERATION_STATE_INVALID", `仅 uncertain 状态可核对，当前为 ${record.state}`);
  }
  if (expectedPlanFingerprint && expectedPlanFingerprint !== record.planFingerprint) {
    throw new GitCollabError("PLAN_STALE", "计划指纹与账本不一致");
  }
  return record;
}

export function rejectTerminalMutation(record: GitOperationRecord): void {
  if (record.state === "done" || record.state === "failed" || record.state === "aborted") {
    throw new GitCollabError("OPERATION_STATE_INVALID", `操作已处于终态 ${record.state}`);
  }
}
