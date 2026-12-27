import { expect, it } from "vitest";
import { botRoleSummary, verifyBotFile } from "./useBotFile";

it("职责预览使用 SOUL 正文，支持纯标题和清空，不展示默认文件头", () => {
  expect(botRoleSummary("# SOUL — QA\r\n\r\n新职责\r\n## 边界")).toBe("新职责");
  expect(botRoleSummary("# 仅有标题")).toBe("仅有标题");
  expect(botRoleSummary("# SOUL — QA\n")).toBe("");
  expect(botRoleSummary("")).toBe("");
});

it("只接受当前 Bot、当前文件且内容完全一致的保存回执", () => {
  const saved = { botId: "a", file: "SOUL.md" as const, path: "/a/SOUL.md", content: "新职责\n", updatedAt: 1 };
  expect(verifyBotFile(saved, "a", "SOUL.md", "新职责\n")).toBe(saved);
  expect(() => verifyBotFile(saved, "b", "SOUL.md", saved.content)).toThrow();
  expect(() => verifyBotFile(saved, "a", "MEMORY.md", saved.content)).toThrow();
  expect(() => verifyBotFile(saved, "a", "SOUL.md", "新职责")).toThrow();
  expect(() => verifyBotFile(saved, "a", "SOUL.md", "")).toThrow();
  expect(verifyBotFile({ ...saved, content: "" }, "a", "SOUL.md", "").content).toBe("");
});
