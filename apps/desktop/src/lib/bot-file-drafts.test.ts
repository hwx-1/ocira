import { expect, it, vi } from "vitest";
import type { BotFileView } from "@myagent/protocol-sdk";
import { changedBotFiles, persistBotFile, savedRolePreview, updateBotFileDraft, type BotFileDrafts } from "./bot-file-drafts";

const soul = "SOUL.md";
const memory = "MEMORY.md";
const result: BotFileView = { botId: "bot_qa", file: soul, content: "new role", path: "/bot/SOUL.md", updatedAt: 1 };

it("keeps both drafts during tab switches and previews only the role confirmed by disk", () => {
  let files: BotFileDrafts = {};
  files = updateBotFileDraft(files, soul, { type: "load", content: "# SOUL — QA\n\nold role" });
  files = updateBotFileDraft(files, soul, { type: "edit", content: "new role" });
  files = updateBotFileDraft(files, memory, { type: "load", content: "old note" });
  files = updateBotFileDraft(files, memory, { type: "edit", content: "private" });
  files = updateBotFileDraft(files, soul, { type: "load", content: "old role" });
  expect(changedBotFiles(files)).toEqual([soul, memory]);
  expect(files[soul]?.text).toBe("new role");
  expect(savedRolePreview(files[soul]?.saved)).toBe("old role");
  files = updateBotFileDraft(files, soul, { type: "saved", content: "new role" });
  expect(savedRolePreview(files[soul]?.saved)).toBe("new role");
  expect(changedBotFiles(files)).toEqual([memory]);
  files = updateBotFileDraft(files, memory, { type: "saved", content: "earlier edit" });
  expect(files[memory]?.text).toBe("private");
  expect(changedBotFiles(files)).toEqual([memory]);
  files = updateBotFileDraft(files, memory, { type: "saved", content: "private" });
  expect(changedBotFiles(files)).toEqual([]);
  expect(savedRolePreview(files[soul]?.saved)).toBe("new role");
});

it("previews the saved role under a heading and honors a cleared role", () => {
  expect(savedRolePreview("# SOUL — QA\n## 职责\n新的职责")).toBe("新的职责");
  expect(savedRolePreview("# SOUL — QA\n")).toBe("");
  expect(savedRolePreview("")).toBe("");
  expect(savedRolePreview("## 支持工程师")).toBe("支持工程师");
});

it("accepts an intentional blank file and rejects stale, mismatched and failed save replies", async () => {
  const save = vi.fn().mockResolvedValueOnce({ ...result, content: "" }).mockResolvedValueOnce({ ...result, content: "old" })
    .mockResolvedValueOnce({ ...result, botId: "other" }).mockResolvedValueOnce({ ...result, file: memory })
    .mockRejectedValueOnce(new Error("disk full"));
  const submit = (content = result.content) => persistBotFile(save, result.botId, soul, content, "mismatch");
  await expect(submit("")).resolves.toMatchObject({ content: "" });
  expect(save).toHaveBeenCalledWith(result.botId, soul, "");
  for (let i = 0; i < 3; i++) await expect(submit()).rejects.toThrow("mismatch");
  await expect(submit()).rejects.toThrow("disk full");
});
