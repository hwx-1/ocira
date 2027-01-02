import { z } from "zod";

export type GroupPlanState = "executing" | "reviewing" | "paused" | "completed" | "cancelled";
export type GroupPlanContinuation = "resume" | "retry" | "review" | "repair" | "verify" | "plan" | "decide" | "inspect";

/** Public projection. The work instructions, delivery proofs and execution grant stay on the daemon. */
export interface GroupPlanSnapshot {
  groupId: string;
  threadId: string;
  sourceId: number;
  version: number;
  state: GroupPlanState;
  reviewCount: number;
  continuation?: GroupPlanContinuation;
}

export function isBlockedReview(plan: Pick<GroupPlanSnapshot, "state" | "continuation">): boolean {
  return plan.state === "paused" && (plan.continuation === "repair" || plan.continuation === "verify" ||
    plan.continuation === "plan" || plan.continuation === "decide");
}

export type GroupReviewVerdict = "PASS" | "BLOCKED" | "RETRY";

// A finding names existing steps, never a Bot, shell command, permission or new file contract.
const step = z.string().trim().min(1).max(120);
export const GroupReviewDirectiveSchema = z.discriminatedUnion("action", [
  z.object({
    action: z.literal("work"),
    items: z.array(z.object({
      issue: z.string().trim().min(1).max(600),
      editStepId: step.optional(),
      verifyStepId: step.optional()
    }).strict().refine(entry => Boolean(entry.editStepId || entry.verifyStepId), {
      message: "每项未通过记录至少需指定 editStepId 或 verifyStepId"
    })).min(1).max(8)
  }).strict(),
  z.object({ action: z.literal("decide") }).strict(),
  z.object({ action: z.literal("plan") }).strict()
]);
export type GroupReviewDirective = z.infer<typeof GroupReviewDirectiveSchema>;

export interface GroupReview {
  verdict: GroupReviewVerdict;
  body: string;
  directive?: GroupReviewDirective;
}

/** Only a single, final, unfenced control line is a verdict. Older reviewers omit the JSON. */
export function parseGroupReview(response: string): GroupReview | undefined {
  const lines = response.trim().split(/\r?\n/);
  const last = lines.pop()?.trim() ?? "";
  const match = /^REVIEW:\s*(PASS|BLOCKED|RETRY)(?:[ \t]+(.+))?$/i.exec(last);
  // A quoted or decorated control line cannot supply a second, conflicting verdict.
  if (!match || lines.some(line => /^[\s>*_~`#-]*REVIEW[ \t*_~`]*[:：]/iu.test(line))) return;
  let fence: string | undefined;
  for (const line of lines) {
    const marker = /^\s*(```+|~~~+)/.exec(line)?.[1];
    if (!marker) continue;
    if (!fence) fence = marker;
    else if (marker.startsWith(fence)) fence = undefined;
  }
  if (fence) return;
  const verdict = match[1]!.toUpperCase() as GroupReviewVerdict;
  const body = lines.join("\n").trim();
  if (!match[2]) return { verdict, body };
  if (verdict !== "BLOCKED" || match[2].length > 12_000) return;
  try {
    const parsed = GroupReviewDirectiveSchema.safeParse(JSON.parse(match[2]));
    if (parsed.success) return { verdict, body, directive: parsed.data };
  } catch { /* malformed review must never authorize a dispatch or pass */ }
}
