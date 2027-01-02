import { createContext, useContext, useEffect, useId, useRef, useState, type RefObject } from "react";
import { ArrowRight, Check, ChevronDown, ChevronLeft, ChevronRight, ChevronUp, CircleHelp, CircleSlash, Lightbulb, LoaderCircle, ShieldAlert } from "lucide-react";
import { GIT_APPROVAL_TTL_MS } from "@myagent/protocol-sdk";
import { daemonRpc } from "../../lib/daemon-rpc";
import { useI18n } from "../../lib/i18n";
import { canGrantConversation, completeAnswer, decisionQueue, reviewable, type Answer, type Decision, type DecisionTask } from "../../lib/decision-queue";
import type { ApprovalItem, TaskDetail } from "../../lib/workspace-types";
import { DiffView } from "../DiffView";
import { ApprovalBoundary, ApprovalOnceNote } from "./ApprovalBoundary";
import { GitDecisionCardBody, isGitDecisionAction } from "./GitDecisionCardBody";
import "./decision-card.css";

export type DecisionApprovalScope =
  | "conversation"
  | "server-readonly"
  | "tool"
  | "permanent-readonly"
  | "permanent-tool";

interface DecisionState {
  reviewTargets?: Map<string, (focus: boolean) => boolean>;
  details: Record<string, TaskDetail>;
  approvals: ApprovalItem[];
  connected: boolean;
  approvalsReady: boolean;
  busy: Record<string, "approve" | "reject">;
  ensureDetail: (id: string, force?: boolean) => Promise<void>;
  refresh: (id: string) => Promise<void>;
  resolve: (id: string, approved: boolean, feedback?: string, scope?: DecisionApprovalScope) => Promise<boolean>;
}

export const DecisionContext = createContext<DecisionState | null>(null);
type ApprovalDraft = { selection?: "once" | DecisionApprovalScope | "reject"; feedback: string };
type Receipt = { taskId: string; message: string; rejected: boolean; target?: string; followUpCommand?: string;
  expiresAt?: number; sending?: boolean; sendFailed?: boolean };
type ApprovalPager = { index: number; total: number; move: (to: number, draft: ApprovalDraft) => void };

const secondary = "inline-flex min-h-7 shrink-0 items-center justify-center gap-1 rounded-lg px-2 text-xs text-fg-muted hover:bg-hover hover:text-fg disabled:opacity-45";
const primary = "inline-flex min-h-8 items-center justify-center gap-1.5 rounded-full px-3.5 text-xs font-medium disabled:opacity-40";

