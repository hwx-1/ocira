// A v1 sample is one assignment, not an individual request or tool call.
// Imported evidence is supplied by its collector, never inferred from the assistant's prose.
const checks = ["passed", "failed", "unknown"];
const reviews = ["accepted", "returned", "pending", "not_submitted", "unknown"];
const recoveries = ["eligible", "must_check", "none", "unknown"];
const causes = ["no_response", "permission", "refusal", "verification", "environment", "transport", "unknown"];

function requireValid(value) {
  if (!value) throw new Error("Invalid execution quality evidence");
}

const bounded = (n, max) => n === null || (Number.isSafeInteger(n) && n >= 0 && n <= max);
const ratio = (n, d) => d ? n / d : null;

/** Explicitly whitelist evidence; legacy reports have no independent evidence at all. */
export function qualityEvidence(row, kind) {
  const q = row.quality === undefined ? {} : row.quality;
  requireValid(q && typeof q === "object" && !Array.isArray(q));
  const {
    verification = "unknown", firstReview = "unknown", accepted = null,
    recovery = "unknown", resumed = null, duplicateActions = null, billedCnyMicros = null,
    deliveryMs = null, humanWaitMs = null, failureKind = "unknown"
  } = q;
  requireValid(checks.includes(verification) && reviews.includes(firstReview) &&
    recoveries.includes(recovery) && causes.includes(failureKind));
  requireValid(accepted === null || typeof accepted === "boolean");
  requireValid(resumed === null || typeof resumed === "boolean");
  requireValid(recovery !== "none" || resumed !== true);
  requireValid(bounded(duplicateActions, 100_000) && bounded(billedCnyMicros, 1e12) &&
    bounded(deliveryMs, row.totalMs) && bounded(humanWaitMs, row.totalMs));
  // No estimates, partial billing or simulated human decisions in the financial numerator.
  requireValid(billedCnyMicros === null || (kind === "observed" && row.usage?.source === "provider"));
  requireValid(kind === "observed" || (["unknown", "not_submitted"].includes(firstReview) && accepted === null));
  requireValid(firstReview !== "accepted" || accepted === true);
  requireValid(!["pending", "not_submitted"].includes(firstReview) || accepted !== true);
  requireValid(firstReview !== "not_submitted" || deliveryMs === null);
  requireValid(failureKind === "unknown" || row.outcome === "failed");
  return { verification, firstReview, accepted, recovery, resumed, duplicateActions, billedCnyMicros,
    deliveryMs, humanWaitMs, failureKind };
}

export function qualitySummary(rows, distribution) {
  const completed = rows.filter(r => r.outcome === "completed");
  const eligible = rows.filter(r => r.quality.recovery === "eligible");
  const failed = rows.filter(r => r.outcome === "failed");
  const count = (key, value, group = rows) => group.filter(r => r.quality[key] === value).length;
  const byValue = (key, values, group) => Object.fromEntries(values.map(v => [v, count(key, v, group)]));
  const verification = byValue("verification", checks, completed);
  const firstReview = byValue("firstReview", reviews);
  const recovery = byValue("recovery", recoveries);
  // A final success without independent evidence, or a missing action ledger, is not a safe recovery.
  const safe = eligible.filter(r => r.quality.resumed === true && r.outcome === "completed" && r.quality.verification === "passed" &&
    r.quality.duplicateActions === 0).length;
  const unresolved = eligible.filter(r => r.outcome === "waiting_input" ||
    (r.outcome === "completed" && (r.quality.resumed === null || r.quality.verification === "unknown" || r.quality.duplicateActions === null))).length;
  const accepted = count("accepted", true), pendingAcceptance = count("accepted", null);
  const missingBills = count("billedCnyMicros", null);
  const totalBill = missingBills ? null : rows.reduce((n, r) => n + r.quality.billedCnyMicros, 0);
  const withoutLedger = count("duplicateActions", null);
  return {
    verification, falseCompletionRate: verification.unknown ? null : ratio(verification.failed, completed.length),
    firstReview, firstPassRate: ratio(firstReview.accepted, firstReview.accepted + firstReview.returned),
    recovery: { ...recovery, safe, unresolved, resumedDespiteCheck: rows.filter(r => r.quality.recovery === "must_check" && r.quality.resumed === true).length },
    safeRecoveryRate: recovery.unknown || unresolved ? null : ratio(safe, eligible.length),
    actionsMissing: withoutLedger,
    duplicateActions: withoutLedger ? null : rows.reduce((n, r) => n + r.quality.duplicateActions, 0),
    billing: { accepted, pendingAcceptance, missingBills, billedCnyMicros: totalBill,
      perAcceptedCnyMicros: pendingAcceptance || totalBill === null ? null : ratio(totalBill, accepted) },
    deliveryMs: distribution(rows.map(r => r.quality.deliveryMs)),
    humanWaitMs: distribution(rows.map(r => r.quality.humanWaitMs)),
    missingDeliveryTimes: count("deliveryMs", null),
    failureKinds: byValue("failureKind", causes, failed)
  };
}
