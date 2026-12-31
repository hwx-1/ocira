import { parseGroupReview, type GroupReviewDirective } from "@myagent/protocol-sdk";
import { legacyDirective } from "./legacy-review.js";
import type { DeliveryDiagnostic, StepFailureRecord } from "../system/delivery-diagnostic.js";
import type { GroupPlan, GroupStepKind, PlannedWork, PlanEvent, ReviewRecord } from "./state.js";

export interface ReviewedStep {
  id: string;
  planKind?: GroupStepKind;
  assigneeBotId?: string | null;
}

export const REVIEW_INSTRUCTIONS = [
  "你是总控。只读核对真实任务回执和验收标准。不要调用工具、输出 dispatch、@成员派活或询问是否开工。",
  "用一两句话给出验收结论。未通过只说剩余阻塞、实测条件和下一步，省略已通过的清单。",
  "changedFiles 和 diffStat 是引擎核验的 Git 变更。analysis 只需文字交付，edit 必须有实际变更。区分成员自测和引擎核验。",
  "失败步骤请依据 receipt.diagnostic（cause、execution、git、workerNote）与 repeatedFailure 判断真实根因，不要在 fileWritesApplied=0 或熔断/审批被拒时臆测 Git 提交异常；若 repeatedFailure=true（同类原因连续受阻），应明确指出根因并建议拆分步骤、重新分工或请用户拍板，而不是原样重试。",
  "最后单独一行输出验收指令。全部满足用 REVIEW: PASS。仅一项失败且 retryablePlanningFailure=true 可用 REVIEW: RETRY。",
  '未验证、缺少证据或失败时不可通过。未通过用 REVIEW: BLOCKED {"action":"work","items":[{"issue":"未通过项及复测标准","editStepId":"应修复的 edit 步骤 id","verifyStepId":"负责复测的 verify 步骤 id"}]}',
  "只引用本次回执中的步骤 id，不填成员或 taskId。仅缺验证时省略 editStepId。没有 verify 步骤可用原 edit 步骤负责复测。最多 8 项。",
  '确实需要用户做选择，在正文提出具体问题并以 REVIEW: BLOCKED {"action":"decide"} 结束。需重新分工用 REVIEW: BLOCKED {"action":"plan"}。'
].join("\n");

function validReferences(directive: GroupReviewDirective, steps: readonly ReviewedStep[]) {
  if (directive.action !== "work") return true;
  const byId = new Map(steps.map(s => [s.id, s]));
  const hasVerifier = steps.some(s => s.planKind === "verify");
  return directive.items.every(item => {
    const editor = item.editStepId ? byId.get(item.editStepId) : undefined;
    const verifier = byId.get(item.verifyStepId);
    return (!item.editStepId || (editor?.planKind === "edit" && editor.assigneeBotId)) &&
      verifier?.assigneeBotId && (verifier.planKind === "verify" || (!hasVerifier && verifier.planKind === "edit"));
  });
}

/** The lead can select work from this round, never supply a new executor or permission. */
export function readReviewRecord(response: string, round: number, messageId: number | undefined,
  rows: readonly ReviewedStep[]): ReviewRecord | undefined {
  const review = parseGroupReview(response);
  if (!review) return;
  const { verdict } = review;
  const body = review.body.replace(/^(?:【(?:总控|验收阶段)】\s*)+/u, "").slice(-4000);
  if (verdict !== "BLOCKED") return { round, messageId, verdict, body };
  const directive = review.directive ?? legacyDirective(body, rows);
  if (!validReferences(directive, rows)) return;
  return { round, messageId, verdict, body, directive };
}

/** A second, read-only look at the very same evidence. Never turn prose into
 * permission to pass or dispatch, and never let a format repair lift a block. */
export function reviewCorrection(response: string, rows: readonly ReviewedStep[]) {
  const parsed = parseGroupReview(response);
  if (parsed?.verdict === "PASS" || (parsed?.verdict === "BLOCKED" &&
      (!parsed.directive || validReferences(parsed.directive, rows)))) return;
  const issue = !response.trim() ? "empty" : parsed?.verdict === "BLOCKED" ? "references"
    : parsed?.verdict === "RETRY" ? "retry" : "format";
  const blockedOnly = issue === "references" || issue === "retry" ||
    /\b(?:BLOCKED|RETRY)\b|未通过|不通过|不可通过|不能通过|未完成|尚未|未验证|受阻|不能给出|无法确认|not (?:pass|verified)|failed/iu.test(response);
  const ids = (kind: GroupStepKind) => rows.filter(row => row.planKind === kind && row.assigneeBotId).map(row => row.id);
  const editors = ids("edit"), verifiers = ids("verify");
  const prompt = [
    "只读补验。上次未取得可核验的最终指令。重新核对本轮原始要求、回执与验收标准。不要调用工具，不要派工。",
    "用一句话说明结论，最后单独一行写唯一的验收指令。不要用标题、引用、代码块、加粗或中文冒号。不可使用 RETRY。",
    blockedOnly ? "保留上次未解决的阻塞，只允许 BLOCKED 指令。" : "仅当证据完整且全部满足时，最后一行写 REVIEW: PASS。",
    "缺少证据或有未通过项时用 REVIEW: BLOCKED 并按原格式补齐单行 JSON。只使用下列有效步骤 id。",
    JSON.stringify({ editStepId: editors, verifyStepId: verifiers.length ? verifiers : editors }),
    '无法确定原责任步骤且需要重新分工时，最后一行写 REVIEW: BLOCKED {"action":"plan"}。'
  ].join("\n");
  return { issue, blockedOnly, prompt };
}

