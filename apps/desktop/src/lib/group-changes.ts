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
  /** 同一文件被多个待应用（active）沙箱同时修改时标记潜在冲突 */
  hasConflict: boolean;
  touches: GroupAggregatedFileTouch[];
}

export interface GroupChangesSummary {
  totalFiles: number;
  totalAdditions: number;
  totalDeletions: number;
  activeSandboxCount: number;
  conflictFileCount: number;
  files: GroupAggregatedFile[];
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
 * 聚合并筛选群内所有 Bot 沙箱的修改文件：
 * - 支持按「仅待应用 / 全部含已应用」、指定 Bot、文件路径关键词过滤；
 * - 同一文件若被多个 active 沙箱改动，自动标出潜在合并冲突（hasConflict）。
 */
export function aggregateGroupChanges(
  snapshots: GroupWorkerDiffSnapshot[],
  options: {
    botFilter?: string | "all";
    includeApplied?: boolean;
    query?: string;
  } = {}
): GroupChangesSummary {
  const botFilter = options.botFilter ?? "all";
  const includeApplied = options.includeApplied === true;
  const query = (options.query ?? "").trim().toLowerCase();

  const visibleSnapshots = snapshots.filter((snap) => {
    if (snap.parsedFiles.length === 0) return false;
    if (!includeApplied && snap.worktreeState !== "active") return false;
    if (botFilter !== "all" && snap.botId !== botFilter) return false;
    return true;
  });

  const byPath = new Map<string, GroupAggregatedFile>();
  const activeSandboxes = new Set<string>();

  for (const snap of visibleSnapshots) {
    if (snap.worktreeState === "active") activeSandboxes.add(snap.taskId);
    for (const file of snap.parsedFiles) {
      if (query && !file.path.toLowerCase().includes(query) && !snap.botName.toLowerCase().includes(query)) {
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
        // Different sandboxes can add and remove the same path.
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
    activeSandboxCount: activeSandboxes.size,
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