/** Mounted next to (never in place of) the composer. No document-level shortcut or focus trap. */
export function DecisionCard({
  tasks,
  approvalId,
  onFollowUpCommand
}: {
  tasks: DecisionTask[];
  approvalId?: string;
  onFollowUpCommand?: (command: string) => Promise<unknown> | void;
}) {
  const state = useContext(DecisionContext);
  const heading = useRef<HTMLHeadingElement>(null);
  const [current, setCurrent] = useState<string>();
  const [receipt, setReceipt] = useState<Receipt>();
  const [drafts, setDrafts] = useState<Record<string, ApprovalDraft>>({});
  const { lang } = useI18n();
  const en = lang === "en";
  const items = state ? decisionQueue(tasks, state.details, state.approvals)
    .filter(item => !approvalId || (item.kind === "approval" && item.approval.approvalId === approvalId)) : [];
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
    if (!active) setDrafts({});
  }, [active?.key]);
  useEffect(() => {
    if (!receipt) return;
    const delay = receipt.expiresAt ? Math.max(0, receipt.expiresAt - Date.now()) : receipt.rejected ? 3600 : 2400;
    const timeout = window.setTimeout(() => setReceipt(undefined), delay);
    return () => window.clearTimeout(timeout);
  }, [receipt]);
  if (!state) return null;
  if (!active) return receipt && (tasks.some(t => t.id === receipt.taskId) || receipt.taskId.startsWith("git:")) ? <div role="status" data-decision-receipt
    className="mb-3 flex min-h-8 items-start gap-2 px-2 py-2 text-xs text-fg-muted">
    {receipt.rejected ? <CircleSlash aria-hidden size={15} className="shrink-0" /> : <Check aria-hidden size={14} className="shrink-0 text-green" />}
    <div className="min-w-0 flex-1">
      <span className={receipt.rejected ? "text-[13px] font-medium text-fg" : undefined}>{receipt.message}</span>
      {receipt.target && <code dir="ltr" className="mt-1.5 block truncate" title={receipt.target}>{receipt.target}</code>}
      {receipt.followUpCommand && (
        <div className="mt-1.5 flex flex-wrap items-center gap-2">
          <code dir="ltr" className="min-w-0 max-w-full break-all rounded bg-subtle px-2 py-0.5 font-code text-[11px] text-fg">{receipt.followUpCommand}</code>
          {onFollowUpCommand && (
            <button
              type="button" disabled={receipt.sending || !state.connected}
              className="oc-button oc-button--primary oc-button--compact h-6 px-2.5 text-[11px]"
              onClick={async () => {
                const command = receipt.followUpCommand!;
                setReceipt({ ...receipt, sending: true, sendFailed: false });
                try {
                  const sent = await onFollowUpCommand(command);
                  if (sent === false) throw new Error();
                  setReceipt(prev => prev?.followUpCommand === command ? undefined : prev);
                } catch {
                  setReceipt(prev => prev?.followUpCommand === command ? { ...prev, sending: false, sendFailed: true } : prev);
                }
              }}
            >
              {receipt.sending ? (en ? "Sending…" : "发送中…") : (en ? "Run approved plan" : "发送执行命令")}
            </button>
          )}
          {receipt.sendFailed && <span role="alert" className="text-red">
            {en ? "No confirmation. Check the conversation before retrying." : "未收到发送确认，请核对会话后再试。"}
          </span>}
        </div>
      )}
    </div>
  </div> : null;
  const batch = items.filter(item => item.task.id === active.task.id &&
    item.kind === "approval" && canGrantConversation(item.approval));
  const index = batch.indexOf(active);
  const pager: ApprovalPager | undefined = index >= 0 && batch.length > 1 ? {
    index, total: batch.length,
    move(to, draft) {
      setDrafts(prev => ({ ...prev, [active.key]: draft }));
      setCurrent(batch[to].key);
      requestAnimationFrame(() => heading.current?.focus({ preventScroll: true }));
    }
  } : undefined;
  return <CardBody key={active.key} decision={active} embedded={!!approvalId} state={state} en={en}
    draft={drafts[active.key]} pager={pager} heading={heading} count={items.length}
    onReceipt={(message, denied, followUpCommand) => setReceipt({ taskId: active.task.id, message, rejected: !!denied,
      followUpCommand,
      expiresAt: followUpCommand && active.kind === "approval"
        ? Math.min(active.approval.payload.expiresAt ?? Infinity, Date.now() + GIT_APPROVAL_TTL_MS) : undefined,
      target: denied?.actionType === "pty.execCommand" ? denied.payload.command :
        denied?.actionType === "fs.writeFile" ? denied.payload.filePath : undefined })} />;
}

// Only shorten the host's exact template. Unknown summaries and the literal command stay intact.
function approvalHeadline({ actionType, summary, payload }: ApprovalItem, en: boolean) {
  if (actionType !== "pty.execCommand" || !payload.command) return summary;
  const escalated = Boolean(payload.escalated);
  const background = summary.startsWith("后台");
  const action = escalated
    ? (background ? "后台脱沙箱执行本机命令" : "脱沙箱执行本机命令")
    : (background ? "后台执行终端命令" : "执行终端命令");
  const prefix = `${action}: ${payload.command} (`;
  if (!summary.startsWith(prefix) || !summary.endsWith(")")) return summary;
  const purpose = summary.slice(prefix.length, -1).trim();
  const label = en
    ? escalated
      ? (background ? "Run unsandboxed background command" : "Run unsandboxed host command")
      : (background ? "Run in the background" : "Run terminal command")
    : action;
  if (escalated) return label;
  return purpose && purpose !== "执行终端命令" ? label + (en ? " · " : "，") + purpose : label;
}

