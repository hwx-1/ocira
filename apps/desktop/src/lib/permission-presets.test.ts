import { describe, expect, it } from "vitest";
import { activePermissionPreset, permissionPresetPatch } from "./permission-presets";

describe("desktop permission presets", () => {
  it("does not label legacy full access as the new opt-in preset", () => {
    expect(activePermissionPreset("full-access", "by-risk")).toBe("");
    expect(activePermissionPreset("full-access", "always")).toBe("");
    expect(permissionPresetPatch("full-access", "full-access", "by-risk")).toEqual({
      sandbox: { mode: "full-access" }, approval: { policy: "local-auto" }
    });
    expect(permissionPresetPatch("full-access", "full-access", "local-auto")).toBeUndefined();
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
