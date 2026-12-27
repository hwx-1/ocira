import { expect, it } from "vitest";
import { updateBotFileDraft } from "./bot-file-drafts";

it("keeps both drafts and honors intentional clears until the matching save completes", () => {
  const role = updateBotFileDraft(undefined, "SOUL.md", "new role", undefined);
  const both = updateBotFileDraft(role, "MEMORY.md", "", undefined);
  expect(both).toEqual({ "SOUL.md": "new role", "MEMORY.md": "" });
  expect(updateBotFileDraft(both, "SOUL.md", undefined, "earlier edit")).toBe(both);
  const saved = updateBotFileDraft(both, "SOUL.md", undefined, "new role");
  expect(saved["SOUL.md"]).toBeUndefined();
  expect(saved["MEMORY.md"]).toBe("");
  expect(updateBotFileDraft(saved, "MEMORY.md", undefined, "")["MEMORY.md"]).toBeUndefined();
});
