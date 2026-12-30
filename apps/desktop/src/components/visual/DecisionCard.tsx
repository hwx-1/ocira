import { createContext, useContext, useEffect, useId, useRef, useState } from "react";
import { ArrowRight, Check, ChevronDown, ChevronLeft, ChevronUp, CircleHelp, Lightbulb, LoaderCircle, ShieldAlert } from "lucide-react";
import { daemonRpc } from "../../lib/daemon-rpc";
import { useI18n } from "../../lib/i18n";
import { completeAnswer, decisionQueue, reviewable, type Answer, type Decision, type DecisionTask } from "../../lib/decision-queue";
import type { ApprovalItem, TaskDetail } from "../../lib/workspace-types";
import { DiffView } from "../DiffView";
import { ApprovalBoundary, ApprovalOnceNote } from "./ApprovalBoundary";
import { GitDecisionCardBody, isGitDecisionAction } from "./GitDecisionCardBody";
import "./decision-card.css";

interface DecisionState {
  details: Record<string, TaskDetail>;
  approvals: ApprovalItem[];
  connected: boolean;
  approvalsReady: boolean;
  busy: Record<string, "approve" | "reject">;
  ensureDetail: (id: string, force?: boolean) => Promise<void>;
  refresh: (id: string) => Promise<void>;
  resolve: (id: string, approved: boolean, feedback?: string) => Promise<boolean>;
}

export const DecisionContext = createContext<DecisionState | null>(null);

const secondary = "inline-flex min-h-7 shrink-0 items-center justify-center gap-1 rounded-lg px-2 text-xs text-fg-muted hover:bg-hover hover:text-fg disabled:opacity-45";
const primary = "inline-flex min-h-8 items-center justify-center gap-1.5 rounded-full px-3.5 text-xs font-medium disabled:opacity-40";

/** Mounted next to (never in place of) the composer. No document-level shortcut or focus trap. */
export function DecisionCard({ tasks }: { tasks: DecisionTask[] }) {
  const state = useContext(DecisionContext);
  const [current, setCurrent] = useState<string>();
  const [receipt, setReceipt] = useState("");
  const { lang } = useI18n();
  const en = lang === "en";
  const items = state ? decisionQueue(tasks, state.details, state.approvals) : [];
  const active = items.find(item => item.key === current) ?? items[0];
  const missing = tasks.filter(t => t.status === "waiting_input" && !state?.details[t.id]?.loaded).map(t => t.id);
  const load = state?.ensureDetail;
  const requested = JSON.stringify([...new Set(missing)]);
  useEffect(() => {
    if (state?.connected && load) {
      for (const id of JSON.parse(requested) as string[]) void load(id);
    }
  }, [state?.connected, requested, load]);
  useEffect(() => {
    setCurrent(active?.key);
  }, [active?.key]);
  useEffect(() => {
    if (!receipt) return;
    const timeout = window.setTimeout(() => setReceipt(""), 2400);
    return () => window.clearTimeout(timeout);
  }, [receipt]);
  if (!state) return null;
  if (!active) return receipt ? <div role="status" className="my-1 flex items-center gap-1.5 px-2 text-xs text-fg-muted">
    <Check aria-hidden size={14} className="text-green" />{receipt}
  </div> : null;
  return (
    <CardBody key={active.key} decision={active} state={state} en={en} count={items.length} onReceipt={setReceipt} />
  );
}

