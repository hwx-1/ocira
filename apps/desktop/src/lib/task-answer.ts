import type { TurnEndStatus } from "./workspace-types";

/**
 * 一轮对话的唯一最终答案（对齐 Codex 呈现）：干净 Markdown，已剔除内部编排元信息。
 * 只在收口时下发一次，客户端「替换」而不是追加到节点正文。
 */
export interface FinalAnswerView {
  round: number;
  text: string;
  status: TurnEndStatus | "pending";
  attemptId?: string;
  /** 产出该答案的节点（内部字段：只用于渲染时去重，不得展示给用户） */
  sourceNodeId?: string;
}

export function proposeRoundAnswer(
  prior: FinalAnswerView | undefined,
  round: number,
  event: Record<string, unknown>
): FinalAnswerView | undefined {
  const text = typeof event.finalAnswer === "string" ? event.finalAnswer.trim() : "";
  if (!text) return prior;
  const attemptId = typeof event.attemptId === "string" ? event.attemptId : undefined;
  if (attemptId && prior?.attemptId === attemptId && prior.status !== "pending") return prior;
  const legacyStatus = event.status === "failed" || event.status === "waiting_input" ? event.status : "completed";
  const sourceNodeId = typeof event.sourceNodeId === "string" && event.sourceNodeId ? event.sourceNodeId : undefined;
  return { round, text, status: attemptId ? "pending" : legacyStatus, sourceNodeId, ...(attemptId && { attemptId }) };
}

/** Host settlement may fail after the DAG has emitted its proposed answer. */
export function settleRoundAnswer(
  answers: Record<number, FinalAnswerView> | undefined,
  round: number,
  status: TurnEndStatus,
  event: Record<string, unknown>,
  attemptId?: string,
  files?: { outcome: string }
) {
  const answer = answers?.[round];
  const prior = attemptId && answer?.attemptId && attemptId !== answer.attemptId ? undefined : answer;
  const terminal = typeof event.finalAnswer === "string" ? event.finalAnswer.trim() : "";
  const report = status === "failed" && event.finalAnswerKind === "failure_report";
  if (report && terminal) {
    // This is a separate host summary. Do not inherit the draft's source or text.
    return { ...answers, [round]: { round, text: terminal, status, ...(attemptId && { attemptId }) } };
  }
  if (status === "failed" && (report || files || event.error) || files?.outcome === "uncertain") {
    // Legacy hosts sometimes repeated an error in finalAnswer. A failed
    // delivery must never promote a pending model success to the final answer.
    if (!answer) return answers;
    const next = { ...answers };
    delete next[round];
    return next;
  }
  const stopped = status === "cancelled" || status === "interrupted";
  const text = (!stopped && terminal) || prior?.text;
  if (!text) return answers;
  return { ...answers, [round]: { ...prior, round, text, status, ...(attemptId && { attemptId }) } };
}
