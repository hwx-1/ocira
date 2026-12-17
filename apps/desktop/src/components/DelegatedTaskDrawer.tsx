import React, { useEffect, useId, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { DelegatedTaskDetail, DelegatedTaskStopResult } from "@myagent/protocol-sdk";
import { Loader2, Square, X } from "lucide-react";
import { daemonRpc } from "../lib/daemon-rpc";
import { useDialogFocus } from "../lib/dialog-focus";
import { DELEGATED_OVERLAY_EVENT } from "../lib/delegated-overlay";
import { useI18n } from "../lib/i18n";
import { DelegatedTaskSteering, hasDelegationSteerTarget, isDelegationSteerEvent } from "./DelegatedTaskSteering";

export function delegationActive(status: DelegatedTaskDetail["status"]) {
  return status === "open" || status === "claimed" || status === "running" || status === "stopping";
}

export function mergeDelegationEvents(
  current: DelegatedTaskDetail["events"], additional: DelegatedTaskDetail["events"]
) {
  return [...new Map([...current, ...additional].map(event => [event.seq, event])).values()]
    .sort((a, b) => a.seq - b.seq);
}

type StopAction = "pending" | "accepted" | "not_active" | "failed" | "unsupported";

export function hasDelegationStopTarget(info: DelegatedTaskDetail | null | undefined): info is DelegatedTaskDetail & { attemptId: string } {
  return Boolean(info?.canStop === true && info.attemptId && delegationActive(info.status) && info.status !== "stopping");
}

function methodUnavailable(err: unknown) {
  return typeof err === "object" && err !== null && (
    ("code" in err && err.code === -32601) ||
    ("message" in err && typeof err.message === "string" && /method not found/i.test(err.message))
  );
}

export function DelegatedTaskDrawer({ taskId, boardTaskId, title, onClose }: {
  taskId: string; boardTaskId: string; title: string; onClose: () => void;
}) {
  const { lang } = useI18n();
  const zh = lang === "zh";
  const headingId = useId();
  const dialog = useDialogFocus({ onClose });
  const [info, setInfo] = useState<DelegatedTaskDetail | null>();
  const [failure, setFailure] = useState<"unavailable" | "failed" | null>(null);
  const [loading, setLoading] = useState(false);
  const [reload, setReload] = useState(0);
  const [cursor, setCursor] = useState<number | null>(null);
  const [incoming, setIncoming] = useState(false);
  const [connected, setConnected] = useState(() => daemonRpc.getState() === "open");
  const [askToStop, setAskToStop] = useState<string | null>(null);
  const [stopAction, setStopAction] = useState<StopAction | null>(null);
  const stopButton = useRef<HTMLButtonElement>(null);
  const cancelButton = useRef<HTMLButtonElement>(null);
  const closeButton = useRef<HTMLButtonElement>(null);
  const stopInFlight = useRef(false);
  const stopGeneration = useRef(0);
  const restoreStopFocus = useRef(false);
  const scopeMatches = info?.taskId === taskId && info.boardTaskId === boardTaskId;
  const canStop = connected && scopeMatches && hasDelegationStopTarget(info) &&
    stopAction !== "accepted" && stopAction !== "not_active" && stopAction !== "unsupported";
  const showStopConfirmation = canStop && stopAction !== "pending" && askToStop === info?.attemptId;
  const canSteer = connected && scopeMatches && hasDelegationSteerTarget(info);
  const editable = canStop || canSteer || info?.status === "stopping" || stopAction === "accepted" && !!info && delegationActive(info.status);

  useEffect(() => daemonRpc.onState(state => {
    // A later link may point at a fresh daemon. Use its own live decision.
    if (state !== "open") setInfo(previous => previous?.canStop || previous?.canSteer
      ? { ...previous, canStop: false, canSteer: false } : previous);
    setConnected(state === "open");
  }), []);
  useEffect(() => () => { stopGeneration.current++; stopInFlight.current = false; }, [taskId, boardTaskId]);

  useEffect(() => {
    if (showStopConfirmation) cancelButton.current?.focus({ preventScroll: true });
    else if (askToStop) {
      setAskToStop(null);
      closeButton.current?.focus({ preventScroll: true });
    } else if (restoreStopFocus.current) {
      restoreStopFocus.current = false;
      (stopButton.current ?? closeButton.current)?.focus({ preventScroll: true });
    }
  }, [showStopConfirmation, askToStop]);
  useEffect(() => {
    window.dispatchEvent(new CustomEvent(DELEGATED_OVERLAY_EVENT, { detail: true }));
    return () => { window.dispatchEvent(new CustomEvent(DELEGATED_OVERLAY_EVENT, { detail: false })); };
  }, []);

  useEffect(() => {
    if (!connected) return;
    let disposed = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const fetchPage = async () => {
      if (cursor !== null) setIncoming(true);
      else setLoading(true);
      try {
        const result = await daemonRpc.request<DelegatedTaskDetail | null>("task.delegation.read", {
          taskId, boardTaskId, ...(cursor !== null && { beforeSeq: cursor }), limit: 35
        });
        if (disposed) return;
        if (result && (result.taskId !== taskId || result.boardTaskId !== boardTaskId)) {
          setInfo(null);
          setFailure("failed");
          return;
        }
        if (result && (!Array.isArray(result.events) || typeof result.status !== "string")) {
          setInfo(null);
          setFailure("unavailable");
          return;
        }
        setFailure(null);
        setInfo(previous => {
          if (!result || !previous || (result.attemptId !== null && previous.attemptId !== null && result.attemptId !== previous.attemptId)) return result;
          const previousOldest = previous.events[0]?.seq;
          const resultOldest = result.events[0]?.seq;
          // If a burst exceeds one page, keep the latest verified window rather
          // than present a discontinuous timeline as complete.
          const gap = cursor === null && result.nextBeforeSeq !== null && previousOldest !== undefined &&
            !result.events.some(event => previous.events.some(old => old.seq === event.seq));
          if (gap) return { ...result, historyIncomplete: true };
          const events = mergeDelegationEvents(previous.events, result.events);
          const overflow = events.length > 350;
          return {
            ...result, events: overflow ? events.slice(-350) : events,
            historyIncomplete: result.historyIncomplete || previous.historyIncomplete || overflow,
            nextBeforeSeq: overflow ? null : cursor !== null ? result.nextBeforeSeq :
              previousOldest !== undefined && (resultOldest === undefined || previousOldest < resultOldest)
                ? previous.nextBeforeSeq : result.nextBeforeSeq
          };
        });
        if (cursor !== null) setCursor(null);
        if (cursor === null && result && delegationActive(result.status)) timer = setTimeout(fetchPage, 2400);
      } catch (err) {
        if (disposed) return;
        setInfo(previous => methodUnavailable(err) || !previous ? null : { ...previous, canStop: false, canSteer: false });
        setFailure(methodUnavailable(err) ? "unavailable" : "failed");
      } finally {
        if (!disposed) { setLoading(false); setIncoming(false); }
      }
    };
    void fetchPage();
    return () => { disposed = true; if (timer) clearTimeout(timer); };
  }, [taskId, boardTaskId, connected, cursor, reload]);

  function dismissStop() {
    restoreStopFocus.current = true;
    setAskToStop(null);
  }

  async function requestStop() {
    if (!showStopConfirmation || !hasDelegationStopTarget(info) || stopInFlight.current ||
        daemonRpc.getState() !== "open") return;
    stopInFlight.current = true;
    const generation = ++stopGeneration.current;
    const { attemptId } = info;
    setAskToStop(null);
    setStopAction("pending");
    closeButton.current?.focus({ preventScroll: true });
    try {
      const result = await daemonRpc.request<DelegatedTaskStopResult>("task.delegation.stop", { taskId, boardTaskId, attemptId });
      if (generation !== stopGeneration.current) return;
      setStopAction(result?.status === "requested" || result?.status === "already_requested" ? "accepted"
        : result?.status === "not_active" ? "not_active" : "failed");
      setInfo(previous => previous?.attemptId === attemptId ? { ...previous, canStop: false } : previous);
    } catch (err) {
      if (generation === stopGeneration.current) {
        setStopAction(methodUnavailable(err) ? "unsupported" : "failed");
        setInfo(previous => previous?.attemptId === attemptId ? { ...previous, canStop: false } : previous);
      }
    } finally {
      if (generation === stopGeneration.current) {
        stopInFlight.current = false;
        // Accepting the request is not termination; query the same child immediately.
        setCursor(null);
        setReload(n => n + 1);
      }
    }
  }

  const status = zh ? {
    open: "待认领", claimed: "已认领", running: "执行中", stopping: "正在停止", completed: "已完成",
    failed: "失败", cancelled: "已取消", interrupted: "已中断", unknown: "未知"
  } : {
    open: "Queued", claimed: "Claimed", running: "Running", stopping: "Stopping", completed: "Completed",
    failed: "Failed", cancelled: "Cancelled", interrupted: "Interrupted", unknown: "Unknown"
  };
  const events = zh ? {
    published: "派发任务", claimed: "认领任务", started: "开始执行", progress: "进度汇报",
    finished: "执行结束", stop_requested: "已发出停止请求", steer_queued: "纠偏已排队",
    steer_delivered: "纠偏已被子 Agent 接收", steer_dropped: "纠偏未交付"
  } : {
    published: "Assigned", claimed: "Claimed", started: "Started", progress: "Progress", finished: "Finished", stop_requested: "Stop requested",
    steer_queued: "Guidance queued", steer_delivered: "Guidance received by child agent", steer_dropped: "Guidance not delivered"
  };
  const stopNotice = stopAction === "pending" ? (zh ? "正在发送停止请求…" : "Sending stop request…")
    : stopAction === "accepted" && (!info || delegationActive(info.status))
      ? (zh ? "已请求停止，等待引擎确认。" : "Stop requested. Waiting for the engine to confirm.")
    : stopAction === "not_active" ? (zh ? "这轮子任务已不再运行。" : "This attempt is no longer active.")
    : stopAction === "failed" ? (zh ? "未能确认停止请求，请查看最新状态后重试。" : "The stop request could not be confirmed. Check the latest status before retrying.")
    : stopAction === "unsupported" ? (zh ? "当前引擎不支持单独停止子任务。" : "This engine does not support stopping a single child task.")
    : null;

  return createPortal(
    <div className="oc-dialog-backdrop fixed inset-0 z-[100] flex justify-end bg-black/25"
      onMouseDown={event => { if (event.target === event.currentTarget) onClose(); }}>
      <div ref={dialog} role="dialog" aria-modal="true" aria-labelledby={headingId}
        onKeyDown={event => {
          if (event.key === "Escape" && !event.nativeEvent.isComposing && showStopConfirmation) {
            event.preventDefault();
            event.stopPropagation();
            dismissStop();
          }
        }}
        className="flex h-full w-[min(480px,100%)] flex-col overflow-hidden bg-surface text-fg shadow-xl">
        <header className="flex items-start gap-3 px-5 py-4">
          <div className="min-w-0 flex-1">
            <div className="text-xs text-fg-muted">
              {zh ? "子任务记录" : "Delegated task"}{!editable && (zh ? " · 只读" : " · Read only")}
            </div>
            <h2 id={headingId} className="mt-1 break-words text-lg font-semibold">{info?.title ?? title}</h2>
            {info && <p className="mt-1 text-xs text-fg-muted">
              {info.agentName ?? (zh ? "未记录执行者" : "No recorded agent")} · {status[info.status]}
              {info.round !== null && ` · ${zh ? "第 " + info.round + " 轮" : "Turn " + info.round}`}
            </p>}
          </div>
          <button ref={closeButton} type="button" className="oc-button oc-button--icon shrink-0" onClick={onClose}
            aria-label={zh ? "关闭子任务记录" : "Close delegated task"}><X size={16} aria-hidden /></button>
        </header>
        {(canStop || stopNotice) && <div className="space-y-2 px-5 pb-4">
          {canStop && !showStopConfirmation && <button ref={stopButton} type="button" className="oc-button oc-button--compact text-red"
            disabled={stopAction === "pending"}
            onClick={() => hasDelegationStopTarget(info) && setAskToStop(info.attemptId)}>
            <Square size={12} aria-hidden /> {zh ? "停止此子任务" : "Stop this child task"}
          </button>}
          {showStopConfirmation && <div className="rounded-lg bg-subtle p-3">
            <p className="text-sm text-fg">
              {zh
                ? "只停止此子任务及它派出的子任务。不会撤销已做的改动；依赖它的任务可能无法继续。"
                : "Stops this task and any tasks it delegated. Changes already made are not reverted. Dependent tasks may be blocked."}
            </p>
            <div className="mt-2 flex flex-wrap gap-2">
              <button ref={cancelButton} type="button" className="oc-button oc-button--compact" onClick={dismissStop}>
                {zh ? "继续执行" : "Keep running"}
              </button>
              <button type="button" className="oc-button oc-button--compact text-red"
                onClick={() => void requestStop()}>{zh ? "确认停止子任务" : "Confirm stop"}</button>
            </div>
          </div>}
          {stopNotice && <p role="status" className="flex items-center gap-2 text-xs text-fg-muted">
            {stopAction === "pending" && <Loader2 size={12} className="animate-spin" aria-hidden />}
            {stopNotice}
          </p>}
        </div>}
        <div className="min-h-0 flex-1 overflow-y-auto px-5 pb-5">
          {!connected && <p role="status" className="text-sm text-fg-muted">
            {zh ? "引擎已断开，当前记录不再更新。" : "Disconnected. This record is no longer updating."}
          </p>}
          {failure && <div className="space-y-2">
            <p role="alert" className="text-sm text-fg-muted">{zh
              ? failure === "unavailable" ? "当前引擎不支持独立子任务记录。" : "暂时无法读取子任务记录。"
              : failure === "unavailable" ? "This engine does not support delegated task details." : "Could not load this delegated task."}</p>
            {failure === "failed" && <button type="button" className="oc-button" onClick={() => setReload(n => n + 1)}>
              {zh ? "重试" : "Retry"}
            </button>}
          </div>}
          {connected && !failure && loading && !info && <p role="status" className="text-sm text-fg-muted">{zh ? "正在读取记录…" : "Loading record…"}</p>}
          {connected && info === null && !failure && <p className="text-sm text-fg-muted">
            {zh ? "没有可读取的独立记录。旧任务可能只保存了执行卡片。" : "No separate record is available for this task."}
          </p>}
          {info?.historyIncomplete && <p className="text-xs text-fg-muted">
            {zh ? "早期记录可能已被清理；只展示可核对的事件。" : "Earlier events may have expired. Only verified records are shown."}
          </p>}
          {info && !info.events.length && !failure && !loading && <p className="text-sm text-fg-muted">
            {zh ? "这项任务暂未留下可展示的事件。" : "This task has no visible events yet."}
          </p>}
          {info?.nextBeforeSeq != null && <button type="button" className="oc-button mb-3" disabled={!connected || incoming}
            onClick={() => setCursor(info.nextBeforeSeq)}>
            {zh ? "加载更早记录" : "Load earlier events"}
          </button>}
          {info?.events.length ? <ol className="space-y-4" aria-label={zh ? "子任务时间线" : "Delegated task history"}>
            {info.events.map(event => <li key={event.seq} className="text-sm">
              <div className="flex flex-wrap items-center gap-2">
                <span className="font-medium">{isDelegationSteerEvent(event.kind) ? events[event.kind] : event.phase || events[event.kind]}</span>
                {event.status && <span className="text-xs text-fg-muted">{status[event.status]}</span>}
                {event.percent !== undefined && <span className="text-xs text-fg-muted">{event.percent}%</span>}
                {event.createdAt > 0 && <time className="ml-auto text-xs tabular-nums text-fg-muted">
                  {new Date(event.createdAt).toLocaleTimeString(zh ? "zh-CN" : "en", { hour: "2-digit", minute: "2-digit" })}
                </time>}
              </div>
              {event.text && !isDelegationSteerEvent(event.kind) &&
                <p className="mt-1 whitespace-pre-wrap break-words text-fg-muted">{event.text}</p>}
            </li>)}
          </ol> : null}
        </div>
        {scopeMatches && info?.attemptId && <DelegatedTaskSteering key={info.attemptId}
          attemptId={info.attemptId} info={info} available={canSteer}
          paused={showStopConfirmation || stopAction === "pending" || stopAction === "accepted"}
          refresh={() => { setCursor(null); setReload(n => n + 1); }} />}
      </div>
    </div>, document.body
  );
}
