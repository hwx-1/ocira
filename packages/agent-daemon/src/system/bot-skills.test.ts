import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { BOT_FILE_MAX_BYTES } from "./bot/files.js";
import { readBotSkills } from "./bot/skills.js";

let directory: string;

beforeEach(() => {
  directory = fs.mkdtempSync(path.join(os.tmpdir(), "myagent-bot-skills-"));
});

afterEach(() => {
  fs.rmSync(directory, { recursive: true, force: true });
});

function writeSkill(id: string, content: string): void {
  const target = path.join(directory, "skills", id, "SKILL.md");
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, content, "utf8");
}

describe("Bot 专属技能上限", () => {
  it("严格备份模式下单个 SKILL.md 超过 64 KiB 被拒绝，普通读取只跳过该文件", () => {
    writeSkill("ok", "# Skill: ok\n可用技能\n");
    writeSkill("huge", "x".repeat(BOT_FILE_MAX_BYTES + 1));

    expect(readBotSkills(directory).map((skill) => skill.id)).toEqual(["ok"]);
    expect(() => readBotSkills(directory, true)).toThrow(/超过备份上限/);
  });

  it("严格备份模式下技能数量超过 32 项被拒绝", () => {
    for (let index = 0; index < 32; index += 1) {
      writeSkill(`skill-${String(index).padStart(2, "0")}`, "# Skill: 可备份\n内容\n");
    }
    expect(readBotSkills(directory, true)).toHaveLength(32);

    writeSkill("skill-32", "# Skill: 超出上限\n内容\n");
    expect(() => readBotSkills(directory, true)).toThrow(/超过备份上限/);
  });
});
