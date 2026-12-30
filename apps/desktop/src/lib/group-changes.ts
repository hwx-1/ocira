import { gitStatusLabel } from "./git-status";
import { parseUnifiedDiff, type ParsedDiffFile } from "./unified-diff";
import type { WorkerInfo } from "./workspace-types";

export interface GroupWorkerDiffPayload {
  taskId: string;
  branch: string | null;
  state: string;
  changedFiles: number;
  diffStat: string;
  diff: string;
  totalAdditions?: number;
  totalDeletions?: number;
  files?: Array<{
    path: string;
    status?: string;
    additions?: number;
    deletions?: number;
    conflict?: boolean;
    truncated?: boolean;
  }>;
}

type ChangeStatus = Exclude<ReturnType<typeof gitStatusLabel>, "U"> | "?";
type ChangeFile = ParsedDiffFile & { status?: ChangeStatus; incomplete?: boolean };

export interface GroupWorkerDiffSnapshot {
  worker: WorkerInfo;
  botId: string | null;
  botName: string;
  taskId: string;
  branch: string | null;
  worktreeState: string;
  changedFiles: number;
  additions: number;
  deletions: number;
  diffStat: string;
  parsedFiles: ChangeFile[];
}

export interface GroupAggregatedFileTouch {
  workerId: string;
  taskId: string;
  botId: string | null;
  botName: string;
  branch: string | null;
  round: number;
  worktreeState: string;
  workerState: WorkerInfo["state"];
  additions: number;
  deletions: number;
  file: ChangeFile;
}

export interface GroupAggregatedFile {
  path: string;
  status: ChangeStatus;
  totalAdditions: number;
  totalDeletions: number;
  /** 同一文件被多个待应用（active）工作树同时修改时标记跨分支重叠 */
  hasConflict: boolean;
  touches: GroupAggregatedFileTouch[];
}

export interface GroupWorktreeSummary {
  key: string;
  taskId: string;
  workerId: string;
  botId: string | null;
  botName: string;
  branch: string | null;
  round: number;
  worktreeState: string;
  workerState: WorkerInfo["state"];
  changedFiles: number;
  additions: number;
  deletions: number;
  overlapPaths: string[];
  snapshot: GroupWorkerDiffSnapshot;
}

export interface GroupChangesSummary {
  totalFiles: number;
  totalAdditions: number;
  totalDeletions: number;
  activeWorktreeCount: number;
  /** @deprecated 请优先使用 activeWorktreeCount */
  activeSandboxCount: number;
  conflictFileCount: number;
  files: GroupAggregatedFile[];
}

export function worktreeKeyOf(snap: Pick<GroupWorkerDiffSnapshot, "taskId"> & { worker: Pick<WorkerInfo, "id"> }): string {
  return `${snap.taskId}:${snap.worker.id}`;
}

export function computeWorktreeOverlap(
  target: GroupWorkerDiffSnapshot,
  allSnapshots: readonly GroupWorkerDiffSnapshot[]
): string[] {
  if (target.worktreeState !== "active") return [];
  const otherPaths = new Set<string>();
  for (const snap of allSnapshots) {
    if (snap.worktreeState !== "active" || snap.taskId === target.taskId) continue;
    for (const file of snap.parsedFiles) otherPaths.add(file.path);
  }
  return target.parsedFiles.map((file) => file.path).filter((filePath) => otherPaths.has(filePath));
}

/**
 * 列出群内有文件改动的工作树分支列表（Codex 分支级交付模型）：
 * - 待应用（active）优先于历史已应用/已丢弃；
 * - 同状态按最近更新时间与轮次降序；
 * - 计算每个活跃工作树与其他活跃工作树的重叠文件路径。
 */
