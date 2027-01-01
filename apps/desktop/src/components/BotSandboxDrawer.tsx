import { ChoiceCheck, ChoiceField } from "./Controls";
import React, { useCallback, useEffect, useMemo, useState } from "react";
import {
  Activity,
  Brain,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Circle,
  CircleX,
  ExternalLink,
  FileDiff,
  GitBranch,
  Loader2,
  MessageSquarePlus,
  Pause,
  Play,
  RefreshCw,
  Send,
  SlidersHorizontal,
  Square,
  Terminal,
  Trash2,
  X
} from "lucide-react";
import { useStore } from "zustand";
import type { CollabApi, GroupTaskStepItem } from "../hooks/useCollab";
import { extractStructuredSteps, useTaskDetailStream } from "../hooks/useTaskDetailStream";
import { daemonRpc } from "../lib/daemon-rpc";
import {
  relativeTime,
  type BotInfo,
  type GroupMemberState,
  type GroupMessageView,
  type WorkerInfo,
  type WorkerState
} from "../lib/workspace-types";
import { BotAvatar } from "./BotAvatar";
import { botVisualStateFromRuntime } from "../lib/bot-avatar-state";
import {
  formatDiffAnnotationsPrompt,
  parseUnifiedDiff,
  type DiffLineAnnotation
} from "../lib/unified-diff";
import { highlightCode, inferHighlightLangFromPath, SYNTAX_TOKEN_CLASS } from "../lib/code-highlight";
import { ActivityLog } from "./thread/ActivityLog";

const STATE_LABEL: Record<WorkerState, string> = {
  idle: "空闲",
  queued: "排队中",
  running: "工作中",
  awaiting_approval: "待审批",
  completed: "已完成",
  failed: "失败",
  cancelled: "已取消",
  waiting_input: "等待回答",
  interrupted: "已中断",
  released: "已释放"
};

const STATE_CHIP: Record<WorkerState, string> = {
  idle: "bg-active text-fg-muted",
  queued: "bg-active text-fg-muted",
  running: "bg-green-bg text-green",
  awaiting_approval: "bg-amber-bg text-amber",
  completed: "bg-green-bg text-green",
  failed: "bg-red-bg text-red",
  cancelled: "bg-active text-fg-muted",
  waiting_input: "bg-amber-bg text-amber",
  interrupted: "bg-active text-fg-muted",
  released: "bg-active text-fg-faint"
};

interface WorktreeDiffView {
  branch: string | null;
  state: string;
  changedFiles: number;
  diffStat: string;
  diff: string;
}

export interface BotSandboxDrawerProps {
  bot: BotInfo;
  collab: CollabApi;
  messages: GroupMessageView[];
  botWorkers: WorkerInfo[];
  initialWorkerId?: string | null;
  memberStatus?: GroupMemberState;
  embedded?: boolean;
  onClose: () => void;
  onOpenTask: (taskId: string) => void;
}

