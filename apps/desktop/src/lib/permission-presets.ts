import { type ApprovalPolicy, type EngineSettingsOverrides, type SandboxMode } from "@myagent/protocol-sdk";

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

/** File access, local commands and allowed apps skip per-action prompts under
 * full-access with either local-auto or explicit never-ask (mirrors daemon policy). */
export function isFullAccessAutoApproval(mode: SandboxMode, policy: ApprovalPolicy): boolean {
  return mode === "full-access" && (policy === "local-auto" || policy === "never");
}

/** Use the effective policy reported by the engine. Older engines that still
 * report by-risk need an explicit preset write before they stop prompting. */
export function activePermissionPreset(mode: SandboxMode, policy: ApprovalPolicy): SandboxMode | "" {
  if (mode === "full-access") return policy === "local-auto" ? mode : "";
  if (mode === "workspace-write") return policy === "workspace-auto" ? mode : "";
  return policy === "local-auto" || policy === "workspace-auto" ? "" : mode;
}

/** Write both parts of automatic presets together. Read-only revokes either
 * automatic policy and preserves separately selected approval settings. */
export function permissionPresetPatch(
  preset: SandboxMode,
  mode: SandboxMode,
  policy: ApprovalPolicy,
  resumePending = false
): EngineSettingsOverrides | undefined {
  if (activePermissionPreset(mode, policy) === preset && !(preset === "full-access" && resumePending)) return;
  const sandbox = { mode: preset };
  if (preset === "full-access") return { sandbox, approval: { policy: "local-auto" } };
  if (preset === "workspace-write") return { sandbox, approval: { policy: "workspace-auto" } };
  if (policy === "local-auto" || policy === "workspace-auto") return { sandbox, approval: { policy: "by-risk" } };
  return { sandbox };
}

export interface PermissionConversation {
  kind: "chat" | "group";
  id: string;
}

export type ResumeOptions =
  | { resumeTaskId: string }
  | { resumeTaskIds: string[]; resumeScope: PermissionConversation };

/** Only tasks visible in the originating local conversation are eligible. */
export function conversationResumeOptions(
  scope: PermissionConversation | null,
  visibleTaskIds: readonly string[],
  approvals: readonly { taskId: string; canResumeWithFullAccess?: boolean }[]
): ResumeOptions | undefined {
  if (!scope?.id) return;
  const visible = new Set(visibleTaskIds);
  const ids = new Set(approvals.filter(a => a.canResumeWithFullAccess && visible.has(a.taskId)).map(a => a.taskId));
  if (ids.size) return { resumeTaskIds: [...ids], resumeScope: scope };
}
