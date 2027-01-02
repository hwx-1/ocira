import type { BotRow } from "../../db/sqlite.js";
import { readReviewRecord, reviewCorrection, revisionWork, type ReviewedStep, type ReviewCorrection } from "../../group-plan/review.js";
import type { GroupPlan, PlannedWork } from "../../group-plan/state.js";
import { checkAssignment, GroupAssignmentError } from "../../system/group-plan.js";

function available(bot: BotRow | undefined, leadId: string): bot is BotRow {
  return !!bot?.enabled && bot.id !== leadId && (!bot.agent_runner || bot.agent_runner === "builtin");
}

function capable(bot: BotRow, kind: "edit" | "verify") {
  try { checkAssignment(bot, kind); return true; }
  catch (error) {
    if (!(error instanceof GroupAssignmentError)) throw error;
    return false;
  }
}

/** Verification can reference edit steps only when the graph has no verifier.
 * Keep edit and terminal eligibility separate even for the same step. */
export function reviewAssignments(rows: readonly ReviewedStep[], members: BotRow[], leadId: string) {
  const verifierKind = rows.some(row => row.planKind === "verify") ? "verify" : "edit";
  const eligible = (kind: "edit" | "verify") => rows.filter(row => {
    if (row.planKind !== (kind === "verify" ? verifierKind : "edit")) return false;
    const bot = members.find(member => member.id === row.assigneeBotId);
    return available(bot, leadId) && capable(bot, kind);
  }).map(row => row.id);
  const editStepId = eligible("edit"), verifyStepId = eligible("verify");
  const terminalMembers = members
    .filter(member => available(member, leadId) && capable(member, "verify"))
    .map(member => member.name);
  const editOnlyTip = editStepId.length > 0 && verifyStepId.length === 0
    ? "纯设计/PRD/架构/文档内容需要补充或修订时，可直接用 REVIEW: BLOCKED {\"action\":\"work\",\"items\":[{\"issue\":\"具体修订项\",\"editStepId\":\"对应步骤id\"}]}（省略 verifyStepId，无需强行绑定终端复测）；"
    : "";
  const fallbackGuidance = verifyStepId.length > 0
    ? '。缺少合适人选时优先用 REVIEW: BLOCKED {"action":"plan"} 改派群内合适成员；确实需要用户拍板时再使用 REVIEW: BLOCKED {"action":"decide"}。'
    : terminalMembers.length > 0
      ? "。当前轮次步骤负责人不含终端能力：若本轮为设计稿、交互原型、PRD、架构或纯文档交付且落盘交付物已达标，直接 REVIEW: PASS（运行时/浏览器实测留给下游研发或测试阶段）；" +
        editOnlyTip +
        "若确实必须在本轮补跑终端或浏览器实测，群内已有具备终端能力的成员 " +
        JSON.stringify(terminalMembers) +
        '，请用 REVIEW: BLOCKED {"action":"plan"} 安排这些成员协助验证，禁止询问用户“是否为无终端成员补充终端能力”。'
      : "。当前全群成员均无终端能力：若本轮为设计稿、交互原型、PRD、架构或纯文档交付且落盘交付物已达标，直接 REVIEW: PASS；" +
        editOnlyTip +
        '若确实必须运行终端或浏览器实测，说明需要调整哪位成员的专家能力，使用 REVIEW: BLOCKED {"action":"decide"}。';
  const direction = "返工只能引用以下各自可用的步骤 id。复测必须有终端能力，可由同一复测人核对多项。保留原编辑人。" +
    JSON.stringify({ editStepId, verifyStepId }) +
    fallbackGuidance;
  function unavailable(response: string) {
    const directive = readReviewRecord(response, 0, undefined, rows)?.directive;
    return directive?.action === "work" && directive.items.some(item =>
      (!!item.verifyStepId && !verifyStepId.includes(item.verifyStepId)) ||
      (!!item.editStepId && !editStepId.includes(item.editStepId)));
  }
  function correction(response: string): ReviewCorrection | undefined {
    const base = reviewCorrection(response, rows);
    if (base) return { ...base, prompt: base.prompt + "\n能力限制优先。" + direction };
    if (unavailable(response)) return {
      issue: "references", blockedOnly: true,
      prompt: "只读补验。上次分工与成员能力不符。不可派工或调用工具，只允许 BLOCKED 指令。\n" + direction
    };
  }
  return { direction, unavailable, correction };
}

/** Recheck the full original selection before considering a legacy repair.
 * Only an already selected, unique, capable verifier can cover other checks.
 * The stored review and all edit references remain unchanged. */
export function revisionAssignments(plan: GroupPlan, rows: readonly ReviewedStep[], members: BotRow[],
  candidateIds: readonly string[], verifyOnly: boolean): { work: PlannedWork[]; notice?: string } {
  const work = revisionWork(plan, rows, verifyOnly);
  const review = plan.lastReview;
  if (!work.length || review?.directive?.action !== "work") return { work };
  const ready: BotRow[] = [], missing: BotRow[] = [];
  for (const step of work) {
    const bot = members.find(member => member.id === step.botId);
    if (!candidateIds.includes(step.botId) || !available(bot, plan.coordinatorId)) {
      throw new GroupAssignmentError("缺少原负责人「" + (bot?.name ?? step.title) + "」，请核对群成员、执行器和派发范围后发送「继续」。");
    }
    if (step.kind !== "verify") continue;
    checkAssignment(bot); // An unavailable expert is not a terminal capability mismatch.
    (capable(bot, "verify") ? ready : missing).push(bot);
  }
  if (!missing.length) return { work };
  const names = missing.map(bot => bot.name).join("、");
  const verifier = ready.length === 1 ? ready[0] : undefined;
  const selected = verifier && review.directive.items.find(item =>
    !!item.verifyStepId && rows.some(row => row.id === item.verifyStepId && row.assigneeBotId === verifier.id));
  if (!selected?.verifyStepId) throw new GroupAssignmentError("「" + names + "」缺少终端能力，原验收指令中没有唯一可接手的复测人。" +
    "请在 Bot 设置中为原复测人绑定具备终端能力的专家，再发送「继续」。已完成步骤保留。");
  const items = review.directive.items.map(item => item.verifyStepId ? { ...item, verifyStepId: selected.verifyStepId } : item);
  const lastReview = { ...review, directive: { ...review.directive, items } };
  return {
    work: revisionWork({ ...plan, lastReview }, rows, verifyOnly),
    notice: "「" + names + "」缺少终端能力，本次复测合并给原验收指定的「" + verifier!.name + "」。编辑分工不变。"
  };
}