function ReviewDetails({ approval, en }: { approval: ApprovalItem; en: boolean }) {
  const { payload, actionType } = approval;
  // Only collapse the exact same target already named in the review boundary.
  // Renames, additions, deletions and any unexpected paths remain visible.
  const file = payload.filePath;
  const repeated = actionType === "fs.writeFile" && file && !/[\n\r]/.test(file) && [
    `--- a/${file}\n+++ b/${file}\n`,
    // The local workspace writer uses diff.createTwoFilesPatch with identical file names.
    `Index: ${file}\n${"=".repeat(67)}\n--- ${file}\n+++ ${file}\n`
  ].find(header => payload.unifiedDiff?.startsWith(header + "@@ "));
  const diff = repeated && payload.unifiedDiff
    ? payload.unifiedDiff.slice(repeated.length) : payload.unifiedDiff;
  return (
    <div className="oc-decision-details mb-2 grid min-w-0 gap-1.5 text-xs leading-5">
      <ApprovalBoundary approval={approval} />
      {actionType === "mcp.tool" && (payload.serverName || payload.toolName) && (
        <div data-mcp-approval-meta className="flex flex-wrap items-center gap-1.5 text-[11px] text-fg-muted">
          {payload.serverName && <span className="rounded bg-subtle px-2 py-0.5 font-medium text-fg">{payload.serverName}</span>}
          {payload.toolName && <code className="rounded bg-subtle px-2 py-0.5 font-code text-fg">{payload.toolName}</code>}
          {payload.toolName && payload.toolName !== "initialize" && (
            <span className="rounded bg-subtle px-2 py-0.5">
              {payload.readOnlyMcp ? (en ? "Read-only tool" : "只读工具") : (en ? "Write / side-effect tool" : "写入 / 变更工具")}
            </span>
          )}
        </div>
      )}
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
            identity: payload.identity,
            conversation: payload.conversation,
            message: payload.message,
            effects: payload.effects,
            excludes: payload.excludes,
            details: payload.details,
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
      {payload.command && <pre data-approval-command className="m-0 min-w-0 select-text rounded-lg bg-subtle px-3 py-2 font-code text-[13px] leading-5 whitespace-pre-wrap break-all" dir="ltr">{payload.command}</pre>}
      {diff && <DiffView diffText={diff} filePath={actionType === "fs.writeFile" ? undefined : payload.filePath} />}
      {!reviewable(approval) && <span className="text-red">{en ? "Missing details. Cannot allow." : "操作详情不完整，无法允许。"}</span>}
    </div>
  );
}

function ApprovalNote({ canAlwaysAllow, isMcpToolCall, selection, singleAction, en, batch }: {
  canAlwaysAllow: boolean; isMcpToolCall?: boolean; selection: ApprovalDraft["selection"]; singleAction: boolean; en: boolean; batch?: number;
}) {
  if (isMcpToolCall) {
    if (selection === "reject") return null;
    if (selection === "permanent-readonly") {
      return <span className="text-amber">{en ? "Permanently allow read-only calls on this MCP server. Revoke anytime in Settings → Plugins / MCP." : "持久放行该 MCP 服务的只读调用；随时可在「设置 → 插件 / MCP」撤销。"}</span>;
    }
    if (selection === "permanent-tool") {
      return <span className="text-amber">{en ? "Permanently allow this MCP tool. Revoke anytime in Settings → Plugins / MCP." : "持久放行该 MCP 工具；随时可在「设置 → 插件 / MCP」撤销。"}</span>;
    }
    if (selection === "server-readonly") {
      return <span className="text-amber">{en ? "Allow read-only calls on this MCP server for this task only." : "仅在当前任务内自动放行该 MCP 服务的只读调用。"}</span>;
    }
    if (selection === "tool") {
      return <span className="text-amber">{en ? "Allow this MCP tool for this task only." : "仅在当前任务内自动放行该 MCP 工具。"}</span>;
    }
    return <ApprovalOnceNote compact={singleAction} />;
  }
  if (!canAlwaysAllow || selection === "once") return <ApprovalOnceNote compact={singleAction} />;
  if (selection === "reject") return null;
  if (!selection) return <>{en ? "Always allow applies only to this conversation." : "「始终允许」仅对当前对话生效。"}</>;
  return <span className="text-amber">{batch
    ? (en ? `Allow all ${batch} requests and future workspace writes and terminal commands in this conversation. Sandbox limits stay in place.`
      : `同时允许这 ${batch} 项申请。此对话后续的工作区写入和终端命令不再询问，沙箱范围不变。`)
    : (en ? "Allow workspace writes and terminal commands in this conversation. Sandbox limits stay in place."
      : "此对话后续的工作区写入和终端命令不再询问，沙箱范围不变。")}</span>;
}

