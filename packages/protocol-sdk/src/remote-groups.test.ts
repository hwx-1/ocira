import { expect, it } from "vitest";
import { groupGrants } from "./remote-groups.js";
import { resolveEngineSettings } from "./settings.js";

it("does not expand existing pairings and requires both parent and group grants", () => {
  const { remote } = resolveEngineSettings({ remote: { enabled: true, allowApprovals: true, allowDispatch: true } });
  const all = { ...remote, allowGroupRead: true, allowGroupDecisions: true, allowGroupDispatch: true };
  expect(groupGrants(remote)).toEqual({ read: false, send: false, decide: false });
  expect(groupGrants(all)).toEqual({ read: true, send: true, decide: true });
  for (const key of ["enabled", "allowGroupRead", "allowDispatch", "allowGroupDispatch", "allowApprovals", "allowGroupDecisions"]) {
    const grants = groupGrants({ ...all, [key]: false });
    expect(grants.decide).toBe(false);
    expect(grants.send).toBe(["allowApprovals", "allowGroupDecisions"].includes(key));
    expect(grants.read).toBe(!["enabled", "allowGroupRead"].includes(key));
  }
});