/** 仅查看所选 worker 的执行记录、变更和控制项。群聊讨论单独按消息定位。 */
export function BotSandboxDrawer({
  bot,
  collab,
  messages,
  botWorkers,
  initialWorkerId,
  memberStatus,
  embedded = false,
  onClose,
  onOpenTask
}: BotSandboxDrawerProps) {
  const [tab, setTab] = useState<"process" | "diff" | "control">("process");
  const [selectedWorkerId, setSelectedWorkerId] = useState<string | null>(
    () => initialWorkerId ?? botWorkers[0]?.id ?? null
  );
  const [diff, setDiff] = useState<WorktreeDiffView | null>(null);
  const [diffLoading, setDiffLoading] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [prompt, setPrompt] = useState("");
  const [overrideMode, setOverrideMode] = useState(false);
  const [rawLogsOpen, setRawLogsOpen] = useState(false);
  const [annotations, setAnnotations] = useState<DiffLineAnnotation[]>([]);
  const [activeAnnotateTarget, setActiveAnnotateTarget] = useState<{
    filePath: string;
    line: number;
    snippet: string;
  } | null>(null);
  const [annotateDraft, setAnnotateDraft] = useState("");
  const [collapsedFiles, setCollapsedFiles] = useState<Record<string, boolean>>({});

  // 切换 Bot 或外部指定 worker 时同步选中
  useEffect(() => {
    const nextWorker = initialWorkerId ?? botWorkers[0]?.id ?? null;
    setSelectedWorkerId((previous) => initialWorkerId ?? previous ?? nextWorker);
    setDiff(null);
    setError(null);
    setNotice(null);
    setAnnotations([]);
    setActiveAnnotateTarget(null);
    setAnnotateDraft("");
    setTab("process");
  }, [bot.id, initialWorkerId]);

  const worker = useMemo(
    () => selectedWorkerId ? botWorkers.find(w => w.id === selectedWorkerId) ?? null : botWorkers[0] ?? null,
    [selectedWorkerId, botWorkers]
  );

  // 选中 worker 后拉取其完整详情与转录
  useEffect(() => {
    if (worker?.id) {
      void collab.openWorker(worker.id).catch(() => undefined);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [worker?.id]);

  const detail = worker && collab.workerDetail?.worker.id === worker.id ? collab.workerDetail : null;
  const taskId = worker?.taskId ?? null;
  const taskStream = useStore(collab.streams, state => taskId ? state.progress[taskId] : undefined);
  const taskDetail = useTaskDetailStream(taskId);
  const structured = useMemo(() => extractStructuredSteps(taskDetail), [taskDetail]);

  // 提取该 Bot 当前任务的执行进度消息与步骤
  const botProgressMessages = useMemo(() => {
    return messages
      .filter((m) => m.botId === bot.id && (m.kind === "progress" || m.kind === "approval") && (taskId && m.taskId === taskId))
      .slice(-30);
  }, [messages, bot.id, taskId]);

  const steps = useMemo<GroupTaskStepItem[]>(() => {
    if (taskStream?.steps && taskStream.steps.length > 0) return taskStream.steps;
    const planMsg = [...botProgressMessages].reverse().find((m) => m.meta?.kind === "plan" && Array.isArray(m.meta?.steps));
    if (!planMsg) return [];
    const rawSteps = planMsg.meta?.steps as Array<{ id?: string; title?: string }>;
    const states = new Map<string, GroupTaskStepItem["status"]>();
    for (const pm of botProgressMessages) {
      const nid = typeof pm.meta?.nodeId === "string" ? pm.meta.nodeId : "";
      const st = typeof pm.meta?.status === "string" ? pm.meta.status : "";
      if (nid && (st === "running" || st === "completed" || st === "failed")) {
        states.set(nid, st);
      }
    }
    return rawSteps.map((s) => ({
      id: String(s.id ?? ""),
      title: String(s.title ?? s.id ?? ""),
      status: states.get(String(s.id ?? "")) ?? "pending"
    }));
  }, [taskStream?.steps, botProgressMessages]);

  const transcript = useMemo(() => (detail?.transcript ?? []).slice(-200), [detail?.transcript]);

  const isWorktreeWorker = Boolean(worker?.worktreePath || worker?.branchName);

  const loadDiff = useCallback(async () => {
    if (!worker?.taskId || !isWorktreeWorker) return;
    setDiffLoading(true);
    setError(null);
    try {
      const res = await daemonRpc.request<WorktreeDiffView & { taskId: string }>("worktree.diff", { taskId: worker.taskId });
      setDiff({ branch: res.branch, state: res.state, changedFiles: res.changedFiles, diffStat: res.diffStat, diff: res.diff });
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setDiffLoading(false);
    }
  }, [worker?.taskId, isWorktreeWorker]);

  // 切换到 Diff 标签时自动加载变更
  useEffect(() => {
    if (tab === "diff" && worker?.taskId && isWorktreeWorker && !diff && !diffLoading) {
      void loadDiff();
    }
  }, [tab, worker?.taskId, isWorktreeWorker, diff, diffLoading, loadDiff]);

  const runAction = async (key: string, fn: () => Promise<void>) => {
    setBusy(key);
    setError(null);
    setNotice(null);
    try {
      await fn();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(null);
    }
  };

  const effectiveState: WorkerState = worker?.state ?? memberStatus ?? "idle";
  const isBusyRound = effectiveState === "running" || effectiveState === "queued" || effectiveState === "awaiting_approval";
  const isReleased = worker?.state === "released";
  const parsedDiffFiles = useMemo(() => (diff?.diff ? parseUnifiedDiff(diff.diff) : []), [diff?.diff]);

  const addAnnotation = () => {
    if (!activeAnnotateTarget || !annotateDraft.trim()) return;
    setAnnotations((prev) => [
      ...prev,
      {
        id: `${activeAnnotateTarget.filePath}:${activeAnnotateTarget.line}:${Date.now()}`,
        filePath: activeAnnotateTarget.filePath,
        line: activeAnnotateTarget.line,
        snippet: activeAnnotateTarget.snippet,
        comment: annotateDraft.trim()
      }
    ]);
    setActiveAnnotateTarget(null);
    setAnnotateDraft("");
  };

  return (
    <div className={embedded ? "flex min-h-0 min-w-0 flex-1 flex-col bg-sidebar" : "flex w-[440px] shrink-0 flex-col bg-sidebar max-[1100px]:w-[360px]"}>
      {/* 头部：Bot 身份 + 独立沙箱标识 */}
      {!embedded && <div className="flex items-center gap-2.5 px-3.5 pt-3 pb-2">
        <BotAvatar avatar={bot.avatar} size="md" state={botVisualStateFromRuntime(effectiveState)} />
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-1.5">
            <span className="truncate text-[13px] font-semibold text-fg">{bot.name}</span>
            <span className={`inline-flex shrink-0 items-center gap-1 rounded-full px-2 py-0.5 text-[10.5px] font-medium ${STATE_CHIP[effectiveState]}`}>
              {effectiveState === "running" && <Loader2 size={10} className="animate-spin" />}
              {STATE_LABEL[effectiveState]}
            </span>
          </div>
          <div className="mt-0.5 flex items-center gap-1.5 text-[11px] text-fg-faint">
            <span className="truncate">{worker?.branchName ? `任务分支：${worker.branchName}` : worker ? "直连本地（共享当前分支）" : "成员运行记录"}</span>
          </div>
        </div>
        <button
          type="button"
          className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-fg-muted hover:bg-hover hover:text-fg"
          title="关闭工作树面板"
          onClick={onClose}
        >
          <X size={14} />
        </button>
      </div>}

      {/* 若该 Bot 有多轮 Worker，提供紧凑选择器 */}
      {botWorkers.length > 0 && (
        <div className="flex items-center gap-1.5 px-3.5 py-1.5 text-[11px] text-fg-muted">
          <GitBranch size={11} className="shrink-0 text-fg-faint" />
          <ChoiceField aria-label="选择 Bot 工作轮次"
            className="oc-field min-w-0 flex-1 rounded-lg px-2 py-1 text-[11px] text-fg"
            value={worker?.id ?? ""}
            options={[
              ...(!worker ? [["", "原任务不可用，请选择轮次"] as const] : []),
              ...botWorkers.map(w => [w.id, `第 ${w.round} 轮 · ${STATE_LABEL[w.state]} (${w.branchName || w.id})`] as const)
            ]}
            onChange={choiceValue => {
              setSelectedWorkerId(choiceValue);
              setDiff(null);
            }} />
          {worker?.taskId && (
            <button
              type="button"
              className="inline-flex shrink-0 items-center gap-0.5 rounded-md bg-subtle px-2 py-0.5 text-[11px] text-fg-muted hover:bg-hover hover:text-fg"
              onClick={() => onOpenTask(worker.taskId!)}
            >
              <span>任务线程</span>
              <ExternalLink size={10} />
            </button>
          )}
        </div>
      )}

      {/* 三栏切换：思考与运行过程 / 工作树代码变更 / 工作树控制 */}
      <div className="flex items-center gap-1 px-3 py-1.5 text-[11.5px]">
        <button
          type="button"
          className={`inline-flex flex-1 items-center justify-center gap-1 rounded-lg px-2 py-1 font-medium transition-colors ${
            tab === "process" ? "bg-surface text-fg shadow-2xs" : "text-fg-muted hover:bg-hover hover:text-fg"
          }`}
          onClick={() => setTab("process")}
        >
          <Brain size={12} />
          <span>运行过程</span>
        </button>
        <button
          type="button"
          className={`inline-flex flex-1 items-center justify-center gap-1 rounded-lg px-2 py-1 font-medium transition-colors ${
            tab === "diff" ? "bg-surface text-fg shadow-2xs" : "text-fg-muted hover:bg-hover hover:text-fg"
          }`}
          onClick={() => setTab("diff")}
        >
          <FileDiff size={12} />
          <span>代码变更</span>
          {diff && diff.changedFiles > 0 && (
            <span className="rounded-full bg-accent/15 px-1.5 text-[10px] text-accent">{diff.changedFiles}</span>
          )}
        </button>
        <button
          type="button"
          className={`inline-flex flex-1 items-center justify-center gap-1 rounded-lg px-2 py-1 font-medium transition-colors ${
            tab === "control" ? "bg-surface text-fg shadow-2xs" : "text-fg-muted hover:bg-hover hover:text-fg"
          }`}
          onClick={() => setTab("control")}
        >
          <SlidersHorizontal size={12} />
          <span>工作树控制</span>
        </button>
      </div>

      {error && (
        <div className="mx-3 mt-2 rounded-lg bg-red-bg px-2.5 py-1.5 text-[11.5px] text-red">
          {error}
        </div>
      )}
      {notice && (
        <div className="mx-3 mt-2 rounded-lg bg-green-bg px-2.5 py-1.5 text-[11.5px] text-green">
          {notice}
        </div>
      )}

      {/* 主体内容区 */}
      <div className="min-h-0 flex-1 overflow-y-auto px-3.5 py-3">
        {tab === "process" && (
          <div className="flex flex-col gap-3.5">
            <section>
              <div className="mb-2 flex items-center gap-1.5 text-[11px] font-semibold text-fg-faint">
                <Terminal size={12} />
                <span>执行过程与指令</span>
                {worker && (
                  <button
                    type="button"
                    className="ml-auto inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[10.5px] font-normal text-fg-faint hover:bg-hover hover:text-fg"
                    onClick={() => void collab.refreshWorkerDetail(worker.id)}
                  >
                    <RefreshCw size={10} /> 刷新
                  </button>
                )}
              </div>

              {structured.steps.length > 0 ? (
                <div className="rounded-xl bg-surface px-3.5 py-3">
                  <ActivityLog
                    steps={structured.steps}
                    live={structured.live}
                    mode="codex"
                    keyPrefix={taskId ?? bot.id}
                    onOpenChanges={() => setTab("diff")}
                  />
                </div>
              ) : botProgressMessages.length > 0 ? (
                <div className="flex flex-col gap-2 rounded-xl bg-surface p-3">
                  {botProgressMessages.map((pm) => (
                    <div key={pm.id} className="flex items-start gap-2 text-[11.5px]">
                      <span className="min-w-0 flex-1 break-words text-fg-muted">{pm.content}</span>
                      <span className="shrink-0 text-[10px] text-fg-faint">{relativeTime(pm.createdAt)}</span>
                    </div>
                  ))}
                </div>
              ) : (
                <div className="rounded-xl bg-surface/70 px-3 py-3 text-[11.5px] text-fg-faint">
                  该成员尚未启动独立工作树任务（自动派活、立即开工或任务板认领时会自动为其创建隔离 Git 工作树）。
                </div>
              )}
            </section>

            {/* 3. DAG 步骤概览（多步时展示） */}
            {steps.length > 1 && (
              <section className="rounded-xl bg-surface px-3 py-2.5">
                <div className="mb-1.5 flex items-center gap-1.5 text-[11px] font-semibold text-fg-faint">
                  <Activity size={12} className="text-green" />
                  <span>任务步骤 ({steps.filter((s) => s.status === "completed").length}/{steps.length})</span>
                </div>
                <div className="flex flex-col gap-1.5">
                  {steps.map((s, idx) => (
                    <div key={s.id || idx} className="flex items-center gap-2 text-[11.5px]">
                      {s.status === "completed" ? (
                        <CheckCircle2 size={13} className="shrink-0 text-green" />
                      ) : s.status === "failed" ? (
                        <CircleX size={13} className="shrink-0 text-red" />
                      ) : s.status === "running" ? (
                        <Loader2 size={13} className="shrink-0 animate-spin text-accent" />
                      ) : (
                        <Circle size={12} className="shrink-0 text-fg-faint" />
                      )}
                      <span className={`min-w-0 flex-1 truncate ${s.status === "running" ? "font-medium text-fg" : "text-fg-muted"}`}>
                        {s.title}
                      </span>
                    </div>
                  ))}
                </div>
              </section>
            )}

            {/* 4. 底层原始事件日志（默认折叠，仅排障时按需展开） */}
            {transcript.length > 0 && (
              <section>
                <button
                  type="button"
                  onClick={() => setRawLogsOpen((v) => !v)}
                  className="inline-flex items-center gap-1 text-[11px] text-fg-faint hover:text-fg-muted"
                >
                  {rawLogsOpen ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
                  <span>底层原始事件日志 ({transcript.length} 条)</span>
                </button>
                {rawLogsOpen && (
                  <div className="mt-1.5 flex max-h-[260px] flex-col gap-1 overflow-y-auto rounded-xl bg-subtle/60 p-2.5">
                    {transcript.map((item) => (
                      <div key={item.cursor} className="pb-1 last:pb-0">
                        <div className="flex items-center gap-1.5 text-[10px] text-fg-faint">
                          <span className="rounded bg-subtle px-1 py-px font-code">{item.type}</span>
                          <span className="ml-auto">{relativeTime(item.createdAt)}</span>
                        </div>
                        <div className="mt-0.5 font-code text-[11px] leading-[1.5] break-words whitespace-pre-wrap text-fg-muted">
                          {item.text}
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </section>
            )}
          </div>
        )}

        {tab === "diff" && (
          <div className="flex flex-col gap-3">
            {!worker?.taskId ? (
              <div className="rounded-xl bg-subtle/50 px-3 py-4 text-center text-xs text-fg-faint">
                该成员尚未执行改代码任务。派活开工后可在此查看运行与代码变更。
              </div>
            ) : !isWorktreeWorker ? (
              <div className="rounded-xl bg-subtle/50 px-3 py-4 text-center text-xs leading-5 text-fg-muted">
                该成员采用「直连本地」模式，修改已直接写入项目当前分支，无独立工作树分支。可在群聊顶部「变更」标签或本机编辑器中实时查看全部改动。
              </div>
            ) : (
              <>
                {worker.state === "failed" && diff && diff.changedFiles > 0 && diff.state === "active" && (
                  <div className="rounded-lg border border-amber-border/70 bg-amber-bg/50 px-2.5 py-2 text-[11.5px] leading-[1.55] text-amber">
                    本轮任务未能自动收尾，但工作树草稿仍完整保留。你可以先提交到任务分支保存快照，或直接应用到本地工作区。
                  </div>
                )}
                <div className="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    className="oc-button oc-button--compact oc-button--subtle px-2.5 py-1 text-[11.5px]"
                    disabled={diffLoading}
                    onClick={() => void loadDiff()}
                  >
                    {diffLoading ? <Loader2 size={11} className="animate-spin" /> : <RefreshCw size={11} />}
                    <span>刷新 Diff</span>
                  </button>
                  {diff && diff.changedFiles > 0 && diff.state === "active" && (
                    <>
                      <button
                        type="button"
                        className="oc-button oc-button--compact oc-button--subtle px-2.5 py-1 text-[11.5px]"
                        disabled={busy !== null}
                        onClick={() =>
                          void runAction("commit", async () => {
                            const res = await daemonRpc.request<{ branch?: string; commitSha?: string | null }>(
                              "worktree.commit",
                              { taskId: worker.taskId }
                            );
                            await loadDiff();
                            await collab.refreshWorkerDetail(worker.id);
                            const shortSha = res?.commitSha ? ` (${res.commitSha.slice(0, 7)})` : "";
                            setNotice(`已提交到任务分支 ${res?.branch ?? diff.branch ?? ""}${shortSha}`);
                          })
                        }
                      >
                        {busy === "commit" ? <Loader2 size={11} className="animate-spin" /> : <GitBranch size={11} />}
                        <span>提交到任务分支</span>
                      </button>
                      <button
                        type="button"
                        className="inline-flex items-center gap-1 rounded-full bg-accent px-3 py-1 text-[11.5px] font-medium text-accent-contrast hover:opacity-90 disabled:opacity-50"
                        disabled={busy !== null}
                        onClick={() =>
                          void runAction("apply", async () => {
                            await daemonRpc.request("worktree.apply", { taskId: worker.taskId });
                            await loadDiff();
                            await collab.refreshWorkerDetail(worker.id);
                            setNotice("已将分支改动应用到本地工作区");
                          })
                        }
                      >
                        {busy === "apply" ? <Loader2 size={11} className="animate-spin" /> : <Check size={11} />}
                        <span>应用到本地 ({diff.changedFiles} 文件)</span>
                      </button>
                    </>
                  )}
                  {diff && diff.state === "applied" && (
                    <span className="inline-flex items-center gap-1 rounded-full bg-green-bg px-2.5 py-1 text-[11px] font-medium text-green">
                      <Check size={11} />
                      已应用到本地
                    </span>
                  )}
                </div>

                {annotations.length > 0 && (
                  <div className="rounded-xl border border-line/70 bg-surface p-2.5">
                    <div className="mb-1.5 flex items-center justify-between gap-2">
                      <span className="text-[11.5px] font-medium text-fg">
                        待回发的行级批注（{annotations.length} 条）
                      </span>
                      <button
                        type="button"
                        className="inline-flex items-center gap-1 rounded-full bg-accent px-2.5 py-1 text-[11px] font-medium text-accent-contrast hover:opacity-90 disabled:opacity-50"
                        disabled={busy !== null || isReleased}
                        title={isReleased ? "该工作树已释放，无法继续接收修订指令" : "把行级批注发回该成员工作树继续修订"}
                        onClick={() =>
                          void runAction("send-notes", async () => {
                            const feedbackPrompt = formatDiffAnnotationsPrompt(annotations);
                            await collab.instructWorker(worker.id, feedbackPrompt);
                            setAnnotations([]);
                            setNotice("已将行级批注发回 Bot 工作树继续修订");
                            setTab("process");
                          })
                        }
                      >
                        {busy === "send-notes" ? <Loader2 size={11} className="animate-spin" /> : <Send size={11} />}
                        <span>发回 Bot 定向修订</span>
                      </button>
                    </div>
                    <ul className="m-0 flex list-none flex-col gap-1 p-0">
                      {annotations.map((item) => (
                        <li
                          key={item.id}
                          className="flex items-start gap-1.5 rounded-lg bg-subtle/60 px-2 py-1 text-[11px]"
                        >
                          <span className="shrink-0 font-code text-fg-muted">
                            {item.filePath}:{item.line}
                          </span>
                          <span className="min-w-0 flex-1 break-words text-fg">{item.comment}</span>
                          <button
                            type="button"
                            className="shrink-0 text-fg-faint hover:text-red"
                            aria-label="删除此条批注"
                            onClick={() => setAnnotations((prev) => prev.filter((a) => a.id !== item.id))}
                          >
                            <X size={11} />
                          </button>
                        </li>
                      ))}
                    </ul>
                  </div>
                )}

                {diff ? (
                  <div className="rounded-xl bg-subtle/45 p-3">
                    <div className="mb-2 flex items-center gap-2 text-[11px] text-fg-muted">
                      <GitBranch size={11} />
                      <span className="font-code">{diff.branch ?? "（无分支）"}</span>
                      <span className="ml-auto">{diff.changedFiles} 个文件变更</span>
                    </div>
                    {diff.diffStat && (
                      <pre className="mb-2 overflow-x-auto rounded-lg bg-subtle/70 p-2 font-code text-[11px] text-fg-muted">
                        {diff.diffStat}
                      </pre>
                    )}
                    {parsedDiffFiles.length > 0 ? (
                      <div className="flex max-h-[440px] flex-col gap-2 overflow-y-auto pr-0.5">
                        {parsedDiffFiles.map((file) => {
                          const collapsed = collapsedFiles[file.path] === true;
                          return (
                            <div key={file.path} className="overflow-hidden rounded-lg border border-line/60 bg-surface">
                              <button
                                type="button"
                                className="flex w-full items-center gap-1.5 bg-subtle/60 px-2.5 py-1.5 text-left text-[11px] hover:bg-hover/60"
                                onClick={() =>
                                  setCollapsedFiles((prev) => ({ ...prev, [file.path]: !collapsed }))
                                }
                              >
                                {collapsed ? <ChevronRight size={11} /> : <ChevronDown size={11} />}
                                <span className="min-w-0 flex-1 truncate font-code font-medium text-fg" title={file.path}>
                                  {file.path}
                                </span>
                                {file.additions > 0 && <span className="font-code text-green">+{file.additions}</span>}
                                {file.deletions > 0 && <span className="font-code text-red">-{file.deletions}</span>}
                              </button>
                              {!collapsed && (
                                <div className="overflow-x-auto font-code text-[11px] leading-[1.55]">
                                  {file.lines.map((line, idx) => {
                                    const targetLine = line.newLine ?? line.oldLine;
                                    const canComment = line.kind !== "meta" && targetLine !== null && !isReleased;
                                    const isAnnotatingHere =
                                      activeAnnotateTarget?.filePath === file.path &&
                                      activeAnnotateTarget?.line === targetLine &&
                                      line.kind !== "del";
                                    const rowTone =
                                      line.kind === "add"
                                        ? "bg-green-bg/35 text-fg"
                                        : line.kind === "del"
                                          ? "bg-red-bg/35 text-fg-muted"
                                          : line.kind === "meta"
                                            ? "bg-subtle/70 text-fg-faint"
                                            : "text-fg-muted";
                                    return (
                                      <React.Fragment key={`${file.path}_${idx}`}>
                                        <div className={`group/line flex items-start px-1.5 ${rowTone}`}>
                                          <span className="w-8 shrink-0 select-none pr-1.5 text-right text-[10px] tabular-nums text-fg-faint">
                                            {targetLine ?? ""}
                                          </span>
                                          {canComment ? (
                                            <button
                                              type="button"
                                              className="mr-1 mt-0.5 flex h-3.5 w-3.5 shrink-0 items-center justify-center rounded text-fg-faint opacity-0 transition-opacity group-hover/line:opacity-100 hover:bg-active hover:text-fg"
                                              title={`批注 ${file.path}:${targetLine}`}
                                              aria-label={`批注 ${file.path}:${targetLine}`}
                                              onClick={() => {
                                                setActiveAnnotateTarget({
                                                  filePath: file.path,
                                                  line: targetLine!,
                                                  snippet: line.text
                                                });
                                                setAnnotateDraft("");
                                              }}
                                            >
                                              <MessageSquarePlus size={10} />
                                            </button>
                                          ) : (
                                            <span className="mr-1 w-3.5 shrink-0" />
                                          )}
                                          <span className="w-3 shrink-0 select-none text-center text-fg-faint">
                                            {line.kind === "add" ? "+" : line.kind === "del" ? "-" : " "}
                                          </span>
                                          <span className="min-w-0 flex-1 break-all whitespace-pre-wrap">
                                            {line.kind === "meta"
                                              ? line.text
                                              : highlightCode(line.text, inferHighlightLangFromPath(file.path)).map((tok, tIdx) =>
                                                  tok.kind === "plain" ? (
                                                    <React.Fragment key={tIdx}>{tok.text}</React.Fragment>
                                                  ) : (
                                                    <span key={tIdx} className={SYNTAX_TOKEN_CLASS[tok.kind]}>
                                                      {tok.text}
                                                    </span>
                                                  )
                                                )}
                                          </span>
                                        </div>
                                        {isAnnotatingHere && (
                                          <div className="flex items-center gap-1.5 border-y border-line/60 bg-subtle/80 px-2.5 py-1.5 font-sans">
                                            <input
                                              type="text"
                                              autoFocus
                                              className="oc-field min-w-0 flex-1 rounded-md px-2 py-1 text-[11.5px] text-fg"
                                              placeholder={`对 ${file.path}:${targetLine} 提出修改意见…`}
                                              value={annotateDraft}
                                              onChange={(e) => setAnnotateDraft(e.target.value)}
                                              onKeyDown={(e) => {
                                                if (e.key === "Enter") addAnnotation();
                                                if (e.key === "Escape") setActiveAnnotateTarget(null);
                                              }}
                                            />
                                            <button
                                              type="button"
                                              className="rounded-full bg-accent px-2.5 py-1 text-[11px] font-medium text-accent-contrast disabled:opacity-50"
                                              disabled={!annotateDraft.trim()}
                                              onClick={addAnnotation}
                                            >
                                              添加
                                            </button>
                                            <button
                                              type="button"
                                              className="rounded-md px-1.5 py-1 text-[11px] text-fg-muted hover:bg-hover"
                                              onClick={() => setActiveAnnotateTarget(null)}
                                            >
                                              取消
                                            </button>
                                          </div>
                                        )}
                                      </React.Fragment>
                                    );
                                  })}
                                </div>
                              )}
                            </div>
                          );
                        })}
                      </div>
                    ) : (
                      <pre className="max-h-[420px] overflow-auto rounded-lg bg-subtle/50 p-2 font-code text-[11px] leading-[1.55] whitespace-pre-wrap text-fg-muted">
                        {diff.diff || "（工作树当前无代码变更）"}
                      </pre>
                    )}
                  </div>
                ) : (
                  <div className="py-6 text-center text-xs text-fg-faint">
                    {diffLoading ? "正在读取分支代码变更…" : "点击上方按钮加载代码变更"}
                  </div>
                )}
              </>
            )}
          </div>
        )}

        {tab === "control" && (
          <div className="flex flex-col gap-3">
            {!worker ? (
              <div className="rounded-xl bg-subtle/50 px-3 py-4 text-center text-xs text-fg-faint">
                该成员暂无活跃工作树实例。
              </div>
            ) : (
              <>
                <div className="rounded-xl bg-subtle/45 p-3">
                  <div className="mb-1.5 text-xs font-semibold text-fg">向此成员工作树定向下发补充指令</div>
                  <textarea
                    rows={3}
                    className="oc-field w-full resize-none rounded-lg px-2.5 py-1.5 text-xs text-fg"
                    placeholder="给该成员独立工作树追加或覆盖指令…"
                    value={prompt}
                    disabled={isReleased || busy !== null}
                    onChange={(e) => setPrompt(e.target.value)}
                  />
                  <div className="mt-2 flex items-center gap-2">
                    <label className="inline-flex cursor-pointer items-center gap-1 text-[11px] text-fg-muted">
                      <ChoiceCheck checked={overrideMode} onChange={setOverrideMode} disabled={isReleased} />
                      覆盖正在排队/执行的指令
                    </label>
                    <button
                      type="button"
                      className="ml-auto inline-flex items-center gap-1 rounded-full bg-accent px-3 py-1 text-xs font-medium text-accent-contrast hover:opacity-90 disabled:opacity-50"
                      disabled={isReleased || !prompt.trim() || busy !== null}
                      onClick={() =>
                        void runAction("send", async () => {
                          if (overrideMode) await collab.overrideWorker(worker.id, prompt.trim());
                          else await collab.instructWorker(worker.id, prompt.trim());
                          setPrompt("");
                        })
                      }
                    >
                      {busy === "send" ? <Loader2 size={12} className="animate-spin" /> : <Send size={12} />}
                      <span>发送</span>
                    </button>
                  </div>
                </div>

                <div className="flex flex-wrap gap-2">
                  <button
                    type="button"
                    className="oc-button oc-button--compact oc-button--subtle px-3 py-1 text-xs"
                    disabled={isReleased || !isBusyRound || busy !== null}
                    onClick={() => void runAction("interrupt", () => collab.interruptWorker(worker.id))}
                  >
                    <Pause size={12} /> 打断并暂停
                  </button>
                  <button
                    type="button"
                    className="oc-button oc-button--compact oc-button--subtle px-3 py-1 text-xs"
                    disabled={isReleased || busy !== null}
                    onClick={() => void runAction("keep", () => collab.setWorkerKeepOpen(worker.id, !worker.keepOpen))}
                  >
                    <Play size={12} /> {worker.keepOpen ? "关闭常驻" : "保持工作树常驻"}
                  </button>
                  <button
                    type="button"
                    className="oc-button oc-button--compact oc-button--danger px-3 py-1 text-xs"
                    disabled={isReleased || !isBusyRound || busy !== null}
                    onClick={() => void runAction("stop", () => collab.stopWorker(worker.id))}
                  >
                    <Square size={12} /> 停止当前轮
                  </button>
                  <button
                    type="button"
                    className="oc-button oc-button--compact oc-button--danger px-3 py-1 text-xs"
                    disabled={isReleased || busy !== null}
                    onClick={() => void runAction("release", () => collab.releaseWorker(worker.id))}
                  >
                    <Trash2 size={12} /> 释放工作树
                  </button>
                </div>
              </>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
