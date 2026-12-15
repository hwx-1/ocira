import { describe, expect, it } from "vitest";
import { mergeSettingsDraft } from "./use-settings-draft";
describe("settings drafts", () => {
  it("hydrates a clean field from the engine but preserves an unsaved edit", () => {
    expect(mergeSettingsDraft("base", "base", "server")).toBe("server");
    expect(mergeSettingsDraft("draft", "base", "server")).toBe("draft");
  });
});
