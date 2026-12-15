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
import type { CollabApi, GroupChatStreamItem, GroupTaskStepItem } from "../hooks/useCollab";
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
import { ActivityLog } from "./thread/ActivityLog";
import { ThinkingRow } from "./thread/ThreadPrimitives";

const STATE_LABEL: Record<WorkerState, string> = {
  idle: "空闲",
  queued: "排队中",
  running: "沙箱运行中",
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
  streamingItem?: GroupChatStreamItem;
  botWorkers: WorkerInfo[];
  initialWorkerId?: string | null;
  focusedMessageId?: number | null;
  memberStatus?: GroupMemberState;
  embedded?: boolean;
  onClose: () => void;
  onOpenTask: (taskId: string) => void;
}

/**
 * 单 Bot 独立沙箱与思考过程抽屉：
 * 群聊主区只呈现干净的总结答案，点击群聊中的任意 Bot 即可在此查看：
 * 1. 实时与历史思考过程（Thinking）
 * 2. 独立 worktree 沙箱执行步骤与完整转录日志
 * 3. 该 Bot 沙箱分支的代码 Diff 与一键合并
 * 4. 向该 Bot 沙箱定向下发补充指令或控制生命周期
 */
export function BotSandboxDrawer({
  bot,
  collab,
  messages,
  streamingItem,
  botWorkers,
  initialWorkerId,
  focusedMessageId,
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
  const [prompt, setPrompt] = useState("");
  const [overrideMode, setOverrideMode] = useState(false);
  const [rawLogsOpen, setRawLogsOpen] = useState(false);

  // 切换 Bot 或外部指定 worker 时同步选中
  useEffect(() => {
    const nextWorker = initialWorkerId ?? botWorkers[0]?.id ?? null;
    setSelectedWorkerId((previous) => initialWorkerId ?? previous ?? nextWorker);
    setDiff(null);
    setError(null);
    setTab("process");
  }, [bot.id, initialWorkerId]);

  const worker = useMemo(
    () => (selectedWorkerId ? botWorkers.find((w) => w.id === selectedWorkerId) ?? botWorkers[0] ?? null : botWorkers[0] ?? null),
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
  const taskStream = taskId ? collab.groupTaskStreams[taskId] : undefined;
  const taskDetail = useTaskDetailStream(taskId);
  const structured = useMemo(() => extractStructuredSteps(taskDetail), [taskDetail]);

  // 提取该 Bot 的思考记录（优先流式思考 → 聚焦消息思考 → 最近带思考的消息）
  const thinkingBlocks = useMemo(() => {
    const blocks: Array<{ id: string; label: string; text: string; live?: boolean; durationMs?: number; createdAt?: number }> = [];
    if (streamingItem?.thinking) {
      blocks.push({
        id: `stream_${streamingItem.streamId}`,
        label: "实时讨论思考中",
        text: streamingItem.thinking,
        live: !streamingItem.content,
        durationMs: streamingItem.thinkingDurationMs,
        createdAt: streamingItem.startedAt
      });
    }
    if (taskStream?.thinking) {
      blocks.push({
        id: `taskstream_${taskStream.taskId}`,
        label: "沙箱任务思考过程",
        text: taskStream.thinking,
        live: taskStream.status === "running" && !taskStream.output,
        durationMs: taskStream.thinkingDurationMs
      });
    }
    const botMsgsWithThinking = messages
      .filter((m) => m.botId === bot.id && typeof m.meta?.thinking === "string" && m.meta.thinking.trim())
      .reverse();
    for (const m of botMsgsWithThinking.slice(0, 6)) {
      blocks.push({
        id: `msg_${m.id}`,
        label: m.id === focusedMessageId ? "当前消息的思考过程" : "历史回复思考过程",
        text: String(m.meta?.thinking ?? ""),
        durationMs: typeof m.meta?.thinkingDurationMs === "number" ? m.meta.thinkingDurationMs : undefined,
        createdAt: m.createdAt
      });
    }
    // 若点击了某条特定消息，把它的思考排到最前
    if (focusedMessageId) {
      blocks.sort((a, b) => (a.id === `msg_${focusedMessageId}` ? -1 : b.id === `msg_${focusedMessageId}` ? 1 : 0));
    }
    return blocks;
  }, [streamingItem, taskStream, messages, bot.id, focusedMessageId]);

  // 提取该 Bot 当前任务的执行进度消息与步骤
  const botProgressMessages = useMemo(() => {
    return messages
      .filter((m) => m.botId === bot.id && (m.kind === "progress" || m.kind === "approval") && (!taskId || m.taskId === taskId))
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

  const loadDiff = useCallback(async () => {
    if (!worker?.taskId) return;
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
  }, [worker?.taskId]);

  // 切换到 Diff 标签时自动加载变更
  useEffect(() => {
    if (tab === "diff" && worker?.taskId && !diff && !diffLoading) {
      void loadDiff();
    }
  }, [tab, worker?.taskId, diff, diffLoading, loadDiff]);

  const runAction = async (key: string, fn: () => Promise<void>) => {
    setBusy(key);
    setError(null);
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
            <span className="truncate">{worker?.branchName ? `沙箱分支：${worker.branchName}` : "独立沙箱 & 思考过程"}</span>
          </div>
        </div>
        <button
          type="button"
          className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-fg-muted hover:bg-hover hover:text-fg"
          title="关闭沙箱面板"
          onClick={onClose}
        >
          <X size={14} />
        </button>
      </div>}

      {/* 若该 Bot 有多轮 Worker，提供紧凑选择器 */}
      {botWorkers.length > 0 && (
        <div className="flex items-center gap-1.5 px-3.5 py-1.5 text-[11px] text-fg-muted">
          <GitBranch size={11} className="shrink-0 text-fg-faint" />
          <select
            className="min-w-0 flex-1 rounded-lg bg-surface px-2 py-1 text-[11px] text-fg outline-none"
            value={worker?.id ?? ""}
            onChange={(e) => {
              setSelectedWorkerId(e.target.value);
              setDiff(null);
            }}
          >
            {botWorkers.map((w) => (
              <option key={w.id} value={w.id}>
                第 {w.round} 轮 · {STATE_LABEL[w.state]} ({w.branchName || w.id})
              </option>
            ))}
          </select>
          {worker?.taskId && (
            <button
              type="button"
              className="inline-flex shrink-0 items-center gap-0.5 rounded-md bg-subtle px-2 py-0.5 text-[11px] text-fg-muted hover:bg-hover hover:text-fg"
              onClick={() => onOpenTask(worker.taskId!)}
            >
              <span>完整线程</span>
              <ExternalLink size={10} />
            </button>
          )}
        </div>
      )}

      {/* 三栏切换：思考与运行过程 / 沙箱代码变更 / 沙箱控制 */}
      <div className="flex items-center gap-1 px-3 py-1.5 text-[11.5px]">
        <button
          type="button"
          className={`inline-flex flex-1 items-center justify-center gap-1 rounded-lg px-2 py-1 font-medium transition-colors ${
            tab === "process" ? "bg-surface text-fg shadow-2xs" : "text-fg-muted hover:bg-hover hover:text-fg"
          }`}
          onClick={() => setTab("process")}
        >
          <Brain size={12} />
          <span>思考与过程</span>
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
          <span>沙箱控制</span>
        </button>
      </div>

      {error && (
        <div className="mx-3 mt-2 rounded-lg bg-red-bg px-2.5 py-1.5 text-[11.5px] text-red">
          {error}
        </div>
      )}

      {/* 主体内容区 */}
      <div className="min-h-0 flex-1 overflow-y-auto px-3.5 py-3">
        {tab === "process" && (
          <div className="flex flex-col gap-3.5">
            {/* 1. 讨论/历史思考过程（默认折叠，点击展开） */}
            {thinkingBlocks.length > 0 && (
              <section className="rounded-xl bg-surface px-3 py-2.5">
                <div className="mb-1.5 flex items-center gap-1.5 text-[11px] font-semibold text-fg-thinking-head">
                  <Brain size={12} className="text-thinking-accent" />
                  <span>思考过程（点击展开）</span>
                </div>
                <div className="flex flex-col gap-1.5">
                  {thinkingBlocks.map((tb) => (
                    <ThinkingRow
                      key={tb.id}
                      text={tb.text}
                      live={Boolean(tb.live)}
                      durationMs={tb.durationMs}
                      defaultOpen={false}
                    />
                  ))}
                </div>
              </section>
            )}

            {/* 2. 独立沙箱运行过程 */}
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
                  该 Bot 尚未启动独立沙箱任务（在「并行派活」或「任务板认领」模式下会自动为其创建隔离 Git worktree 沙箱）。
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
                  <div className="mt-1.5 flex max-h-[260px] flex-col gap-1 overflow-y-auto rounded-xl border border-line/70 bg-surface p-2.5">
                    {transcript.map((item) => (
                      <div key={item.cursor} className="border-b border-line/50 pb-1 last:border-b-0 last:pb-0">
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
              <div className="rounded-xl border border-line/60 bg-surface/60 px-3 py-4 text-center text-xs text-fg-faint">
                该 Bot 还没有独立工作树分支。切到「并行派活」让它改代码后，可在此检视沙箱 Diff 并一键合并。
              </div>
            ) : (
              <>
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    className="inline-flex items-center gap-1 rounded-full border border-line bg-surface px-2.5 py-1 text-[11.5px] text-fg-muted hover:bg-hover hover:text-fg"
                    disabled={diffLoading}
                    onClick={() => void loadDiff()}
                  >
                    {diffLoading ? <Loader2 size={11} className="animate-spin" /> : <RefreshCw size={11} />}
                    <span>刷新 Diff</span>
                  </button>
                  {diff && diff.changedFiles > 0 && (
                    <button
                      type="button"
                      className="inline-flex items-center gap-1 rounded-full bg-accent px-3 py-1 text-[11.5px] font-medium text-accent-contrast hover:opacity-90 disabled:opacity-50"
                      disabled={busy !== null}
                      onClick={() =>
                        void runAction("apply", async () => {
                          await daemonRpc.request("worktree.apply", { taskId: worker.taskId });
                          await loadDiff();
                          await collab.refreshWorkerDetail(worker.id);
                        })
                      }
                    >
                      {busy === "apply" ? <Loader2 size={11} className="animate-spin" /> : <Check size={11} />}
                      <span>应用到主工作区 ({diff.changedFiles} 文件)</span>
                    </button>
                  )}
                </div>

                {diff ? (
                  <div className="rounded-xl border border-line bg-surface p-3">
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
                    <pre className="max-h-[420px] overflow-auto rounded-lg bg-subtle/50 p-2 font-code text-[11px] leading-[1.55] whitespace-pre-wrap text-fg-muted">
                      {diff.diff || "（沙箱工作树当前无代码变更）"}
                    </pre>
                  </div>
                ) : (
                  <div className="py-6 text-center text-xs text-fg-faint">
                    {diffLoading ? "正在读取沙箱代码变更…" : "点击上方按钮加载代码变更"}
                  </div>
                )}
              </>
            )}
          </div>
        )}

        {tab === "control" && (
          <div className="flex flex-col gap-3">
            {!worker ? (
              <div className="rounded-xl border border-line/60 bg-surface/60 px-3 py-4 text-center text-xs text-fg-faint">
                该 Bot 暂无活跃沙箱实例。
              </div>
            ) : (
              <>
                <div className="rounded-xl border border-line bg-surface p-3">
                  <div className="mb-1.5 text-xs font-semibold text-fg">向此 Bot 沙箱定向下发补充指令</div>
                  <textarea
                    rows={3}
                    className="w-full resize-none rounded-lg border border-line-strong bg-surface px-2.5 py-1.5 text-xs text-fg outline-none focus:border-amber-border"
                    placeholder="给该 Bot 独立沙箱追加或覆盖指令…"
                    value={prompt}
                    disabled={isReleased || busy !== null}
                    onChange={(e) => setPrompt(e.target.value)}
                  />
                  <div className="mt-2 flex items-center gap-2">
                    <label className="inline-flex cursor-pointer items-center gap-1 text-[11px] text-fg-muted">
                      <input
                        type="checkbox"
                        checked={overrideMode}
                        onChange={(e) => setOverrideMode(e.target.checked)}
                        disabled={isReleased}
                      />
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
                    className="inline-flex items-center gap-1 rounded-full border border-line bg-surface px-3 py-1 text-xs text-fg-muted hover:bg-hover hover:text-fg disabled:opacity-50"
                    disabled={isReleased || !isBusyRound || busy !== null}
                    onClick={() => void runAction("interrupt", () => collab.interruptWorker(worker.id))}
                  >
                    <Pause size={12} /> 打断并暂停
                  </button>
                  <button
                    type="button"
                    className="inline-flex items-center gap-1 rounded-full border border-line bg-surface px-3 py-1 text-xs text-fg-muted hover:bg-hover hover:text-fg disabled:opacity-50"
                    disabled={isReleased || busy !== null}
                    onClick={() => void runAction("keep", () => collab.setWorkerKeepOpen(worker.id, !worker.keepOpen))}
                  >
                    <Play size={12} /> {worker.keepOpen ? "关闭常驻" : "保持沙箱常驻"}
                  </button>
                  <button
                    type="button"
                    className="inline-flex items-center gap-1 rounded-full border border-red/30 px-3 py-1 text-xs text-red hover:bg-red-bg disabled:opacity-50"
                    disabled={isReleased || !isBusyRound || busy !== null}
                    onClick={() => void runAction("stop", () => collab.stopWorker(worker.id))}
                  >
                    <Square size={12} /> 停止当前轮
                  </button>
                  <button
                    type="button"
                    className="inline-flex items-center gap-1 rounded-full border border-red/30 px-3 py-1 text-xs text-red hover:bg-red-bg disabled:opacity-50"
                    disabled={isReleased || busy !== null}
                    onClick={() => void runAction("release", () => collab.releaseWorker(worker.id))}
                  >
                    <Trash2 size={12} /> 释放沙箱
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
