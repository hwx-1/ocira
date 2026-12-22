import { describe, expect, it } from "vitest";
import { resolveEngineSettings } from "@myagent/protocol-sdk";
import { activePermissionPreset, conversationResumeOptions, permissionPresetPatch } from "./permission-presets";

describe("desktop permission presets", () => {
  it.each(["chat", "group"] as const)("only resumes eligible visible tasks in the active %s", kind => {
    const scope = { kind, id: "here" };
    const pending = [
      { taskId: "other", canResumeWithFullAccess: true }, { taskId: "forced" },
      { taskId: "first", canResumeWithFullAccess: true }, { taskId: "second", canResumeWithFullAccess: true },
      { taskId: "first", canResumeWithFullAccess: true }
    ];
    expect(conversationResumeOptions(scope, ["first", "forced", "second"], pending))
      .toEqual({ resumeTaskIds: ["first", "second"], resumeScope: scope });
    expect(conversationResumeOptions(null, ["first"], pending)).toBeUndefined();
    expect(conversationResumeOptions(scope, ["forced"], pending)).toBeUndefined();
  });

  it("recognizes migrated sandbox-only settings without writing them back", () => {
    const { sandbox, approval } = resolveEngineSettings({ sandbox: { mode: "full-access" } });
    expect(activePermissionPreset(sandbox.mode, approval.policy)).toBe("full-access");
    expect(permissionPresetPatch("full-access", sandbox.mode, approval.policy)).toBeUndefined();
  });

  it.each(["by-risk", "never", "workspace-auto"] as const)("treats full access with a reported %s policy as the active preset", policy => {
    const { sandbox, approval } = resolveEngineSettings({ sandbox: { mode: "full-access" }, approval: { policy } });
    expect(approval.policy).toBe(policy === "never" ? "never" : "local-auto");
    expect(activePermissionPreset(sandbox.mode, approval.policy)).toBe("full-access");
    expect(permissionPresetPatch("full-access", sandbox.mode, approval.policy)).toBeUndefined();
  });

  it("can reapply full access for a live approval without changing other presets", () => {
    expect(permissionPresetPatch("full-access", "full-access", "local-auto", true)).toEqual({
      sandbox: { mode: "full-access" }, approval: { policy: "local-auto" }
    });
    expect(permissionPresetPatch("workspace-write", "workspace-write", "workspace-auto", true)).toBeUndefined();
  });

  it("allows fixing a still-running old engine reporting an effective by-risk policy", () => {
    expect(activePermissionPreset("full-access", "by-risk")).toBe("");
    expect(permissionPresetPatch("full-access", "full-access", "by-risk")).toEqual({
      sandbox: { mode: "full-access" }, approval: { policy: "local-auto" }
    });
  });

  it("keeps an explicit ask-everything policy custom until the preset is selected", () => {
    const { sandbox, approval } = resolveEngineSettings({ sandbox: { mode: "full-access" }, approval: { policy: "always" } });
    expect(activePermissionPreset(sandbox.mode, approval.policy)).toBe("");
    expect(permissionPresetPatch("full-access", sandbox.mode, approval.policy)).toEqual({
      sandbox: { mode: "full-access" }, approval: { policy: "local-auto" }
    });
  });

  it.each(["by-risk", "always", "never"] as const)("replaces %s when explicitly selecting either automatic preset", policy => {
    expect(permissionPresetPatch("full-access", "workspace-write", policy)).toEqual({
      sandbox: { mode: "full-access" }, approval: { policy: "local-auto" }
    });
    expect(permissionPresetPatch("workspace-write", "full-access", policy)).toEqual({
      sandbox: { mode: "workspace-write" }, approval: { policy: "workspace-auto" }
    });
  });

  it("removes its exemption when narrowing and preserves explicit advanced policies", () => {
    expect(permissionPresetPatch("workspace-write", "full-access", "local-auto")).toEqual({
      sandbox: { mode: "workspace-write" }, approval: { policy: "workspace-auto" }
    });
    expect(permissionPresetPatch("read-only", "full-access", "always")).toEqual({ sandbox: { mode: "read-only" } });
    expect(activePermissionPreset("workspace-write", "local-auto")).toBe("");
    expect(activePermissionPreset("workspace-write", "workspace-auto")).toBe("workspace-write");
    expect(permissionPresetPatch("read-only", "workspace-write", "workspace-auto")).toEqual({
      sandbox: { mode: "read-only" }, approval: { policy: "by-risk" }
    });
  });
});