export function listGroupWorktrees(
  snapshots: readonly GroupWorkerDiffSnapshot[],
  options: { includeApplied?: boolean; botFilter?: string | "all" } = {}
): GroupWorktreeSummary[] {
  const includeApplied = options.includeApplied === true;
  const botFilter = options.botFilter ?? "all";
  const visible = snapshots.filter((snap) => {
    if (snap.parsedFiles.length === 0) return false;
    if (!includeApplied && snap.worktreeState !== "active") return false;
    if (botFilter !== "all" && snap.botId !== botFilter) return false;
    return true;
  });
  return visible
    .map((snap): GroupWorktreeSummary => ({
      key: worktreeKeyOf(snap),
      taskId: snap.taskId,
      workerId: snap.worker.id,
      botId: snap.botId,
      botName: snap.botName,
      branch: snap.branch,
      round: snap.worker.round,
      worktreeState: snap.worktreeState,
      workerState: snap.worker.state,
      changedFiles: snap.changedFiles,
      additions: snap.additions,
      deletions: snap.deletions,
      overlapPaths: computeWorktreeOverlap(snap, snapshots),
      snapshot: snap
    }))
    .sort((a, b) => {
      const aActive = a.worktreeState === "active" ? 1 : 0;
      const bActive = b.worktreeState === "active" ? 1 : 0;
      if (aActive !== bActive) return bActive - aActive;
      const aTime = a.snapshot.worker.updatedAt ?? a.snapshot.worker.createdAt;
      const bTime = b.snapshot.worker.updatedAt ?? b.snapshot.worker.createdAt;
      if (aTime !== bTime) return bTime - aTime;
      return b.round - a.round;
    });
}

function inferFileStatus(file: ChangeFile): ChangeStatus {
  if (file.status) return file.status;
  const bodyLines = file.lines.filter((l) => l.kind !== "meta");
  if (file.deletions === 0 && file.additions > 0 && bodyLines.every((l) => l.kind === "add")) {
    return "A";
  }
  if (file.additions === 0 && file.deletions > 0 && bodyLines.every((l) => l.kind === "del")) {
    return "D";
  }
  return "M";
}

export function buildWorkerDiffSnapshot(
  worker: WorkerInfo,
  botName: string,
  payload: GroupWorkerDiffPayload
): GroupWorkerDiffSnapshot {
  // The patch is size-limited. Keep Git's file list even for binary or omitted hunks.
  const parsedFiles: ChangeFile[] = payload.diff ? parseUnifiedDiff(payload.diff) : [];
  const byPath = new Map(parsedFiles.map(file => [file.path, file]));
  for (const meta of payload.files ?? []) {
    if (!meta.path) continue;
    const file: ChangeFile = byPath.get(meta.path) ?? { path: meta.path, lines: [], additions: 0, deletions: 0 };
    if (!byPath.has(meta.path)) {
      parsedFiles.push(file);
      byPath.set(meta.path, file);
    }
    if (meta.conflict) file.status = "!";
    else if (meta.status?.trim()) {
      const status = gitStatusLabel(meta.status);
      file.status = status === "U" ? "?" : status;
    }
    if (meta.truncated || (meta.additions ?? 0) > file.additions || (meta.deletions ?? 0) > file.deletions) {
      file.incomplete = true;
      file.additions = Math.max(file.additions, meta.additions ?? 0);
      file.deletions = Math.max(file.deletions, meta.deletions ?? 0);
    }
  }
  let additions = 0;
  let deletions = 0;
  if (parsedFiles.length > 0) {
    for (const f of parsedFiles) {
      additions += f.additions;
      deletions += f.deletions;
    }
  } else {
    additions = payload.totalAdditions ?? 0;
    deletions = payload.totalDeletions ?? 0;
  }
  return {
    worker,
    botId: worker.botId ?? null,
    botName,
    taskId: payload.taskId,
    branch: payload.branch ?? worker.branchName ?? null,
    worktreeState: payload.state || "active",
    changedFiles: Math.max(payload.changedFiles ?? 0, parsedFiles.length),
    additions,
    deletions,
    diffStat: payload.diffStat ?? "",
    parsedFiles
  };
}

/**
 * 聚合并筛选群内各成员独立工作树分支的修改文件：
 * - 支持按具体工作树分支（worktreeKey）、成员（botFilter）、状态（仅待应用 / 全部）、路径/分支关键词过滤；
 * - 同一文件若被多个 active 工作树改动，自动标出跨分支重叠（hasConflict）。
 */