function ReviewDetails({ approval, en }: { approval: ApprovalItem; en: boolean }) {
  const { payload, actionType } = approval;
  // Only collapse the exact same target already named in the review boundary.
  // Renames, additions, deletions and any unexpected paths remain visible.
  const repeated = actionType === "fs.writeFile" && payload.filePath
    ? `--- a/${payload.filePath}\n+++ b/${payload.filePath}\n` : undefined;
  const diff = repeated && payload.unifiedDiff?.startsWith(repeated + "@@ ")
    ? payload.unifiedDiff.slice(repeated.length) : payload.unifiedDiff;
  return (
    <div className="mb-2 grid min-w-0 gap-1.5 text-xs leading-5">
      <ApprovalBoundary approval={approval} />
      {isGitDecisionAction(actionType) && (
        <GitDecisionCardBody
          actionType={actionType}
          en={en}
          payload={{
            planId: payload.planId,
            planFingerprint: payload.planFingerprint,
            action: payload.action,
            repoId: payload.repoId,
            repoName: payload.repoName,
            repoPath: payload.repoPath,
            botName: payload.botName,
            plan: payload.gitPlan,
            targets: payload.targets,
            excludesSummary: payload.excludesSummary,
            expiresAt: payload.expiresAt,
            stale: payload.stale,
            clarification: payload.clarification
          }}
        />
      )}
      {actionType === "terminal.complete" && <div className="break-all rounded-lg bg-subtle p-2 font-code">
        {payload.workerId} · {payload.branch}<br />
        {en ? "Parent" : "父提交"} {payload.parent?.slice(0, 12)} · {en ? "Tree" : "文件树"} {payload.tree?.slice(0, 12)}
      </div>}
      {actionType === "plan.review" && payload.plan && <ol className="m-0 list-decimal pl-5">
        {payload.plan.nodes.map((node, i) => <li key={i}>
          <strong>{node.title}</strong> · {node.expertId}
          {node.instruction && <div className="whitespace-pre-wrap text-fg-muted">{node.instruction}</div>}
          {node.dependsOn.length > 0 && <div>{en ? "Depends on: " : "依赖："}{node.dependsOn.join(", ")}</div>}
        </li>)}
      </ol>}
      {payload.command && <pre data-approval-command className="m-0 font-code whitespace-pre-wrap break-all">{payload.command}</pre>}
      {diff && <DiffView diffText={diff} filePath={actionType === "fs.writeFile" ? undefined : payload.filePath} />}
      {!reviewable(approval) && <span className="text-red">{en ? "Missing details. Cannot allow." : "操作详情不完整，无法允许。"}</span>}
    </div>
  );
}

