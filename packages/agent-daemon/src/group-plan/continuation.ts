import { parseGroupCommand, type GroupCommand } from "@myagent/protocol-sdk";
import { continuation, isTerminal, type GroupPlan, type GroupPlanGuidance } from "./state.js";

export interface SubsequentRequest { messageId: number; content: string; authorId: string | null }
type Guidance = Pick<GroupPlanGuidance, "messageId" | "content">;
export type ContinuationDecision =
  | { kind: "route" }
  | { kind: "notice"; reason: "ended" | "executing" | "reviewing" | "denied" | "inspect" | "decide" }
  | { kind: "resume" }
  | { kind: "revise"; verifyOnly: boolean; guidance?: Guidance };

function refersToReview(command: GroupCommand, plan: GroupPlan) {
  const review = plan.lastReview;
  if (!command.correction || !review) return false;
  const { kind, subject } = command.correction;
  if (!subject) return kind === "verify";
  if (/^(?:剩余|上述|刚才的?|这个|该|最后的?)?(?:阻塞项?|未通过项?|验收问题|问题)$/u.test(subject)) return true;
  const remedy = review.directive;
  return subject.length >= 2 && (review.body.includes(subject) ||
    (remedy?.action === "work" && remedy.items.some(item => item.issue.includes(subject))));
}

/** A short go-ahead operates on the current plan. A new subject still goes to ordinary planning.
 * This decision has no database, clock, model or worker side effects. */
export function decideContinuation(input: {
  plan: GroupPlan; command: GroupCommand; messageId: number; content: string;
  pending: readonly SubsequentRequest[]; owner?: string; authorized: boolean; leadId: string;
}): ContinuationDecision {
  const { command, plan, pending, owner } = input;
  const resume = command.kind === "resume";
  const generic = command.kind === "start" || resume;
  if (isTerminal(plan)) {
    return generic && (resume || !pending.length) ? { kind: "notice", reason: "ended" } : { kind: "route" };
  }
  if (plan.state === "executing" || plan.state === "reviewing") {
    return generic ? { kind: "notice", reason: plan.state } : { kind: "route" };
  }

  const next = continuation(plan);
  const blocked = plan.pauseReason === "blocked";
  const selected = next === "decide" && command.decision;
  const scoped = blocked && refersToReview(command, plan);
  if (!generic && !scoped && !selected) return { kind: "route" };

  // Only a fresh local go-ahead may carry a same-owner clarification into a revision.
  const prior = pending.length === 1 ? pending[0] : undefined;
  const priorCommand = blocked && generic && prior && prior.authorId === owner && prior.content.length <= 512 &&
    !/[@＠]/u.test(prior.content) ? parseGroupCommand(prior.content) : undefined;
  const carry = priorCommand && (next === "decide" ? priorCommand.decision : refersToReview(priorCommand, plan)) ? prior : undefined;
  if (pending.length && !resume && !carry && !selected && !scoped) return { kind: "route" };
  if (!input.authorized || !owner || input.leadId !== plan.coordinatorId) return { kind: "notice", reason: "denied" };
  if (next === "inspect") return { kind: "notice", reason: "inspect" };
  if (next === "decide" && !selected && !carry) return { kind: "notice", reason: "decide" };
  if (!blocked) return { kind: "resume" };
  const guidance = generic ? carry && { messageId: carry.messageId, content: carry.content }
    : { messageId: input.messageId, content: input.content };
  const verifyOnly = next === "verify" || (carry ? priorCommand : command)?.correction?.kind === "verify";
  return { kind: "revise", guidance, verifyOnly };
}
