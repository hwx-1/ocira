import { describe, expect, it } from "vitest";
import { CloudBotProfileSchema } from "./cloud-bots.js";

const profile = {
  format: 1, name: "QA", avatar: "bot", templateId: null, persona: "", accentColor: null, expertId: null,
  preferredModelId: null, reasoningEffort: "default", enabled: true, soul: "", skills: []
};

const skills = (count: number) =>
  Array.from({ length: count }, (_, index) => ({ id: `skill-${index}`, content: "# Skill\n内容" }));

describe("云端 Bot 配置包的技能上限", () => {
  it("技能数组最多 32 项且 id 不区分大小写去重", () => {
    expect(CloudBotProfileSchema.parse({ ...profile, skills: skills(32) }).skills).toHaveLength(32);
    expect(CloudBotProfileSchema.safeParse({ ...profile, skills: skills(33) }).success).toBe(false);
    expect(
      CloudBotProfileSchema.safeParse({
        ...profile,
        skills: [{ id: "Dup", content: "a" }, { id: "dup", content: "b" }]
      }).success
    ).toBe(false);
  });

  it("单项技能正文不超过 64 KiB", () => {
    expect(CloudBotProfileSchema.safeParse({ ...profile, skills: [{ id: "s", content: "x".repeat(65536) }] }).success)
      .toBe(true);
    expect(CloudBotProfileSchema.safeParse({ ...profile, skills: [{ id: "s", content: "x".repeat(65537) }] }).success)
      .toBe(false);
  });
});
