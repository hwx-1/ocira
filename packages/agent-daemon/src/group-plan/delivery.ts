import { readOnlyGroupFiles, type GroupStepKind } from "./state.js";

type Delivery = {
  groupDeliveryVersion: number;
  changedFiles: number | null;
  baseRef?: string | null;
  commitSha?: string | null;
};

/** Policy follows the original execution attempt, never the current review round.
 * v1 allowed a verifier to deliver edits. v2 verifies the exact input commit. */
export function matchesGroupDelivery(kind: GroupStepKind | undefined, proof: Delivery) {
  if (proof.groupDeliveryVersion !== 1 && proof.groupDeliveryVersion !== 2) return false;
  const changed = (proof.changedFiles ?? 0) > 0 && proof.commitSha !== proof.baseRef;
  if (kind === "edit") return changed;
  if (!readOnlyGroupFiles(kind)) return true;
  if (kind === "verify" && proof.groupDeliveryVersion === 1 && changed) return true;
  return !proof.changedFiles && (!proof.baseRef || proof.commitSha === proof.baseRef);
}
