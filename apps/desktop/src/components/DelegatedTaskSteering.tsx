import React, { useEffect, useId, useRef, useState } from "react";
import type { DelegatedTaskDetail, DelegatedTaskSteerResult } from "@myagent/protocol-sdk";
import { CornerDownRight, Loader2, Send } from "lucide-react";
import { daemonRpc } from "../lib/daemon-rpc";
import { useI18n } from "../lib/i18n";

const MAX_STEER_CHARS = 600;
type Phase = "sending" | "queued" | "delivered" | "dropped" | "not_active" | "queue_full" | "unconfirmed" | "unsupported";

export function isDelegationSteerEvent(kind: DelegatedTaskDetail["events"][number]["kind"]) {
  return kind === "steer_queued" || kind === "steer_delivered" || kind === "steer_dropped";
}

export function delegationSteerReceipt(events: DelegatedTaskDetail["events"], requestId: string | undefined):
  "queued" | "delivered" | "dropped" | undefined {
  if (!requestId) return;
  for (let i = events.length - 1; i >= 0; i--) {
    const event = events[i];
    if (event.requestId !== requestId) continue;
    if (event.kind === "steer_delivered") return "delivered";
    if (event.kind === "steer_dropped") return "dropped";
    if (event.kind === "steer_queued") return "queued";
  }
}

export function hasDelegationSteerTarget(info: DelegatedTaskDetail | null | undefined): info is DelegatedTaskDetail & { attemptId: string } {
  return Boolean(info?.canSteer === true && info.attemptId && info.status === "running");
}

