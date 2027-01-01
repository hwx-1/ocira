import type { TurnEndStatus } from "./workspace-types";

/** Older daemons report the whole list of blocked dependents as the error.
 * Keep the event intact for inspection and show the cause in the thread. */
export function failureExplanation(raw: string) {
  const cause = raw.replace(/^本轮存在未完成节点[（(]\d+ 个[）)][：:][\s\S]*?。原因[：:]\s*/u, "").trim();
  if (/^报告验证失败，但未观察到对应的失败命令/u.test(cause)) {
    return "验证结论缺少对应的命令记录。请先核对执行记录，再补查未确认的结果。";
  }
  if (/^没有观察到通过的验证命令或符合要求的静态检查/u.test(cause)) {
    return "检查结果尚未核实。请核对本步使用的命令和运行环境。";
  }
  const unchanged = /^本步骤要求修改文件，(?:虽有本地文件写入记录)?但未取得相对于任务基线的新提交(?:（([\s\S]*)）)?。已停止后续派发。?$/u.exec(cause);
  if (unchanged) return (unchanged[1] ? unchanged[1] + "。" : "") +
    "本步还没有可交付的新提交，后续步骤已暂停。请核对任务分支和实际文件差异。";
  return cause || raw;
}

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
