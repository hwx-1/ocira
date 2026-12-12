import { describe, expect, it } from "vitest";
import { scanExternalApps } from "./migration.js";

describe("scanExternalApps", () => {
  it("returns structured per-app scan results for Codex, Claude Code, Trae, Cursor, and Agent Skills", () => {
    const result = scanExternalApps();
    expect(result.scannedAt).toBeGreaterThan(0);
    const ids = result.apps.map((a) => a.app);
    expect(ids).toEqual(["codex", "claude-code", "trae", "cursor", "agents"]);
    for (const app of result.apps) {
      expect(Array.isArray(app.skills)).toBe(true);
      expect(Array.isArray(app.sessions)).toBe(true);
      expect(Array.isArray(app.projects)).toBe(true);
    }
  });
});
