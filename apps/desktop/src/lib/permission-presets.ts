import type { ApprovalPolicy, EngineSettingsOverrides, SandboxMode } from "@myagent/protocol-sdk";

export const permissionPresets = [
  ["read-only", "readOnly"],
  ["workspace-write", "workspaceWrite"],
  ["full-access", "fullAccess"]
] as const satisfies readonly (readonly [SandboxMode, string])[];

export const approvalLabelKey: Record<ApprovalPolicy, string> = {
  always: "configuration.policy.always",
  "by-risk": "configuration.policy.byRisk",
  "workspace-auto": "configuration.policy.workspaceAuto",
  "local-auto": "configuration.policy.localAuto",
  never: "configuration.policy.never"
};

/** The conservative presets preserve user rules. Leaving the full-access
 * preset removes its approval exception in the same settings transaction. */
export function permissionPresetPatch(
  preset: SandboxMode,
  mode: SandboxMode,
  policy: ApprovalPolicy
): EngineSettingsOverrides | undefined {
  const nextPolicy = preset === "full-access" ? "local-auto"
    : preset === "workspace-write" ? "workspace-auto"
    : policy === "local-auto" || policy === "workspace-auto" ? "by-risk" : policy;
  if (mode === preset && policy === nextPolicy) return undefined;
  return { sandbox: { mode: preset }, ...(nextPolicy !== policy && { approval: { policy: nextPolicy } }) };
}

export function activePermissionPreset(mode: SandboxMode, policy: ApprovalPolicy): SandboxMode | "" {
  if (mode === "full-access") return policy === "local-auto" ? mode : "";
  if (mode === "workspace-write") return policy === "workspace-auto" ? mode : "";
  return policy === "local-auto" || policy === "workspace-auto" ? "" : mode;
}
