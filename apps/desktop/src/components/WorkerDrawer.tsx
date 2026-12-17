import React, { useCallback, useEffect, useMemo, useState } from "react";
import {
  Check,
  GitBranch,
  Loader2,
  Pause,
  Play,
  RefreshCw,
  Send,
  Square,
  Trash2,
  X
} from "lucide-react";
import type { CollabApi } from "../hooks/useCollab";
import { daemonRpc } from "../lib/daemon-rpc";
import { relativeTime, type WorkerInstruction, type WorkerReadResult, type WorkerState } from "../lib/workspace-types";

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

const INSTRUCTION_LABEL: Record<WorkerInstruction["state"], string> = {
  queued: "排队",
  running: "执行中",
  done: "完成",
  failed: "失败",
  cancelled: "已取消",
  overridden: "已被覆盖"
};

const INPUT =
  "oc-field w-full rounded-lg px-2 py-1.5 text-xs text-fg";
const CHIP = "inline-flex shrink-0 items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-medium whitespace-nowrap";
const PRIMARY_BTN =
  "flex items-center justify-center gap-1.5 rounded-full bg-accent px-3 py-1.5 text-[12.5px] font-medium text-accent-contrast hover:opacity-90 disabled:opacity-50";
const SECONDARY_BTN =
  "oc-button oc-button--compact oc-button--subtle px-3 py-1.5";
const DANGER_BTN =
  "oc-button oc-button--compact oc-button--danger px-3 py-1.5";

interface WorkerDrawerProps {
  collab: CollabApi;
  workerId: string;
  onClose: () => void;
  onOpenTask: (taskId: string) => void;
}

interface WorktreeDiffView {
  branch: string | null;
  state: string;
  changedFiles: number;
  diffStat: string;
  diff: string;
}

