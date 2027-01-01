import { primaryFileStatus } from "../components/changes/change-file-tree";
import { useMemo, useRef } from "react";
import { useRepoChanges, type ChangesSource } from "../lib/useRepoChanges";
import { isSystemNodeId, type TaskDetail, type TaskSummary } from "../lib/workspace-types";
import type { FileChangeStat } from "../components/thread/ActivityLog";
import { classifyToolLabel } from "../components/thread/activity-model";

const EMPTY_FILE_STATS: FileChangeStat[] = [];
const EMPTY_TARGETS: string[] = [];

/** 逐项比较路径内容：流式期间 detail 每 32ms 重建，内容未变时沿用上一份数组 */
function sameStrings(a: readonly string[], b: readonly string[]): boolean {
  return a === b || (a.length === b.length && a.every((entry, i) => entry === b[i]));
}

function sameFileStats(a: readonly FileChangeStat[], b: readonly FileChangeStat[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  return a.every((x, i) => {
    const y = b[i];
    return x === y || (x.path === y.path && x.status === y.status && x.additions === y.additions && x.deletions === y.deletions);
  });
}

/** Feed the thread and inspector from one list-only subscription. */
export function useTaskFiles(task: TaskSummary | null, detail?: TaskDetail) {
  const effectiveWorktreePath = detail?.worktree?.worktreePath ?? task?.worktreePath;
  const effectiveBaseRef = detail?.worktree?.baseRef ?? task?.baseRef ?? undefined;
  const isWorktreeTask = task?.isolation === "worktree" && Boolean(effectiveWorktreePath);
  const changesSource = useMemo<ChangesSource | null>(() => {
    if (!task) return null;
    if (isWorktreeTask && effectiveWorktreePath) {
      return { kind: "worktree", cwd: effectiveWorktreePath, taskId: task.id, baseRef: effectiveBaseRef };
    }
    return task.workspacePath ? { kind: "local", cwd: task.workspacePath } : null;
  }, [task?.id, isWorktreeTask, effectiveWorktreePath, effectiveBaseRef, task?.workspacePath]);
  // The thread only needs file statistics, not a full preview of the first file.
  const repoChanges = useRepoChanges(changesSource, true, { listOnly: true });

  /** 提取当前对话实际编辑过的文件路径集合（用于本地目录模式下严格隔离其他对话的改动） */
  const editedTargets = useMemo(() => {
    const targets: string[] = [];
    const seen = new Set<string>();
    const add = (raw?: string) => {
      const norm = raw?.trim().replace(/\\/g, "/").replace(/^\.\//, "");
      if (!norm || seen.has(norm)) return;
      seen.add(norm);
      targets.push(norm);
    };
    for (const node of Object.values(detail?.nodes ?? {})) {
      if (isSystemNodeId(node.nodeId)) continue;
      for (const step of node.steps ?? []) {
        if (step.kind !== "tool") continue;
        const info = classifyToolLabel(step.label);
        if (info.category === "edit" && info.target) add(info.target);
      }
    }
    for (const item of detail?.items ?? []) {
      if (item.kind === "approval" && item.approval.actionType === "fs.writeFile" && item.approved === true) {
        add(item.approval.payload.filePath);
      }
    }
    return targets;
  }, [detail?.nodes, detail?.items]);
  // detail.nodes / detail.items 每帧换引用，但编辑过的文件路径集合通常不变：
  // 内容相同时复用上一份数组，避免下面的 useMemo 逐帧重算并产出新数组打断 TurnSection 的 memo
  const targetsRef = useRef<string[]>(EMPTY_TARGETS);
  if (!sameStrings(targetsRef.current, editedTargets)) targetsRef.current = editedTargets;
  const ownEditedTargets = targetsRef.current;

  // worktree 模式天然隔离；本地目录模式严格只展示当前对话实际改过的文件，不混入其他对话改动
  const stats = useMemo<FileChangeStat[]>(() => {
    if (!task) return EMPTY_FILE_STATS;
    const rawFiles = (repoChanges.changes?.files ?? []).map((f) => ({
      path: f.path,
      status: primaryFileStatus(f),
      additions: f.additions ?? 0,
      deletions: f.deletions ?? 0
    }));
    if (isWorktreeTask) return rawFiles;
    if (ownEditedTargets.length === 0) return EMPTY_FILE_STATS;
    const wsNorm = (task.workspacePath || "").replace(/\\/g, "/").replace(/\/+$/, "");
    return rawFiles.filter((f) => {
      const rel = f.path.replace(/\\/g, "/").replace(/^\.\//, "");
      return ownEditedTargets.some((t) => {
        const cleanT = wsNorm && t.startsWith(`${wsNorm}/`) ? t.slice(wsNorm.length + 1) : t;
        return rel === cleanT || rel.endsWith(`/${cleanT}`) || cleanT.endsWith(`/${rel}`);
      });
    });
  }, [repoChanges.changes?.files, isWorktreeTask, ownEditedTargets, task?.workspacePath, task?.id]);
  // 即使重算（例如 rawFiles 新建对象），内容等价时仍返回上一份数组，保证调用方 prop 引用稳定
  const statsRef = useRef<FileChangeStat[]>(EMPTY_FILE_STATS);
  if (!sameFileStats(statsRef.current, stats)) statsRef.current = stats;
  return statsRef.current;
}
