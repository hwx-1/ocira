import { z } from "zod";
import { loadGuardianSource } from "./codex-guardian-source.js";

export const guardianDecision = z.object({
  risk_level: z.enum(["low", "medium", "high", "critical"]),
  user_authorization: z.enum(["unknown", "low", "medium", "high"]),
  outcome: z.enum(["allow", "deny"]),
  rationale: z.string().min(1).max(600)
}).strict();

const adapterConditions = [
  "This integration exposes no inspection tools. Do not infer missing evidence.",
  "Ocira only permits this reviewer to approve low-risk actions with explicit, high user authorization.",
  "The host enforces this gate independently of the model; do not try to change the sandbox or target.",
  "For an apply_patch action only create the stated file. For an exec_command action only inspect the specified project file; no network or write authorization is available."
].join("\n");

export function formatGuardianSystem({ policy, template }: { policy: string; template: string }): string {
  return template.replace("{{ tenant_policy_config }}", () => policy)
    .replace("{{ extra_policy }}", () => adapterConditions);
}

export async function reviewWithGuardian(
  evidence: { userRequest: string } & ({ path: string; patch: string } | { command: string }),
  signal: AbortSignal,
  assess: (input: { system: string; prompt: string; signal: AbortSignal }) => Promise<unknown>,
  loadSource: typeof loadGuardianSource = loadGuardianSource
): Promise<"allowed" | "denied" | "unavailable"> {
  if (signal.aborted || !evidence.userRequest.trim() || evidence.userRequest.length > 4_000 ||
      ("patch" in evidence ? !evidence.patch || evidence.patch.length > 20_000 : !evidence.command || evidence.command.length > 240)) return "unavailable";
  let stop: (() => void) | undefined;
  const cancelled = new Promise<undefined>(resolve => {
    stop = () => resolve(undefined);
    signal.addEventListener("abort", stop, { once: true });
    if (signal.aborted) stop();
  });
  try {
    const source = await Promise.race([cancelled, loadSource(signal)]);
    if (!source || signal.aborted) return "unavailable";
    const result = await Promise.race([cancelled, assess({
      system: formatGuardianSystem(source),
      prompt: JSON.stringify({
        transcript: [{ role: "user", content: evidence.userRequest }],
        action: "command" in evidence ? { type: "exec_command", command: evidence.command, sandbox: "workspace-write", network: false }
          : { type: "apply_patch", path: evidence.path, change_type: "add", patch: evidence.patch }
      }),
      signal
    })]);
    const verdict = guardianDecision.safeParse(result);
    if (!verdict.success || signal.aborted) return "unavailable";
    const decision = verdict.data;
    return decision.outcome === "allow" && decision.risk_level === "low" && decision.user_authorization === "high"
      ? "allowed" : "denied";
  } catch { return "unavailable"; }
  finally { if (stop) signal.removeEventListener("abort", stop); }
}
