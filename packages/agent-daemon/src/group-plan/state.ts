import { z } from "zod";
import { GroupReviewDirectiveSchema, parseGroupCommand, type GroupPlanContinuation, type GroupPlanSnapshot,
  type GroupPlanState } from "@myagent/protocol-sdk";
import type { DeliveryContract } from "../delivery/contract.js";

export interface GroupPlanGuidance {
  messageId: number;
  content: string;
  botIds?: string[];
  createdAt: number;
}

export type GroupStepKind = "analysis" | "edit" | "verify" | "general";
/** The worker transaction must still refer to the version that scheduled this step. */
export type GroupStepClaim = Pick<GroupPlan, "sourceId" | "threadId" | "version"> & { id: string };

export function readOnlyGroupFiles(kind?: GroupStepKind) {
  return kind === "analysis" || kind === "verify";
}

export interface PlannedWork {
  recovery?: "environment" | "delivery";
  deliveryContract?: DeliveryContract;
  kind?: GroupStepKind;
  key: string;
  botId: string;
  title: string;
  instruction: string;
  dependencies: string[];
}

export const ReviewRecordSchema = z.object({
  round: z.number().int().nonnegative(),
  messageId: z.number().int().positive().optional(),
  verdict: z.enum(["PASS", "BLOCKED", "RETRY"]),
  body: z.string().max(4000),
  directive: GroupReviewDirectiveSchema.optional()
}).strict();
export type ReviewRecord = z.infer<typeof ReviewRecordSchema>;

export type PauseReason = "manual" | "restart" | "authorization" | "dispatch" | "execution_failed" |
  "invalid_delivery" | "invalid_review" | "blocked";

export interface GroupPlan {
  sourceId: number;
  groupId: string;
  threadId: string;
  coordinatorId: string;
  state: GroupPlanState;
  version: number;
  reviewCount: number;
  lastMessageId: number;
  pauseReason?: PauseReason;
  lastReview?: ReviewRecord;
  request: string;
  guidance: GroupPlanGuidance[];
}

export type PlanEvent =
  | { type: "pause"; reason: Exclude<PauseReason, "blocked"> }
  | { type: "cancel" }
  | { type: "resume" }
  | { type: "recover"; scope: string; interrupted: string[] }
  | { type: "begin_review" }
  | { type: "interrupt_review" }
  | { type: "retry"; stepId: string; review: ReviewRecord }
  | { type: "accept"; review: ReviewRecord }
  | { type: "block"; review: ReviewRecord }
  | { type: "revise"; steps: PlannedWork[]; verifyOnly?: boolean; guidance?: Pick<GroupPlanGuidance, "messageId" | "content"> };

export function isTerminal(plan: GroupPlan) {
  return plan.state === "completed" || plan.state === "cancelled";
}

/** Only the current review round may prescribe work. */
export function continuation(plan: GroupPlan): GroupPlanContinuation | undefined {
  if (plan.state !== "paused") return;
  switch (plan.pauseReason) {
    case "manual": case "restart": case "authorization": case "dispatch": return "resume";
    case "execution_failed": return "retry";
    case "invalid_review": return "review";
    case "blocked": {
      const review = plan.lastReview;
      if (review?.round !== plan.reviewCount || review.verdict !== "BLOCKED" || !review.directive) return "inspect";
      if (review.directive.action !== "work") return review.directive.action;
      return review.directive.items.some(item => item.editStepId) ? "repair" : "verify";
    }
    default: return "inspect";
  }
}

export function planSnapshot(plan: GroupPlan): GroupPlanSnapshot {
  const { groupId, threadId, sourceId, version, state, reviewCount } = plan;
  return { groupId, threadId, sourceId, version, state, reviewCount, continuation: continuation(plan) };
}

export class StaleGroupPlan extends Error {
  constructor() { super("计划已更新，请以最新状态为准。"); }
}

/** Pure state machine. Mutations to steps, receipt checks and compare-and-swap run in one repository transaction. */
export function transition(plan: GroupPlan, event: PlanEvent): GroupPlan {
  if (isTerminal(plan)) throw new StaleGroupPlan();
  const review = "review" in event && event.review ? ReviewRecordSchema.parse(event.review) : undefined;
  if (review && (plan.state !== "reviewing" || review.round !== plan.reviewCount)) throw new StaleGroupPlan();
  const next: GroupPlan = { ...plan, version: plan.version + 1, pauseReason: undefined, lastReview: review ?? plan.lastReview };
  switch (event.type) {
    case "cancel": return { ...next, state: "cancelled" };
    case "recover":
      if (plan.state === "executing" || plan.state === "reviewing") return { ...next, state: "executing" };
      break;
    case "pause":
      if (plan.state !== "paused") return { ...next, state: "paused", pauseReason: event.reason };
      break;
    case "begin_review":
      if (plan.state === "executing") return { ...next, state: "reviewing", reviewCount: plan.reviewCount + 1 };
      break;
    case "interrupt_review":
      if (plan.state === "reviewing") return { ...next, state: "executing" };
      break;
    case "retry":
      if (review?.verdict === "RETRY" && plan.reviewCount === 1) return { ...next, state: "executing" };
      break;
    case "accept":
      if (review?.verdict === "PASS") return { ...next, state: "completed" };
      break;
    case "block":
      if (review?.verdict === "BLOCKED" && review.directive) return { ...next, state: "paused", pauseReason: "blocked" };
      break;
    case "resume":
      if (["resume", "retry", "review"].includes(continuation(plan) ?? "")) return { ...next, state: "executing" };
      break;
    case "revise": {
      const intent = continuation(plan);
      if (!event.steps.length || !intent || !["repair", "verify", "plan", "decide"].includes(intent)) break;
      const command = event.guidance && parseGroupCommand(event.guidance.content);
      if (intent === "decide" && !command?.decision) break;
      if ((intent === "verify" || event.verifyOnly || command?.correction?.kind === "verify") &&
          event.steps.some(step => step.kind !== "verify" || step.deliveryContract?.outputs.length)) break;
      return { ...next, state: "executing" };
    }
  }
  throw new StaleGroupPlan();
}
