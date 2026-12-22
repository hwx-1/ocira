import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { daemonRpc } from "../lib/daemon-rpc";
import {
  aggregateGroupChanges,
  buildWorkerDiffSnapshot,
  selectDiffCandidateWorkers,
  type GroupWorkerDiffPayload,
  type GroupWorkerDiffSnapshot
} from "../lib/group-changes";
import type { BotInfo, WorkerInfo } from "../lib/workspace-types";

const MAX_CONCURRENCY = 4;

/**
 * 集中拉取当前群内各 Bot 独立 worktree 沙箱的代码改动，供顶部「变更文件」角标与集中审阅面板共用。
 */
export function useGroupChanges(params: {
  groupId: string | null;
  workers: WorkerInfo[];
  bots: Map<string, BotInfo>;
  enabled: boolean;
}) {
  const { groupId, workers, bots, enabled } = params;
  const [snapshots, setSnapshots] = useState<GroupWorkerDiffSnapshot[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const requestSeqRef = useRef(0);

  const candidates = useMemo(() => selectDiffCandidateWorkers(workers, 20), [workers]);
  const fingerprint = useMemo(
    () =>
      candidates
        .map((w) => `${w.id}:${w.taskId ?? ""}:${w.state}:${w.round}:${w.updatedAt ?? 0}`)
        .join("|"),
    [candidates]
  );

  const candidatesRef = useRef(candidates);
  candidatesRef.current = candidates;
  const botsRef = useRef(bots);
  botsRef.current = bots;

  const refresh = useCallback(async () => {
    const list = candidatesRef.current;
    if (!groupId || !enabled || list.length === 0) {
      setSnapshots([]);
      setError(null);
      setLoading(false);
      return;
    }
    const seq = ++requestSeqRef.current;
    setLoading(true);
    setError(null);
    const results: GroupWorkerDiffSnapshot[] = [];
    let cursor = 0;
    const workerCount = Math.min(MAX_CONCURRENCY, list.length);
    await Promise.all(
      Array.from({ length: workerCount }, async () => {
        while (cursor < list.length) {
          const item = list[cursor++];
          if (!item.taskId) continue;
          try {
            const res = await daemonRpc.request<GroupWorkerDiffPayload>("worktree.diff", {
              taskId: item.taskId
            });
            const botName = (item.botId ? botsRef.current.get(item.botId)?.name : undefined) ?? item.id;
            results.push(buildWorkerDiffSnapshot(item, botName, res));
          } catch {
            // 已释放/已清理或无工作树的旧 worker 静默跳过
          }
        }
      })
    );
    if (seq !== requestSeqRef.current) return;
    setSnapshots(results);
    setLoading(false);
  }, [groupId, enabled]);

  useEffect(() => {
    void refresh();
  }, [refresh, fingerprint]);

  const activeSummary = useMemo(
    () => aggregateGroupChanges(snapshots, { includeApplied: false }),
    [snapshots]
  );

  return {
    snapshots,
    loading,
    error,
    refresh,
    activeSummary
  };
}