export function DelegatedTaskSteering({ info, attemptId, available, paused, refresh }: {
  info: DelegatedTaskDetail;
  attemptId: string;
  available: boolean;
  paused: boolean;
  refresh: () => void;
}) {
  const { lang } = useI18n();
  const zh = lang === "zh";
  const textId = useId();
  const descriptionId = useId();
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState("");
  const [state, setState] = useState<{ requestId: string; phase: Phase }>();
  const inFlight = useRef(false);
  const generation = useRef(0);
  const retry = useRef<{ text: string; requestId: string } | undefined>(undefined);
  const input = useRef<HTMLTextAreaElement>(null);
  const toggle = useRef<HTMLButtonElement>(null);
  const restoreFocus = useRef(false);
  const phase = delegationSteerReceipt(info.events, state?.requestId) ?? state?.phase;
  const canSend = available && phase !== "not_active" && phase !== "unsupported";
  const formVisible = open && canSend && !paused;
  const trimmed = draft.trim();

  useEffect(() => () => { generation.current++; inFlight.current = false; }, []);
  useEffect(() => {
    if (formVisible) input.current?.focus({ preventScroll: true });
    else if (restoreFocus.current) {
      restoreFocus.current = false;
      toggle.current?.focus({ preventScroll: true });
    }
  }, [formVisible]);

  useEffect(() => {
    if (state?.phase !== "unconfirmed" || (phase !== "queued" && phase !== "delivered" && phase !== "dropped")) return;
    // A later read may recover a receipt even though the send response was lost.
    // Never discard a newer draft while reconciling an earlier successful request.
    if (retry.current?.text === draft.trim()) {
      setDraft("");
      if (formVisible) restoreFocus.current = true;
      setOpen(false);
    }
    retry.current = undefined;
    setState({ requestId: state.requestId, phase });
  }, [state, phase, draft, formVisible]);

  const status = zh ? {
    sending: "正在发送纠偏…", queued: "纠偏已排队，等待子 Agent 到达下一次可接收指令的位置。",
    delivered: "子 Agent 已接收纠偏，尚未验证是否按新要求执行。",
    dropped: "本次纠偏未交付，子任务已停止或结束。", not_active: "子任务已不再接收纠偏。",
    queue_full: "此子任务的纠偏等待队列或本轮额度已满。", unconfirmed: "未能确认交付请求。重试同一条纠偏会沿用原请求编号。",
    unsupported: "当前引擎不支持对子任务纠偏。"
  } : {
    sending: "Sending guidance…", queued: "Guidance queued. Waiting for the child agent’s next input boundary.",
    delivered: "The child agent received the guidance. Its response has not yet been verified.",
    dropped: "This note was not delivered because the child task stopped or ended.", not_active: "This child task no longer accepts guidance.",
    queue_full: "This child task reached its pending or per-attempt guidance limit.",
    unconfirmed: "The request could not be confirmed. Retrying this note uses the same request ID.",
    unsupported: "This engine does not support guidance for a child task."
  };
  const lostInput = phase === "queued" && !["running", "stopping"].includes(info.status);
  const notice = lostInput
    ? (zh ? "子任务已离开执行状态，没有收到可核对的纠偏交付回执。" : "The task stopped running before a delivery receipt could be verified.")
    : phase && status[phase];

  async function submit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!formVisible || info.attemptId !== attemptId || !trimmed || trimmed.length > MAX_STEER_CHARS ||
        inFlight.current || daemonRpc.getState() !== "open") return;
    const requestId = retry.current?.text === trimmed ? retry.current.requestId : globalThis.crypto.randomUUID();
    retry.current = { requestId, text: trimmed };
    inFlight.current = true;
    const current = ++generation.current;
    setState({ requestId, phase: "sending" });
    try {
      const result = await daemonRpc.request<DelegatedTaskSteerResult>("task.delegation.steer", {
        taskId: info.taskId, boardTaskId: info.boardTaskId, attemptId, requestId, text: trimmed
      });
      if (current !== generation.current) return;
      if (result?.status === "queued" || result?.status === "duplicate") {
        setState({ requestId, phase: "queued" });
        retry.current = undefined;
        setDraft("");
        restoreFocus.current = true;
        setOpen(false);
      } else {
        setState({ requestId, phase: result?.status === "queue_full" || result?.status === "not_active" ? result.status : "unconfirmed" });
      }
    } catch (error) {
      if (current === generation.current) {
        const unsupported = typeof error === "object" && error !== null &&
          (("code" in error && error.code === -32601) ||
            ("message" in error && typeof error.message === "string" && /method not found/i.test(error.message)));
        setState({ requestId, phase: unsupported ? "unsupported" : "unconfirmed" });
      }
    } finally {
      if (current === generation.current) {
        inFlight.current = false;
        refresh();
      }
    }
  }

  if ((!canSend || paused) && !notice) return null;
  return (
    <div className="max-h-[55%] shrink-0 space-y-2 overflow-y-auto px-5 pb-4 pt-2">
      {notice && <p role="status" className="flex items-center gap-2 text-xs text-fg-muted">
        {phase === "sending" && <Loader2 size={12} className="animate-spin" aria-hidden />}
        {notice}
      </p>}
      {canSend && !paused && !formVisible && <button ref={toggle} type="button" className="oc-button oc-button--compact"
        onClick={() => setOpen(true)}>
        <CornerDownRight size={13} aria-hidden />{zh ? "给此子 Agent 纠偏" : "Guide this child agent"}
      </button>}
      {formVisible && <form className="space-y-2 rounded-lg bg-subtle p-3" onSubmit={event => void submit(event)}
        onKeyDown={event => {
          if (event.key === "Escape" && !event.nativeEvent.isComposing && !inFlight.current) {
            event.preventDefault();
            event.stopPropagation();
            restoreFocus.current = true;
            setOpen(false);
          }
        }}>
        <label htmlFor={textId} className="text-sm font-medium">{zh ? "补充执行要求" : "Additional guidance"}</label>
        <textarea id={textId} ref={input} value={draft} onChange={event => setDraft(event.target.value)} rows={3}
          aria-describedby={descriptionId} maxLength={MAX_STEER_CHARS} readOnly={phase === "sending"}
          className="oc-field block w-full resize-y p-2 text-sm"
          placeholder={zh ? "例如：先只核对文档，不改源码。" : "For example: Check the documentation first without editing source files."} />
        <p id={descriptionId} className="text-xs text-fg-muted">{zh
          ? "只发给此子任务，不会放宽原有权限。活动记录不保存原文；引擎重启不会继续投递。"
          : "Only this child task receives the note. Permissions stay unchanged. Activity does not store its text or resume delivery after an engine restart."}</p>
        <div className="flex justify-end gap-2">
          <button type="button" disabled={phase === "sending"} className="oc-button oc-button--compact"
            onClick={() => { restoreFocus.current = true; setOpen(false); }}>{zh ? "收起" : "Hide"}</button>
          <button type="submit" disabled={!trimmed || phase === "sending"} className="oc-button oc-button--compact oc-button--primary">
            <Send size={13} aria-hidden /> {zh ? "发送纠偏" : "Send guidance"}
          </button>
        </div>
      </form>}
    </div>
  );
}
