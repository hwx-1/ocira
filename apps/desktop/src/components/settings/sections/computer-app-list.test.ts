import { describe, expect, it } from "vitest";
import { appDirectory, pageOfApps, validateBundleId } from "./computer-app-list";

describe("computer access directory", () => {
  const apps = Array.from({ length: 12 }, (_, n) => ({
    name: "Editor " + n, bundleId: "com.demo.Editor" + n, running: false
  }));
  it("retains missing grants for revocation, and prioritizes the running copy of an application", () => {
    const result = appDirectory([apps[0], { ...apps[0], running: true }, apps[0]], ["com.other.Missing", "com.demo.editor0"]);
    expect(result).toHaveLength(3);
    expect(result.find(r => r.bundleId === "com.demo.Editor0")).toMatchObject({ granted: false, running: true });
    expect(pageOfApps(result, "ＭＩＳＳＩＮＧ", true, 1)).toMatchObject({ total: 1, page: 0, items: [
      { name: "Missing", granted: true, bundleId: "com.other.Missing" }
    ] });
  });

  it("clamps pagination after filtering and revocation and distinguishes IDs by case", () => {
    const rows = appDirectory(apps, apps.slice(0, 6).map(a => a.bundleId));
    expect(pageOfApps(rows, "", false, 100)).toMatchObject({ start: 10, total: 12, page: 2 });
    expect(pageOfApps(rows, "", true, 2).items).toHaveLength(1);
    expect(pageOfApps(rows, "unknown", false, 1)).toMatchObject({ page: 0, total: 0, items: [] });
    expect(validateBundleId(" com.demo.Editor2 ", rows)).toBe("duplicate");
    expect(validateBundleId("com.demo.editor2", rows)).toBe("case");
    expect(validateBundleId("com.demo.Editor9", rows)).toBeNull();
    for (const bad of ["*", "not an id", "a..b", ".com.demo", "com.demo/*", "com.demo.", "a." + "x".repeat(254)]) {
      expect(validateBundleId(bad, rows)).toBe("invalid");
    }
  });
});
