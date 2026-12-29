import { extractGroupPlanOptions, type GroupReviewDirective } from "@myagent/protocol-sdk";
import type { ReviewedStep } from "./review.js";

/** Compatibility for pre-directive reviewers. Run once on ingestion or migration, never on resume. */
export function legacyDirective(body: string, rows: readonly ReviewedStep[]): GroupReviewDirective {
  const plan = { action: "plan" } as const;
  if (extractGroupPlanOptions(body) || /请(?:先)?(?:选择|决定)|选择\s*(?:方案\s*)?[A-D]\s*(?:或|还是|\/)/iu.test(body)) {
    return { action: "decide" };
  }
  if (!body || /[?？]|请(?:先)?确认|等待(?:用户|你)?(?:确认|授权)|需要(?:用户|你)(?:提供|确认|决定)/u.test(body)) return plan;
  const issue = body.split(/(?:剩余阻塞|待修复项?|未通过项?)[：:]?/u).at(-1)?.trim() || body;
  const remaining = issue.split(/下一步[：:]?/u).at(-1)?.trim() || issue;
  const verifyOnly = /(?:仅|只)(?:需要|需|做)?(?:复测|补充验证|验证)|无需(?:再)?修复/u.test(remaining);
  const action = remaining.replace(/(?:已(?:经)?(?:修复|解决|消除|修好)|修复已完成)/gu, "");
  const repair = !verifyOnly && /(?:修复|修正|消除|解决|整改|修好)/u.test(action);
  if (!repair && !verifyOnly && !/(?:缺少|缺乏|缺失|未提供|未完成|未做|未做过|补充|补齐|尚无|没有).{0,16}(?:验证|复测|证据)|未(?:验证|复测)/u.test(remaining)) return plan;
  const editors = rows.filter(row => row.planKind === "edit");
  const verifiers = rows.filter(row => row.planKind === "verify");
  const unique = (steps: ReviewedStep[]) => new Set(steps.map(row => row.assigneeBotId)).size === 1 ? steps.at(-1)?.id : undefined;
  const editStepId = repair ? unique(editors) : undefined;
  const verifyStepId = unique(verifiers.length ? verifiers : editors);
  if ((repair && !editStepId) || !verifyStepId) return plan;
  return { action: "work", items: [{ issue: issue.slice(-600), editStepId, verifyStepId }] };
}