function CardBody({ decision, state, count, en, onReceipt }: {
  decision: Decision; state: DecisionState; count: number; en: boolean; onReceipt: (message: string) => void;
}) {
  const title = useId();
  const panel = useId();
  const toggle = useRef<HTMLButtonElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const [collapsed, setCollapsed] = useState(false);
  const [index, setIndex] = useState(0);
  const [answers, setAnswers] = useState<Record<number, Answer>>({});
  const [approved, setApproved] = useState<boolean>();
  const [feedback, setFeedback] = useState("");
  const [cancel, setCancel] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const lock = useRef(false);
  const [acknowledged, setAcknowledged] = useState(false);
  const refresh = useRef(state.refresh);
  refresh.current = state.refresh;
  const { task, round } = decision;
  useEffect(() => {
    if (!acknowledged) return;
    // Repair a lost broadcast after a valid reply without ever replaying the user's decision.
    const id = window.setTimeout(() => void refresh.current(task.id), 1200);
    return () => window.clearTimeout(id);
  }, [acknowledged, task.id]);
  const input = decision.kind === "question" ? decision.input : undefined;
  const approval = decision.kind === "approval" ? decision.approval : undefined;
  const questions = input?.sections.flatMap(section =>
    section.questions.map(q => ({
      ...q,
      summary: section.summary,
      completed: section.completed,
      remaining: section.remaining,
      node: state.details[task.id]?.nodes[section.nodeId]?.title
    }))) ?? [];
  const q = questions[index];
  const answer = answers[index];
  const custom = answer && "text" in answer;
  const plan = approval?.actionType === "plan.review";
  const cli = approval?.actionType === "terminal.complete";
  const singleAction = approval?.actionType === "fs.writeFile" || approval?.actionType === "pty.execCommand";
  const showFeedback = approval && approved === false;
  const ready = state.connected && (input ? state.details[task.id]?.loaded : state.approvalsReady);
  const blocked = !ready || busy || !!(approval && state.busy[approval.approvalId]);
  const next = !cancel && index < questions.length - 1;
  const valid = approval ? approved !== undefined && (approved ? reviewable(approval) : !plan || !!feedback.trim())
    : cancel || (completeAnswer(answer) && (next || questions.every((_, i) => completeAnswer(answers[i]))));
  const action = cancel ? (en ? "Stop task" : "确认停止") :
    next ? (en ? "Next" : "下一题") : approval
      ? approved === true && cli ? (en ? "Confirm and commit" : "确认并提交") : approved === true && singleAction ? (en ? "Confirm" : "确认允许") : approved === true ? (en ? "Allow once" : "仅允许本次") : approved === false ? (en ? "Confirm rejection" : "确认拒绝") : (en ? "Confirm" : "确认选择")
      : (en ? "Submit answers" : "提交回答");
  const update = (value: Answer) => {
    setError("");
    setAnswers(prev => ({ ...prev, [index]: value }));
  };
  const move = (to: number) => {
    setIndex(to);
    setError("");
    requestAnimationFrame(() => heading.current?.focus());
  };
  const submit = async () => {
    if (!valid || blocked || lock.current || daemonRpc.getState() !== "open") return;
    if (next) { move(index + 1); return; }
    lock.current = true;
    setBusy(true);
    setError("");
    try {
      const taskId = task.id;
      if (input) {
        const inputKey = { requestId: input.requestId, round };
        if (cancel) {
          const res = await daemonRpc.request<{ cancelled: boolean; taskId: string }>("task.cancel", { taskId, inputKey });
          if (res?.cancelled !== true || res.taskId !== taskId) throw new Error();
          onReceipt(en ? "Task stopped" : "任务已停止");
        } else {
          const inputReply = { ...inputKey, answers: questions.map((_, i) => answers[i]) };
          const res = await daemonRpc.request<{ taskId: string; round: number }>("task.followUp", { taskId, inputReply });
          if (res?.taskId !== taskId || res.round !== round + 1) throw new Error();
          onReceipt(en ? "Answers sent" : "回答已提交");
        }
      } else if (approval && approved !== undefined) {
        const ok = await state.resolve(approval.approvalId, approved, !approved ? feedback.trim() : undefined);
        if (!ok) throw new Error();
        onReceipt(approved ? (en ? "Allowed once" : "本次已允许") : (en ? "Rejected" : "已拒绝"));
      }
      setAcknowledged(true);
    } catch {
      await state.refresh(task.id);
      lock.current = false;
      setBusy(false);
      setError(en ? "No confirmation. Review and retry." : "未收到确认，请检查后重试。");
    }
  };
  const choice = (value: number, label: string, checked: boolean, select: () => void, disabled = false) => (
    <label key={value} className="oc-decision-option" data-selected={checked}>
      <input type="radio" className="sr-only" name={panel} checked={checked} disabled={busy || disabled} onChange={select} />
      <span aria-hidden="true" className="oc-decision-check">{checked ? <Check size={12} aria-hidden /> : value + 1}</span>
      <span className="min-w-0 flex-1 whitespace-pre-wrap">{label}</span>
    </label>
  );
  const kind = cli ? (en ? "Review CLI result" : "复核 CLI 本轮结果") : approval ? en ? "Approval required" : "需要审批" : en ? "Your input" : "需要你决定";
  const options = (
    <div role="radiogroup" aria-label={kind}>
      {approval ? <>
        {choice(0, cli ? (en ? "I checked the result. Commit to the task branch." : "已核对结果，提交到任务分支") : plan ? (en ? "Approve this plan" : "通过本轮计划") : (en ? "Allow once" : "仅允许一次"),
          approved === true, () => { setApproved(true); setError(""); }, !reviewable(approval))}
        {choice(1, cli ? (en ? "Keep the draft and pause" : "保留草稿，暂停后续任务") : plan ? (en ? "Request changes" : "驳回并说明原因") : (en ? "Decline" : "拒绝"),
          approved === false, () => { setApproved(false); setError(""); })}
      </> : <>
        {q?.options?.map((option, i) => choice(i, option, !!answer && "choice" in answer && answer.choice === i,
          () => update({ choice: i })))}
        {!!q?.options?.length && choice(q.options.length, en ? "Other" : "其他回答", !!custom, () => update({ text: "" }))}
      </>}
    </div>
  );
  const response = (showFeedback || q && (!q.options?.length || custom)) && <textarea rows={2} maxLength={2000}
    className="oc-field mt-1 block w-full resize-none rounded-xl px-3 py-2 text-[13px] text-fg"
    disabled={busy} aria-label={approval ? (en ? "Feedback" : "审阅意见") : (en ? "Your answer" : "你的回答")}
    placeholder={approval ? (plan ? (en ? "Required: what should change?" : "请说明要调整的内容（必填）") : (en ? "Optional feedback" : "审阅意见（可选）"))
      : (en ? "Type your answer" : "输入你的回答")}
    value={approval ? feedback : custom ? answer.text : ""}
    onChange={event => approval ? setFeedback(event.target.value) : update({ text: event.target.value })} />;
  return (
    <section tabIndex={-1} className="oc-decision" data-decision={decision.kind} data-collapsed={collapsed} data-single-action={singleAction || undefined}
      role="dialog" aria-modal="false" aria-labelledby={title} aria-busy={busy}
      onKeyDown={event => {
        if (event.nativeEvent.isComposing) return;
        if (event.key === "Escape" && !collapsed) {
          event.stopPropagation();
          event.preventDefault();
          if (cancel) setCancel(false);
          else setCollapsed(true);
          toggle.current?.focus();
        }
      }}>
      <div className="oc-decision-header flex min-w-0 items-center gap-2 px-1">
        {approval ? <ShieldAlert size={15} aria-hidden className="shrink-0 text-amber" /> : <CircleHelp size={15} aria-hidden className="shrink-0" />}
        <span id={title} aria-live="polite" className="shrink-0 text-xs font-medium">{kind}
          {count > 1 ? " · " + count : ""}</span>
        <span data-decision-owner className="min-w-0 flex-1 truncate text-[11px] text-fg-muted" title={task.label}>
          {task.label}
        </span>
        <span data-decision-owner className="shrink-0 text-[11px] text-fg-muted" title={task.id}>
          {task.id.slice(-8)} · {en ? "Turn " + round : "第 " + round + " 轮"}
        </span>
        <button type="button" className={secondary} ref={toggle} data-decision-toggle aria-controls={panel} aria-expanded={!collapsed}
          aria-label={collapsed ? (en ? "Expand decision" : "展开决策") : (en ? "Decide later" : "稍后处理")}
          onClick={() => { setCollapsed(!collapsed); setCancel(false); }}>
          {collapsed ? <ChevronUp size={15} /> : <ChevronDown size={15} />}
        </button>
      </div>
      <div id={panel} hidden={collapsed} className="oc-decision-panel">
        <div className="oc-decision-body" key={cancel ? "cancel" : index}>
          {cancel ? <p className="my-2 text-sm">{en ? "Stop this task and clear queued follow-ups? Existing work will be kept." :
            "停止本任务并取消排队中的追问？已有改动会保留。"}</p> : <>
            {q?.summary && <div className="mb-1 text-xs leading-5 text-fg-muted">{q.summary}</div>}
            {q?.completed && q.completed.length > 0 && (
              <div className="mb-2 rounded-lg bg-subtle/80 px-2.5 py-2 text-xs leading-5">
                <div className="mb-1 font-medium text-fg">{en ? "Completed in this stage" : "本阶段已完成"}</div>
                <ul className="m-0 list-disc pl-4 text-fg-muted">
                  {q.completed.map((item, idx) => <li key={idx}>{item}</li>)}
                </ul>
                {q.remaining && (
                  <div className="mt-1 text-fg-faint">{en ? "Up next: " : "后续阶段："}{q.remaining}</div>
                )}
              </div>
            )}
            <h3 tabIndex={-1} ref={heading} className="m-0 mb-2 text-[14px] leading-5 font-semibold whitespace-pre-wrap outline-none">
              {questions.length > 1 && <span className="mr-2 text-xs font-normal text-fg-muted">{index + 1} / {questions.length}</span>}
              {q?.question ?? approval?.summary}
            </h3>
            {input && input.sections.length > 1 && q.node && <div className="mb-1 text-xs text-fg-muted">{q.node}</div>}
            {q?.recommendation && <p className="mt-0 mb-2 flex gap-1.5 text-xs leading-5 text-fg-muted">
              <Lightbulb size={14} className="mt-0.5 shrink-0" aria-hidden /><span>{en ? "Suggestion: " : "建议："}{q.recommendation}</span>
            </p>}
            {approval && <ReviewDetails approval={approval} en={en} />}
            {!singleAction && <>{options}{response}</>}
          </>}
        </div>
        {error && <div role="alert" className="px-1 text-xs text-red">{error}</div>}
        <div className="oc-decision-footer mt-1 flex flex-wrap items-center gap-1">
          {input && !cancel && <button type="button" className={secondary} disabled={busy} onClick={() => { setCancel(true); setError(""); }}>
            {en ? "Stop task" : "停止任务"}
          </button>}
          <div className="min-w-0 flex-1 pl-1 text-[11px] leading-4 text-fg-muted" role="status">
            {!ready ? state.connected ? <button type="button" className={secondary} onClick={() => void state.refresh(task.id)}>{en ? "Refresh" : "重新同步"}</button> : (en ? "Offline" : "等待重连")
              : !cancel && (approval ? <ApprovalOnceNote compact={singleAction} /> : (en ? "This does not grant permissions" : "回答不代表授权"))}
          </div>
          {/* Keep the decision accessible even with a long command or a multi-page diff. */}
          {singleAction && <>{options}{response}</>}
          {cancel || index > 0 ? <button className={secondary} type="button" disabled={busy} onClick={() => {
            if (cancel) { setCancel(false); setError(""); } else move(index - 1);
          }}><ChevronLeft size={13} />{cancel ? (en ? "Back" : "返回") : (en ? "Previous" : "上一题")}</button> : null}
          <button type="button" className={primary + (cancel || approved === false ? " bg-red text-white" : " bg-accent text-accent-contrast")}
            disabled={blocked || !valid} onClick={() => void submit()}>
            {busy && <LoaderCircle size={13} aria-hidden className="motion-safe:animate-spin" />}
            {error ? (en ? "Retry · " : "重试 · ") : ""}{action}
            {!busy && <ArrowRight aria-hidden size={13} />}
          </button>
        </div>
      </div>
    </section>
  );
}