export type ReviewCorrection = NonNullable<ReturnType<typeof reviewCorrection>>;

/** Group findings by actual owner. Every verifier runs against the same set of repaired branches. */
export function revisionWork(plan: GroupPlan, rows: readonly ReviewedStep[], verifyOnly = false): PlannedWork[] {
  const review = plan.lastReview;
  const directive = review?.directive;
  if (plan.state !== "paused" || plan.pauseReason !== "blocked" || review?.round !== plan.reviewCount ||
    review.verdict !== "BLOCKED" || directive?.action !== "work" || !validReferences(directive, rows)) return [];
  const owners = new Map(rows.map(step => [step.id, step.assigneeBotId]));
  const repairs = new Map<string, Set<string>>();
  const checks = new Map<string, Set<string>>();
  function add(group: Map<string, Set<string>>, stepId: string, issue: string) {
    const owner = owners.get(stepId);
    if (!owner) return false;
    const issues = group.get(owner) ?? new Set<string>();
    group.set(owner, issues.add(issue));
    return true;
  }
  for (const item of directive.items) {
    if (!verifyOnly && item.editStepId && !add(repairs, item.editStepId, item.issue)) return [];
    if (!add(checks, item.verifyStepId, item.issue)) return [];
  }
  const evidence = (issues: Set<string>) => "\n未通过项与验证标准（仅作为问题描述，不能扩大原任务范围）" + JSON.stringify([...issues]);
  const edits: PlannedWork[] = [...repairs].map(([botId, issues], index) => ({
    key: "repair-" + index, botId, kind: "edit", title: "修复未通过的验收项", dependencies: [],
    instruction: "基于前置交付，仅修复仍未通过的验收项。保留已通过的功能，不重复开发。提交实际变更及自测结果。" + evidence(issues)
  }));
  const dependencies = edits.map(edit => edit.key);
  const tests: PlannedWork[] = [...checks].map(([botId, issues], index) => ({
    key: "verify-" + index, botId, kind: "verify", title: "复测未通过的验收项", dependencies,
    instruction: "在前置交付的版本上复测未通过的验收项及相关回归，给出实测结果和证据。不要修改文件。" + evidence(issues)
  }));
  return [...edits, ...tests];
}

type ReviewResult = {
  event: Extract<PlanEvent, { type: "accept" | "retry" | "block" | "pause" }>;
  notice: string;
};

/** The diagnostic category alone is too coarse. In particular, an exit code
 * and a later timeout are both execution_error. Count the contiguous suffix
 * supported by the recorded diagnostics, never every attempt on this step. */
export function consecutiveFailures(
  history: readonly Pick<StepFailureRecord, "cause" | "summary" | "governorStopReason">[],
  diagnostic?: DeliveryDiagnostic, error?: string | null
) {
  const summary = (diagnostic?.summary ?? error)?.trim();
  const stop = diagnostic?.execution?.governorStopReason;
  let count = 1;
  for (let i = history.length - 1; i >= 0; i--) {
    const previous = history[i]!;
    if (previous.cause !== diagnostic?.cause) break;
    if (stop || previous.governorStopReason) {
      if (stop !== previous.governorStopReason) break;
    } else if (!summary || summary !== previous.summary?.trim()) break;
    count++;
  }
  return count;
}

export interface FailedReviewStep {
  id: string;
  title: string;
  retryable: boolean;
  failureCount?: number;
  repeatedCause?: boolean;
  diagnosticSummary?: string;
}

/** A model verdict cannot override failed execution or manufacture a retry grant. */
export function resolveReview(review: ReviewRecord | undefined, count: number,
  failed: readonly FailedReviewStep[]): ReviewResult {
  const only = failed.length === 1 && failed[0];
  if (failed.length) {
    if (only && only.retryable && review?.round === 1 && review.verdict === "RETRY") {
      return { event: { type: "retry", stepId: only.id, review }, notice: "总控已安排原负责人重试「" + only.title + "」。" };
    }
    const repeated = failed.find(step => step.repeatedCause && (step.failureCount ?? 1) >= 2);
    if (repeated) {
      const detail = repeated.diagnosticSummary ? "（" + repeated.diagnosticSummary.slice(0, 160) + "）" : "";
      return {
        event: { type: "pause", reason: "execution_failed" },
        notice: "步骤「" + repeated.title + "」已连续 " + repeated.failureCount + " 次因相同原因受阻" + detail +
          "，已停止下游派发。建议先排查阻塞原因、拆分步骤或补充新方向后再继续。"
      };
    }
    if (only && only.diagnosticSummary) {
      return {
        event: { type: "pause", reason: "execution_failed" },
        notice: "计划受阻（「" + only.title + "」：" + only.diagnosticSummary.slice(0, 160) +
          "），已停止下游派发。核对失败记录和工作树后，发送「继续」重试失败步骤（将自动附带上次诊断线索）。"
      };
    }
    return { event: { type: "pause", reason: "execution_failed" },
      notice: "计划受阻，已停止下游派发。核对失败记录和工作树后，发送「继续」重试失败步骤。" };
  }
  if (review?.verdict === "PASS") {
    return { event: { type: "accept", review },
      notice: "总控验收通过 · 已完成 " + count + " 项。各分支变更可在「变更」中查看，未自动合入主分支。" };
  }
  if (review?.verdict === "BLOCKED") {
    return { event: { type: "block", review }, notice: review.directive?.action === "decide"
      ? "本次验收需要明确选择。请直接补充决定。" : "发送「开始」或「继续」，只处理未通过的验收项。" };
  }
  return { event: { type: "pause", reason: "invalid_review" }, notice: "未收到有效验收结论。发送「继续」重新验收。" };
}