/** worker 详情抽屉：转录读取、指令追加 / 覆盖改写、打断与生命周期、工作树变更、审计与邮箱 */
export function WorkerDrawer({ collab, workerId, onClose, onOpenTask }: WorkerDrawerProps) {
  const detail = collab.workerDetail && collab.workerDetail.worker.id === workerId ? collab.workerDetail : null;
  const worker = detail?.worker ?? collab.workers.find((w) => w.id === workerId) ?? null;

  const runNode = collab.runDetail?.tasks.find(t => t.workerId === workerId && t.taskId === worker?.taskId);
  const [confirmApply, setConfirmApply] = useState(false);
  const [prompt, setPrompt] = useState("");
  const [overrideMode, setOverrideMode] = useState(false);
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [diff, setDiff] = useState<WorktreeDiffView | null>(null);
  const [replyDrafts, setReplyDrafts] = useState<Record<number, string>>({});
  const [source, setSource] = useState<"transcript" | "screen">("transcript");
  const [screen, setScreen] = useState("");
  const [screenError, setScreenError] = useState<string | null>(null);

  useEffect(() => {
    setPrompt("");
    setOverrideMode(false);
    setReason("");
    setError(null);
    setDiff(null);
    setConfirmApply(false);
    setReplyDrafts({});
    setSource("transcript");
    setScreen("");
    setScreenError(null);
  }, [workerId]);

  // cli 运行时：屏幕帧轮询（1.5s），转录模式不拉
  useEffect(() => {
    if (source !== "screen" || worker?.agentKind !== "cli") return;
    let cancelled = false;
    const pull = async () => {
      try {
        const res = await daemonRpc.request<WorkerReadResult>("worker.read", { workerId, source: "screen", maxLines: 200 });
        if (cancelled) return;
        setScreen(res.screen ?? "");
        setScreenError(null);
      } catch (err) {
        if (!cancelled) setScreenError(err instanceof Error ? err.message : String(err));
      }
    };
    void pull();
    const timer = setInterval(() => void pull(), 1500);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [source, workerId, worker?.agentKind]);

  const run = useCallback(
    async (key: string, fn: () => Promise<void>) => {
      setBusy(key);
      setError(null);
      try {
        await fn();
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      } finally {
        setBusy(null);
      }
    },
    []
  );

  const loadDiff = useCallback(async () => {
    if (!worker?.taskId) return;
    const res = await daemonRpc.request<WorktreeDiffView & { taskId: string }>("worktree.diff", { taskId: worker.taskId });
    setConfirmApply(false);
    setDiff({ branch: res.branch, state: res.state, changedFiles: res.changedFiles, diffStat: res.diffStat, diff: res.diff });
  }, [worker?.taskId]);

  const applyDiff = useCallback(async () => {
    if (!worker?.taskId) return;
    await daemonRpc.request("worktree.apply", { taskId: worker.taskId });
    await loadDiff();
    await collab.refreshWorkerDetail(workerId);
    if (runNode && collab.openRunId === runNode.runId) await collab.openRun(runNode.runId);
  }, [worker?.taskId, loadDiff, collab, workerId, runNode]);

  const transcript = useMemo(() => (detail?.transcript ?? []).slice(-300), [detail?.transcript]);
  const pendingQuestions = useMemo(
    () => (detail?.mailbox ?? []).filter((m) => m.type === "question" && m.state === "pending"),
    [detail?.mailbox]
  );

  const released = worker?.state === "released";
  const busyRound = worker?.state === "running" || worker?.state === "queued" || worker?.state === "awaiting_approval";

  return (
    <div className="flex w-[420px] shrink-0 flex-col border-l border-line bg-sidebar max-[1100px]:w-[340px]">
      <div className="flex items-center gap-2 border-b border-line px-3 py-2.5">
        <span className="min-w-0 flex-1 truncate text-[13px] font-semibold text-fg" title={workerId}>
          worker {workerId}
        </span>
        {worker && <span className={`${CHIP} ${STATE_CHIP[worker.state]}`}>{STATE_LABEL[worker.state]}</span>}
        <button
          type="button"
          className="flex h-[24px] w-[24px] shrink-0 items-center justify-center rounded-md text-fg-muted hover:bg-hover hover:text-fg"
          title="关闭抽屉"
          onClick={onClose}
        >
          <X size={13} />
        </button>
      </div>

      {worker && (
        <div className="flex flex-wrap items-center gap-1.5 bg-subtle/50 px-3 py-2 text-[11.5px] text-fg-muted">
          <span className={CHIP + " bg-active"}>第 {worker.round} 轮</span>
          <span className={CHIP + " bg-active"}>排队 {worker.queuedInstructions}</span>
          {worker.paused && <span className={`${CHIP} bg-amber-bg text-amber`}>队列已暂停</span>}
          {worker.agent && <span className={CHIP + " bg-active"}>{worker.agent}</span>}
          {worker.runId && (
            <span className={CHIP + " bg-active"} title={worker.runTaskId ?? ""}>
              Run {worker.runId}
            </span>
          )}
          {worker.branchName && (
            <span className={CHIP + " bg-active"} title={worker.worktreePath ?? ""}>
              <GitBranch size={11} /> {worker.branchName}
            </span>
          )}
          {worker.taskId && (
            <button type="button" className="ml-auto text-[11.5px] text-fg-faint underline hover:text-fg" onClick={() => onOpenTask(worker.taskId!)}>
              打开任务
            </button>
          )}
        </div>
      )}

      {error && <div className="mx-3 mt-2 rounded-[10px] border border-red/30 bg-red-bg px-2.5 py-1.5 text-[12px] text-red">{error}</div>}

      <div className="min-h-0 flex-1 overflow-y-auto px-3 py-2.5">
        {!detail && <div className="py-6 text-center text-xs text-fg-faint">加载 worker 详情…</div>}

        {detail && (
          <>
            <div className="mb-1.5 flex items-center gap-1.5">
              <span className="text-[11.5px] font-semibold text-fg-muted">
                {source === "screen" ? "屏幕帧（cli 运行时）" : "转录（游标增量）"}
              </span>
              {worker?.agentKind === "cli" && (
                <div className="ml-auto flex items-center gap-1">
                  <button
                    type="button"
                    className={`rounded-full px-2 py-0.5 text-[11px] ${source === "transcript" ? "bg-active text-fg" : "text-fg-faint hover:text-fg"}`}
                    onClick={() => setSource("transcript")}
                  >
                    转录
                  </button>
                  <button
                    type="button"
                    className={`rounded-full px-2 py-0.5 text-[11px] ${source === "screen" ? "bg-active text-fg" : "text-fg-faint hover:text-fg"}`}
                    onClick={() => setSource("screen")}
                  >
                    屏幕
                  </button>
                </div>
              )}
            </div>
            {source === "screen" ? (
              <div className="mb-4 rounded-lg bg-subtle/70 p-2.5">
                {screenError && <div className="mb-1 text-[11px] text-red">{screenError}</div>}
                <pre className="max-h-[260px] overflow-auto font-code text-[11.5px] leading-[1.5] whitespace-pre-wrap text-fg-muted">
                  {screen || "（屏幕为空）"}
                </pre>
              </div>
            ) : (
              <div className="mb-4 flex flex-col gap-1 py-1">
                {transcript.length === 0 && <div className="py-2 text-center text-xs text-fg-faint">暂无转录</div>}
                {transcript.map((item) => (
                  <div key={item.cursor} className="py-1.5">
                    <div className="flex items-center gap-1 text-[10.5px] text-fg-faint">
                      <span>#{item.cursor}</span>
                      <span>{item.type}</span>
                      <span className="ml-auto">{relativeTime(item.createdAt)}</span>
                    </div>
                    <div className="font-code text-[11.5px] leading-[1.6] break-words whitespace-pre-wrap text-fg-muted">{item.text}</div>
                  </div>
                ))}
              </div>
            )}

            <div className="mb-1.5 text-[11.5px] font-semibold text-fg-muted">指令队列（可覆盖）</div>
            <div className="mb-4 flex flex-col">
              {detail.instructions.length === 0 && <div className="py-1 text-xs text-fg-faint">暂无指令</div>}
              {detail.instructions.map((ins) => (
                <div key={ins.id} className="py-2">
                  <div className="flex items-center gap-1.5 text-[11px] text-fg-faint">
                    <span>#{ins.id}</span>
                    <span className={CHIP + " bg-active"}>{INSTRUCTION_LABEL[ins.state]}</span>
                    {ins.round !== null && <span>第 {ins.round} 轮</span>}
                    <span className="ml-auto">{relativeTime(ins.createdAt)}</span>
                  </div>
                  <div className="mt-1 text-xs leading-[1.6] break-words whitespace-pre-wrap text-fg-muted">{ins.prompt}</div>
                </div>
              ))}
            </div>

            <div className="mb-1.5 flex items-center gap-1.5">
              <span className="text-[11.5px] font-semibold text-fg-muted">工作树变更</span>
              <button type="button" className="ml-auto text-[11px] text-fg-faint hover:text-fg" disabled={!worker?.taskId || busy !== null} onClick={() => void run("diff", loadDiff)}>
                {busy === "diff" ? <Loader2 size={11} className="animate-spin" /> : <RefreshCw size={11} />} 查看
              </button>
            </div>
            <div className="mb-4 rounded-lg bg-subtle/60 p-2.5">
              {!diff && <div className="py-1 text-xs text-fg-faint">点「查看」读取工作树 diff</div>}
              {diff && (
                <>
                  <div className="mb-1 text-[11.5px] text-fg-muted">
                    {diff.branch} · {diff.changedFiles} 个文件 · {diff.state}
                  </div>
                  <pre className="max-h-[160px] overflow-auto font-code text-[11px] leading-[1.5] whitespace-pre-wrap text-fg-faint">{diff.diffStat || diff.diff.slice(0, 2000) || "（无变更）"}</pre>
                  {diff.diff && <details className="mt-1 text-xs text-fg-muted">
                    <summary className="cursor-pointer">查看变更内容</summary>
                    <pre className="max-h-[260px] overflow-auto whitespace-pre font-code text-[11px]">{diff.diff}</pre>
                  </details>}
                  {runNode?.contract?.kind === "candidate" ? (
                    <p className="mt-1 text-xs text-fg-muted">单项候选仅供审阅，请先在 Run 中创建组合验收。</p>
                  ) : runNode?.contract?.kind === "integration" && runNode.status !== "completed" ? (
                    <p className="mt-1 text-xs text-fg-muted">尚未通过组合验收，不能应用。</p>
                  ) : diff.state === "active" && (
                    <div className="mt-1.5 flex flex-wrap items-center gap-2">
                      {confirmApply && <span role="status" className="text-[11px] text-fg-muted">
                        确认将 {diff.changedFiles} 个文件的改动应用到主工作区？将按 Git 设置暂存或快进提交。
                      </span>}
                      <button type="button" className={SECONDARY_BTN} disabled={busy !== null || !diff.changedFiles}
                        onClick={() => confirmApply ? void run("apply", applyDiff) : setConfirmApply(true)}>
                        {busy === "apply" ? <Loader2 size={12} className="animate-spin" /> : <Check size={12} />}
                        {confirmApply ? "确认应用" : "应用回主工作区"}
                      </button>
                      {confirmApply && <button type="button" className={SECONDARY_BTN} disabled={busy !== null}
                        onClick={() => setConfirmApply(false)}>取消</button>}
                    </div>
                  )}
                </>
              )}
            </div>

            <div className="mb-1.5 text-[11.5px] font-semibold text-fg-muted">邮箱（worker → 协调者）</div>
            <div className="mb-4 flex flex-col">
              {detail.mailbox.length === 0 && <div className="py-1 text-xs text-fg-faint">暂无消息</div>}
              {detail.mailbox.map((m) => (
                <div key={m.id} className="py-2">
                  <div className="flex items-center gap-1.5 text-[11px] text-fg-faint">
                    <span>#{m.id}</span>
                    <span className={CHIP + " bg-active"}>{m.type}</span>
                    <span className={m.state === "pending" ? "text-amber" : ""}>{m.state === "pending" ? "待处理" : "已处理"}</span>
                    <span className="ml-auto">{relativeTime(m.createdAt)}</span>
                  </div>
                  {m.subject && <div className="mt-0.5 text-[11.5px] font-medium text-fg">{m.subject}</div>}
                  <div className="mt-0.5 text-xs leading-[1.6] break-words whitespace-pre-wrap text-fg-muted">{m.body}</div>
                  {m.state === "pending" && (
                    <div className="mt-1.5 flex gap-1.5">
                      <input
                        className={INPUT}
                        placeholder="回复 worker（非阻塞，回合继续）"
                        value={replyDrafts[m.id] ?? ""}
                        onChange={(e) => setReplyDrafts((prev) => ({ ...prev, [m.id]: e.target.value }))}
                      />
                      <button
                        type="button"
                        className={SECONDARY_BTN}
                        disabled={busy !== null || !(replyDrafts[m.id] ?? "").trim()}
                        onClick={() =>
                          void run(`reply:${m.id}`, async () => {
                            await collab.replyMailbox(workerId, m.id, (replyDrafts[m.id] ?? "").trim());
                            setReplyDrafts((prev) => ({ ...prev, [m.id]: "" }));
                          })
                        }
                      >
                        回复
                      </button>
                    </div>
                  )}
                </div>
              ))}
            </div>

            <div className="mb-1.5 text-[11.5px] font-semibold text-fg-muted">审计（覆盖 / 生命周期留痕）</div>
            <div className="flex flex-col">
              {detail.audit.length === 0 && <div className="py-1 text-xs text-fg-faint">暂无审计</div>}
              {detail.audit.map((a) => (
                <div key={a.id} className="py-2 text-[11.5px] text-fg-muted">
                  <div className="flex items-center gap-1.5 text-[11px] text-fg-faint">
                    <span>{a.action}</span>
                    <span>{a.actor}</span>
                    <span className="ml-auto">{relativeTime(a.createdAt)}</span>
                  </div>
                  {a.originalPrompt && <div className="mt-0.5 line-through opacity-70">原：{a.originalPrompt}</div>}
                  {a.newPrompt && <div className="mt-0.5">新：{a.newPrompt}</div>}
                  {a.reason && <div className="mt-0.5 text-fg-faint">原因：{a.reason}</div>}
                </div>
              ))}
            </div>
          </>
        )}
      </div>

      <div className="border-t border-line px-3 py-2.5">
        {released && (
          <div className="mb-1.5 rounded-lg bg-subtle px-2.5 py-1.5 text-[11px] leading-[1.6] text-fg-faint">
            worker 已释放（队列清空后默认自动释放）。如需继续追加指令，请在群里重新派发，或在释放前先开启 keepOpen。
          </div>
        )}
        <textarea
          rows={2}
          className="oc-field w-full resize-none rounded-lg px-2 py-1.5 text-xs leading-[1.6] text-fg disabled:opacity-50"
          placeholder={overrideMode ? "覆盖：作废排队与执行中的指令，换成这条" : "追加指令（执行中则排队，本轮结束后续跑）"}
          value={prompt}
          disabled={released}
          onChange={(e) => setPrompt(e.target.value)}
        />
        {overrideMode && (
          <div className="mt-1.5 flex flex-col gap-1">
            <div className="text-[11px] text-amber">覆盖会丢弃排队中的指令并打断当前回合；被覆盖的原文只进审计，不进入模型上下文。</div>
            <input className={INPUT} placeholder="原因（可选，写入审计）" value={reason} onChange={(e) => setReason(e.target.value)} />
          </div>
        )}
        <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
          <button
            type="button"
            className={PRIMARY_BTN}
            disabled={released || busy !== null || !prompt.trim()}
            onClick={() =>
              void run(overrideMode ? "override" : "instruct", async () => {
                if (overrideMode) await collab.overrideWorker(workerId, prompt.trim(), reason.trim() || undefined);
                else await collab.instructWorker(workerId, prompt.trim());
                setPrompt("");
                setReason("");
                setOverrideMode(false);
              })
            }
          >
            {busy === "instruct" || busy === "override" ? <Loader2 size={13} className="animate-spin" /> : <Send size={13} />}
            {overrideMode ? "确认覆盖" : "追加指令"}
          </button>
          <button type="button" className={SECONDARY_BTN} disabled={released} onClick={() => setOverrideMode((v) => !v)}>
            {overrideMode ? "改为追加" : "改为覆盖"}
          </button>
          <div className="flex-1" />
          <button type="button" className={SECONDARY_BTN} disabled={!busyRound || busy !== null} title="打断当前回合并暂停队列" onClick={() => void run("interrupt", () => collab.interruptWorker(workerId))}>
            {busy === "interrupt" ? <Loader2 size={12} className="animate-spin" /> : <Pause size={12} />} 打断
          </button>
          <button type="button" className={SECONDARY_BTN} disabled={released || busy !== null} title="取消排队指令并打断当前回合，保留 worktree" onClick={() => void run("stop", () => collab.stopWorker(workerId))}>
            {busy === "stop" ? <Loader2 size={12} className="animate-spin" /> : <Square size={12} />} 停止
          </button>
          <button type="button" className={DANGER_BTN} disabled={released || busy !== null} title="放弃并释放 worker（worktree 保留供审阅）" onClick={() => void run("abandon", () => collab.abandonWorker(workerId))}>
            {busy === "abandon" ? <Loader2 size={12} className="animate-spin" /> : <Trash2 size={12} />} 放弃
          </button>
        </div>
        <div className="mt-1.5 flex items-center gap-1.5 text-[11px] text-fg-faint">
          <button type="button" className="underline hover:text-fg" disabled={released || busy !== null} onClick={() => void run("keep", () => collab.setWorkerKeepOpen(workerId, !worker?.keepOpen))}>
            {worker?.keepOpen ? "关闭 keepOpen" : "开启 keepOpen（队列清空后不自动释放）"}
          </button>
          <span className="ml-auto" />
          <button type="button" className="underline hover:text-fg" disabled={released || busyRound || busy !== null} onClick={() => void run("release", () => collab.releaseWorker(workerId))}>
            <Play size={10} className="inline" /> 释放
          </button>
          {pendingQuestions.length > 0 && <span className="text-amber">{pendingQuestions.length} 个待答问题</span>}
        </div>
      </div>
    </div>
  );
}
