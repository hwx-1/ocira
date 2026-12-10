import React, { useCallback, useEffect, useState } from "react";
import { Loader2, RefreshCw } from "lucide-react";
import type { WorktreeDiffResult } from "@myagent/protocol-sdk";
import { daemonRpc } from "../../lib/daemon-rpc";
import type { TaskSummary } from "../../lib/workspace-types";
import { DiffAnnotator } from "../DiffAnnotator";

interface DiffPaneProps {
  paneId: string;
  taskId?: string;
  /** 任务摘要：用于判断是否隔离工作树、是否仍在执行 */
  task?: TaskSummary;
  visible: boolean;
}

/** 变更审阅 pane：拉取任务工作树 diff，行级批注后回灌给 Agent（同任务续跑） */
export function DiffPane({ taskId, task }: DiffPaneProps) {
  const [state, setState] = useState<{ loading: boolean; error: string | null; data: WorktreeDiffResult | null }>({
    loading: Boolean(taskId),
    error: null,
    data: null
  });
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);

  const load = useCallback(async () => {
    if (!taskId) return;
    setState((prev) => ({ ...prev, loading: true, error: null }));
    try {
      const data = await daemonRpc.request<WorktreeDiffResult>("worktree.diff", { taskId });
      setState({ loading: false, error: null, data });
    } catch (err) {
      setState({ loading: false, error: err instanceof Error ? err.message : String(err), data: null });
    }
  }, [taskId]);

  useEffect(() => {
    void load();
  }, [load]);

  // 任务跑完 / 状态变化后自动重新拉取
  useEffect(() => {
    if (task?.status) void load();
  }, [task?.status, task?.updatedAt, load]);

  const send = async (feedback: string) => {
    if (!taskId) return;
    setBusy(true);
    setNotice(null);
    try {
      await daemonRpc.request("task.followUp", { taskId, prompt: feedback, attachmentIds: [] });
      setNotice("已回灌给 Agent，任务正在续跑");
    } catch (err) {
      setNotice(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  if (!taskId) {
    return (
      <div className="flex h-full items-center justify-center px-4 text-center text-xs text-fg-muted">
        在任务详情的「变更与审批」面板里点「在分屏中审阅」，把该任务的变更送到这里。
      </div>
    );
  }
  if (task && task.isolation !== "worktree") {
    return (
      <div className="flex h-full items-center justify-center px-4 text-center text-xs text-fg-muted">
        该任务不是隔离工作树，变更以审批卡片形式出现在任务详情里。
      </div>
    );
  }
  if (state.loading && !state.data) {
    return (
      <div className="flex h-full items-center justify-center gap-2 text-xs text-fg-muted">
        <Loader2 size={14} className="animate-spin" />
        正在读取变更…
      </div>
    );
  }
  if (state.error) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-2 px-4 text-center text-xs text-red">
        {state.error}
        <button type="button" className="rounded px-2 py-1 text-fg-muted hover:bg-hover" onClick={() => void load()}>
          重试
        </button>
      </div>
    );
  }

  const running = task?.status === "running" || task?.status === "queued";
  const discarded = task?.worktreeState === "discarded";

  return (
    <div className="flex h-full w-full min-h-0 flex-col">
      <div className="flex h-7 shrink-0 items-center gap-2 border-b border-line px-2 text-[11px] text-fg-muted">
        <span className="min-w-0 flex-1 truncate">
          {state.data?.branch ?? task?.branchName ?? taskId}
          {state.data ? ` · ${state.data.changedFiles} 个文件变更` : ""}
        </span>
        {notice && <span className="text-fg-faint">{notice}</span>}
        <button type="button" className="rounded p-0.5 hover:bg-hover" title="刷新变更" onClick={() => void load()}>
          {state.loading ? <Loader2 size={12} className="animate-spin" /> : <RefreshCw size={12} />}
        </button>
      </div>
      <div className="min-h-0 flex-1 overflow-auto">
        {state.data?.diff ? (
          <DiffAnnotator
            diffText={state.data.diff}
            onSubmit={send}
            submitLabel="回灌给 Agent"
            disabled={running || discarded}
            busy={busy}
            hint={running ? "任务执行中，本轮结束后才能回灌批注" : discarded ? "工作树已丢弃，无法回灌" : undefined}
          />
        ) : (
          <div className="flex h-full items-center justify-center px-4 text-xs text-fg-muted">这个任务还没有产生变更</div>
        )}
      </div>
    </div>
  );
}