function CardBody({ decision, embedded, state, count, en, onReceipt, draft, pager, heading }: {
  decision: Decision; embedded: boolean; state: DecisionState; count: number; en: boolean;
  onReceipt: (message: string, denied?: ApprovalItem, followUpCommand?: string) => void;
  draft?: ApprovalDraft; pager?: ApprovalPager; heading: RefObject<HTMLHeadingElement | null>;
}) {
  const title = useId();
  const panel = useId();
  const toggle = useRef<HTMLButtonElement>(null);
  const [collapsed, setCollapsed] = useState(false);
  const [index, setIndex] = useState(0);
  const [answers, setAnswers] = useState<Record<number, Answer>>({});
  const [selection, setSelection] = useState<ApprovalDraft["selection"]>(draft?.selection);
  const approved = selection === undefined ? undefined : selection !== "reject";
  const always = selection === "conversation";
  const [feedback, setFeedback] = useState(draft?.feedback ?? "");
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
  const gitExpiresAt = approval?.actionType.startsWith("git.") ? (approval.payload.expiresAt ?? approval.payload.gitPlan?.expiresAt) : undefined;
  const [, setExpiryTick] = useState(0);
  useEffect(() => {
    if (!gitExpiresAt) return;
    const remaining = gitExpiresAt - Date.now();
    if (remaining <= 0) return;
    const id = window.setTimeout(() => setExpiryTick((n) => n + 1), remaining + 20);
    return () => window.clearTimeout(id);
  }, [gitExpiresAt]);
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
  const isMcp = approval?.actionType === "mcp.tool";
  const isMcpToolCall = isMcp && Boolean(approval.payload.toolName && approval.payload.toolName !== "initialize");
  const mcpReadOnly = isMcpToolCall && approval.payload.readOnlyMcp === true;
  const escalatedShell = approval?.actionType === "pty.execCommand" && approval.payload.escalated === true;
  const singleAction = approval?.actionType === "fs.writeFile" || approval?.actionType === "pty.execCommand" || isMcp ||
    Boolean(approval && isGitDecisionAction(approval.actionType));
  const canAlwaysAllow = !!approval && canGrantConversation(approval);
  const target = !embedded && (canAlwaysAllow || isMcp) ? approval.approvalId : undefined;
  const { reviewTargets } = state;
  useEffect(() => {
    if (!reviewTargets || !target) return;
    const reveal = (focus: boolean) => {
      if (!toggle.current?.getClientRects().length) return false;
      if (!focus) return true;
      setCollapsed(false);
      requestAnimationFrame(() => {
        const card = toggle.current?.closest("section");
        card?.scrollIntoView({ block: "nearest" });
        card?.focus({ preventScroll: true });
      });
      return true;
    };
    reviewTargets.set(target, reveal);
    return () => { if (reviewTargets.get(target) === reveal) reviewTargets.delete(target); };
  }, [reviewTargets, target]);
  const showFeedback = approval && approved === false;
  const ready = state.connected && (input ? state.details[task.id]?.loaded : state.approvalsReady);
  const blocked = !ready || busy || !!(approval && state.busy[approval.approvalId]);
  const next = !cancel && index < questions.length - 1;
  const validScope =
    selection === "once" ||
    selection === "reject" ||
    (selection === "conversation" && canAlwaysAllow) ||
    ((selection === "server-readonly" || selection === "permanent-readonly") && mcpReadOnly) ||
    ((selection === "tool" || selection === "permanent-tool") && isMcpToolCall);
  const valid = approval ? approved !== undefined && validScope && (approved ? reviewable(approval) : !plan || !!feedback.trim())
    : cancel || (completeAnswer(answer) && (next || questions.every((_, i) => completeAnswer(answers[i]))));
  const isPermanentMcp = selection === "permanent-readonly" || selection === "permanent-tool";
  const isTaskMcpScope = selection === "server-readonly" || selection === "tool";
  const action = cancel ? (en ? "Stop task" : "确认停止") :
    next ? (en ? "Next" : "下一题")
      : always ? (en ? "Confirm always allow" : "确认始终允许")
      : isPermanentMcp ? (en ? "Confirm persistent allow" : "确认持久允许")
      : isTaskMcpScope ? (en ? "Confirm task allow" : "确认本任务允许")
      : approval
        ? approved === true && cli ? (en ? "Confirm and commit" : "确认并提交") : approved === true && escalatedShell ? (en ? "Confirm host run" : "确认本机执行") : approved === true && singleAction ? (en ? "Confirm" : "确认允许") : approved === true ? (en ? "Allow once" : "仅允许本次") : approved === false ? (en ? "Confirm rejection" : "确认拒绝") : (en ? "Confirm" : "确认选择")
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
        const resolvedScope: DecisionApprovalScope | undefined =
          selection && selection !== "once" && selection !== "reject" ? selection : undefined;
        const ok = await state.resolve(approval.approvalId, approved, !approved ? feedback.trim() : undefined, resolvedScope);
        if (!ok) throw new Error();
        if (approved) {
          const nlqFollowUp =
            approval.approvalId.startsWith("git_") && approval.payload.identity && approval.payload.planId
              ? `执行已审批计划 ${approval.payload.planId}`
              : undefined;
          onReceipt(
            nlqFollowUp
              ? (en ? "Git plan approved. Run it when ready." : "已批准 Git 计划，点击下方按钮执行。")
              : selection === "permanent-readonly"
                ? (en ? "Permanently allowed read-only calls for this MCP server" : "已持久允许该 MCP 服务只读")
              : selection === "permanent-tool"
                ? (en ? "Permanently allowed this MCP tool" : "已持久允许该 MCP 工具")
              : selection === "server-readonly"
                ? (en ? "Allowed read-only calls for this task" : "已允许本任务内该 MCP 服务只读")
              : selection === "tool"
                ? (en ? "Allowed this MCP tool for this task" : "已允许本任务内该 MCP 工具")
              : always
                ? (en ? "Always allowed in this conversation" : "已为此对话开启始终允许")
                : (en ? "Allowed once" : "本次已允许"),
            undefined,
            nlqFollowUp
          );
        } else {
          const denied = approval.actionType === "pty.execCommand" ? (en ? "Command rejected" : "已拒绝执行命令") :
            approval.actionType === "fs.writeFile" ? (en ? "File write rejected" : "已拒绝写入文件") :
            approval.actionType === "mcp.tool" ? (en ? "MCP request rejected" : "已拒绝 MCP 请求") : (en ? "Rejected" : "已拒绝");
          onReceipt(denied, approval);
        }
      }
      setAcknowledged(true);
    } catch (err) {
      await state.refresh(task.id);
      lock.current = false;
      setBusy(false);
      const rawMsg = err instanceof Error ? err.message : "";
      if (rawMsg.includes("APPROVAL_EXPIRED")) {
        setError(en ? "Approval expired. No changes were made; request a fresh plan." : "该审批已过期，未执行任何操作，请重新发起计划。");
      } else if (rawMsg.includes("APPROVAL_SCOPE_MISMATCH")) {
        setError(en ? "Approval identity or scope no longer matches this session." : "审批身份或会话范围不匹配，未执行任何操作。");
      } else if (rawMsg.includes("本机桌面端")) {
        setError(rawMsg);
      } else {
        setError(en ? "No confirmation. Review and retry." : "未收到确认，请检查后重试。");
      }
    }
  };
  const choice = (value: number, label: string, checked: boolean, select: () => void, disabled = false) => (
    <label key={value} className="oc-decision-option" data-selected={checked}>
      <input type="radio" className="sr-only" name={panel} checked={checked} disabled={busy || disabled} onChange={select} />
      <span aria-hidden="true" className="oc-decision-check">{checked ? <Check size={12} aria-hidden /> : value + 1}</span>
      <span className="min-w-0 flex-1 whitespace-pre-wrap">{label}</span>
    </label>
  );
  const kind = cli ? (en ? "Review CLI result" : "复核 CLI 本轮结果")
    : isMcp ? (en ? "MCP approval" : "MCP 工具审批")
    : approval ? (en ? "Approval required" : "需要审批")
    : en ? "Your input" : "需要你决定";
  const mcpChoices: Array<{ key: NonNullable<ApprovalDraft["selection"]>; label: string; needsReviewable: boolean }> = isMcpToolCall
    ? [
        { key: "once", label: en ? "Allow once" : "仅允许一次", needsReviewable: true },
        ...(mcpReadOnly
          ? [
              { key: "server-readonly" as const, label: en ? "Allow server read-only (this task)" : "本任务允许该服务只读", needsReviewable: true },
              { key: "permanent-readonly" as const, label: en ? "Always allow server read-only (persistent)" : "始终允许该服务只读（持久化）", needsReviewable: true }
            ]
          : []),
        { key: "tool", label: en ? "Allow this tool (this task)" : "本任务允许该工具", needsReviewable: true },
        { key: "permanent-tool", label: en ? "Always allow this tool (persistent)" : "始终允许该工具（持久化）", needsReviewable: true },
        { key: "reject", label: en ? "Decline" : "拒绝", needsReviewable: false }
      ]
    : [];
  const options = (
    <div role="radiogroup" aria-label={kind}>
      {approval ? (isMcpToolCall ? (
        mcpChoices.map((opt, idx) =>
          choice(
            idx,
            opt.label,
            selection === opt.key,
            () => { setSelection(opt.key); setError(""); },
            opt.needsReviewable && !reviewable(approval)
          )
        )
      ) : <>
        {choice(0, cli ? (en ? "I checked the result. Commit to the task branch." : "已核对结果，提交到任务分支") : plan ? (en ? "Approve this plan" : "通过本轮计划") : escalatedShell ? (en ? "Allow once on host (unsandboxed)" : "仅本次允许本机执行（脱沙箱）") : (en ? "Allow once" : "仅允许一次"),
          selection === "once", () => { setSelection("once"); setError(""); }, !reviewable(approval))}
        {canAlwaysAllow && choice(1, en ? "Always allow" : "始终允许",
          always, () => { setSelection("conversation"); setError(""); }, !reviewable(approval))}
        {choice(canAlwaysAllow ? 2 : 1, cli ? (en ? "Keep the draft and pause" : "保留草稿，暂停后续任务") : plan ? (en ? "Request changes" : "驳回并说明原因") : (en ? "Decline" : "拒绝"),
          approved === false, () => { setSelection("reject"); setError(""); })}
      </>) : <>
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
          else if (singleAction && selection && !busy) {
            setSelection(undefined);
            setError("");
            heading.current?.focus({ preventScroll: true });
            return;
          } else setCollapsed(true);
          toggle.current?.focus();
        }
      }}>
      <div className="oc-decision-header flex min-w-0 items-center gap-2 px-1">
        {approval ? <ShieldAlert size={15} aria-hidden className="shrink-0 text-amber" /> : <CircleHelp size={15} aria-hidden className="shrink-0" />}
        <span id={title} aria-live="polite" className="shrink-0 text-xs font-medium">{kind}
          {count > 1 && !pager ? " · " + count : ""}</span>
        {pager && !collapsed && <div className="flex shrink-0 items-center text-xs tabular-nums text-fg-muted">
          <button type="button" className="oc-button oc-button--icon" disabled={blocked || !pager.index}
            aria-label={en ? "Previous approval" : "上一项审批"}
            onClick={() => pager.move(pager.index - 1, { selection, feedback })}><ChevronLeft size={14} /></button>
          <span aria-live="polite">{pager.index + 1} / {pager.total}</span>
          <button type="button" className="oc-button oc-button--icon" disabled={blocked || pager.index + 1 === pager.total}
            aria-label={en ? "Next approval" : "下一项审批"}
            onClick={() => pager.move(pager.index + 1, { selection, feedback })}><ChevronRight size={14} /></button>
        </div>}
        <span data-decision-owner className="min-w-0 flex-1 truncate text-[11px] text-fg-muted" title={task.label}>
          {task.label}
        </span>
        <span data-decision-owner className="shrink-0 text-[11px] text-fg-muted" title={task.id}>
          {en ? "Turn " + round : "第 " + round + " 轮"}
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
              {q?.question ?? (approval && approvalHeadline(approval, en))}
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
        <div className="oc-decision-footer mt-1 flex flex-wrap items-center gap-1" data-conversation-choice={canAlwaysAllow || undefined}>
          {input && !cancel && <button type="button" className={secondary} disabled={busy} onClick={() => { setCancel(true); setError(""); }}>
            {en ? "Stop task" : "停止任务"}
          </button>}
          <div className="min-w-0 flex-1 pl-1 text-[11px] leading-4 text-fg-muted" role="status">
            {!ready ? state.connected ? <button type="button" className={secondary} onClick={() => void state.refresh(task.id)}>{en ? "Refresh" : "重新同步"}</button> : (en ? "Offline" : "等待重连")
              : !cancel && (approval ? <ApprovalNote canAlwaysAllow={canAlwaysAllow} isMcpToolCall={isMcpToolCall} selection={selection}
                singleAction={singleAction} en={en} batch={pager?.total} />
                : (en ? "This does not grant permissions" : "回答不代表授权"))}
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