export function aggregateGroupChanges(
  snapshots: GroupWorkerDiffSnapshot[],
  options: {
    botFilter?: string | "all";
    worktreeKey?: string | "all";
    includeApplied?: boolean;
    query?: string;
  } = {}
): GroupChangesSummary {
  const botFilter = options.botFilter ?? "all";
  const worktreeKey = options.worktreeKey ?? "all";
  const includeApplied = options.includeApplied === true;
  const query = (options.query ?? "").trim().toLowerCase();

  const visibleSnapshots = snapshots.filter((snap) => {
    if (snap.parsedFiles.length === 0) return false;
    if (!includeApplied && snap.worktreeState !== "active") return false;
    if (worktreeKey !== "all" && worktreeKeyOf(snap) !== worktreeKey) return false;
    if (botFilter !== "all" && snap.botId !== botFilter) return false;
    return true;
  });

  const byPath = new Map<string, GroupAggregatedFile>();
  const activeWorktrees = new Set<string>();

  for (const snap of visibleSnapshots) {
    if (snap.worktreeState === "active") activeWorktrees.add(snap.taskId);
    for (const file of snap.parsedFiles) {
      if (
        query &&
        !file.path.toLowerCase().includes(query) &&
        !snap.botName.toLowerCase().includes(query) &&
        !(snap.branch ?? "").toLowerCase().includes(query)
      ) {
        continue;
      }
      const touch: GroupAggregatedFileTouch = {
        workerId: snap.worker.id,
        taskId: snap.taskId,
        botId: snap.botId,
        botName: snap.botName,
        branch: snap.branch,
        round: snap.worker.round,
        worktreeState: snap.worktreeState,
        workerState: snap.worker.state,
        additions: file.additions,
        deletions: file.deletions,
        file
      };
      const existing = byPath.get(file.path);
      if (existing) {
        // Different worktrees can add and remove the same path.
        if (existing.status !== inferFileStatus(file)) {
          existing.status = file.status === "!" || existing.status === "!" ? "!" : "M";
        }
        existing.touches.push(touch);
        existing.totalAdditions += file.additions;
        existing.totalDeletions += file.deletions;
      } else {
        byPath.set(file.path, {
          path: file.path,
          status: inferFileStatus(file),
          totalAdditions: file.additions,
          totalDeletions: file.deletions,
          hasConflict: false,
          touches: [touch]
        });
      }
    }
  }

  let totalAdditions = 0;
  let totalDeletions = 0;
  let conflictFileCount = 0;
  const files = [...byPath.values()]
    .map((item) => {
      const activeTouchCount = new Set(
        item.touches.filter((t) => t.worktreeState === "active").map((t) => t.taskId)
      ).size;
      const hasConflict = activeTouchCount > 1;
      if (hasConflict) conflictFileCount++;
      totalAdditions += item.totalAdditions;
      totalDeletions += item.totalDeletions;
      return {
        ...item,
        hasConflict,
        touches: [...item.touches].sort((a, b) => {
          if (a.worktreeState === "active" && b.worktreeState !== "active") return -1;
          if (a.worktreeState !== "active" && b.worktreeState === "active") return 1;
          return b.round - a.round;
        })
      };
    })
    .sort((a, b) => {
      if (a.hasConflict !== b.hasConflict) return a.hasConflict ? -1 : 1;
      return a.path.localeCompare(b.path);
    });

  return {
    totalFiles: files.length,
    totalAdditions,
    totalDeletions,
    activeWorktreeCount: activeWorktrees.size,
    activeSandboxCount: activeWorktrees.size,
    conflictFileCount,
    files
  };
}

/** 从群成员的 worker 列表挑选值得拉取 diff 的候选（按 taskId 去重、优先未释放与最近轮次） */
export function selectDiffCandidateWorkers(workers: WorkerInfo[], limit = 16): WorkerInfo[] {
  const seenTask = new Set<string>();
  const sorted = [...workers].sort((a, b) => {
    const aActive = a.state !== "released" ? 1 : 0;
    const bActive = b.state !== "released" ? 1 : 0;
    if (aActive !== bActive) return bActive - aActive;
    return (b.updatedAt ?? b.createdAt) - (a.updatedAt ?? a.createdAt);
  });
  const out: WorkerInfo[] = [];
  for (const w of sorted) {
    if (!w.taskId || !w.worktreePath) continue;
    if (seenTask.has(w.taskId)) continue;
    seenTask.add(w.taskId);
    out.push(w);
    if (out.length >= limit) break;
  }
  return out;
}
