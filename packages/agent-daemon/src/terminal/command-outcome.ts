import type { TaskCheckReason } from "@myagent/protocol-sdk";

type BlockReason = Extract<TaskCheckReason, "rejected" | "permission_denied" | "cancelled" | "killed" |
  "command_not_found" | "timeout" | "execution_error" | "missing_exit_code">;

export type CommandOutcome =
  | { status: "pending"; reason: "still_running"; exitCode?: undefined }
  | { status: "blocked"; reason: BlockReason; exitCode?: number }
  | { status: "failed"; reason: "command_failed"; exitCode: number }
  | { status: "passed"; reason?: undefined; exitCode: 0 };

/** A single interpretation of the host's terminal result for node evidence
 * and final workspace settlement. A nonzero test exit differs from an
 * interrupted or unauthorized process, even when they share an exit code. */
export function commandOutcome(result: Record<string, unknown> = {}): CommandOutcome {
  const label = String(result.status ?? "");
  const exitCode = typeof result.exitCode === "number" && Number.isInteger(result.exitCode) ? result.exitCode : undefined;
  const blocked = (reason: BlockReason): CommandOutcome => ({
    status: "blocked", reason, ...(exitCode !== undefined && { exitCode })
  });
  if (label === "rejected") return blocked("rejected");
  if (label === "denied" || result.sandboxDenied === true) return blocked("permission_denied");
  if (label === "cancelled" || result.termination === "cancelled") return blocked("cancelled");
  if (label === "killed" || label === "terminated" || label === "interrupted") return blocked("killed");
  // Older PTY receipts only supplied the termination suffix on exit -1.
  if (result.termination === "timeout" || (exitCode === -1 && typeof result.output === "string" &&
      result.output.includes("[Timeout]"))) return blocked("timeout");
  if (label === "running" || label === "terminating") return { status: "pending", reason: "still_running" };
  if (exitCode === 127) return blocked("command_not_found");
  if (exitCode === 126) return blocked("permission_denied");
  if (exitCode !== undefined && exitCode > 0) return { status: "failed", reason: "command_failed", exitCode };
  if (result.isError || typeof result.error === "string" ||
      !["", "ok", "success", "completed", "exited"].includes(label)) return blocked("execution_error");
  if (exitCode === undefined) return blocked("missing_exit_code");
  if (exitCode < 0) return blocked("execution_error");
  return { status: "passed", exitCode: 0 };
}

export function commandToolStatus(outcome: CommandOutcome) {
  if (outcome.status === "passed") return "ok";
  // A job poll without an exit must keep the launch pending for reconciliation.
  if (outcome.status === "pending" || outcome.reason === "missing_exit_code") return "pending";
  return outcome.reason === "rejected" ? "rejected" : "error";
}
