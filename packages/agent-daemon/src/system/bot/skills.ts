import fs from "node:fs";
import path from "node:path";
import { isInside } from "../bot-directory.js";
import type { BotSkillView } from "@myagent/protocol-sdk";
import type { BotRow } from "../../db/sqlite.js";
import { BOT_FILE_MAX_BYTES, assertNoSymlink, atomicWriteFile, summarizeMarkdown, safeSkillId, ensureBotFiles } from "./files.js";

export function listBotSkills(row: Pick<BotRow, "id" | "name" | "persona" | "directory">, strict = false): BotSkillView[] {
  return readBotSkills(ensureBotFiles(row), strict);
}

export function readBotSkills(directory: string, strict = false): BotSkillView[] {
  const skillsRoot = path.join(directory, "skills");
  if (!fs.existsSync(skillsRoot)) return [];
  if (strict && !fs.lstatSync(skillsRoot).isDirectory()) throw new Error("技能目录无效");
  const resolvedRoot = path.resolve(skillsRoot);
  const items: BotSkillView[] = [];
  for (const entry of fs.readdirSync(skillsRoot, { withFileTypes: true })) {
    if (strict && entry.isSymbolicLink()) throw new Error("不备份链接技能");
    if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
    const skillPath = path.resolve(skillsRoot, entry.name, "SKILL.md");
    if (!isInside(resolvedRoot, skillPath) || !fs.existsSync(skillPath)) continue;
    try {
      assertNoSymlink(skillPath);
      const stat = fs.statSync(skillPath);
      if (strict && (stat.size > BOT_FILE_MAX_BYTES || items.length >= 32)) throw new Error("技能超过备份上限");
      if (stat.size > BOT_FILE_MAX_BYTES) continue;
      const content = fs.readFileSync(skillPath, "utf8");
      const titleMatch = content.match(/^#\s+(.+)$/m);
      const name = titleMatch ? titleMatch[1].replace(/^Skill:\s*/i, "").trim() : entry.name;
      items.push({
        id: entry.name,
        name,
        path: skillPath,
        content,
        updatedAt: stat.mtimeMs
      });
    } catch (err) {
      if (strict) throw err;
      /* 单个损坏技能文件不影响其它技能与对话 */
    }
  }
  return items.sort((a, b) => a.id.localeCompare(b.id));
}

export function saveBotSkill(
  row: Pick<BotRow, "id" | "name" | "persona" | "directory">,
  skillId: string,
  content: string
): BotSkillView {
  if (typeof content !== "string") throw new Error("技能内容必须是字符串");
  if (Buffer.byteLength(content, "utf8") > BOT_FILE_MAX_BYTES) throw new Error("SKILL.md 不能超过 64 KiB");
  const directory = ensureBotFiles(row);
  const sid = safeSkillId(skillId);
  const skillsRoot = path.resolve(directory, "skills");
  fs.mkdirSync(skillsRoot, { recursive: true, mode: 0o700 });
  const skillDir = path.resolve(skillsRoot, sid);
  if (!isInside(skillsRoot, skillDir) || path.dirname(skillDir) !== skillsRoot) {
    throw new Error("非法技能目录路径");
  }
  fs.mkdirSync(skillDir, { recursive: true, mode: 0o700 });
  const skillPath = path.join(skillDir, "SKILL.md");
  assertNoSymlink(skillPath);
  atomicWriteFile(skillPath, content);
  const stat = fs.statSync(skillPath);
  const { title } = summarizeMarkdown(content, sid);
  return {
    id: sid,
    name: title.replace(/^Skill:\s*/i, "").trim() || sid,
    path: skillPath,
    content,
    updatedAt: stat.mtimeMs
  };
}

export function deleteBotSkill(
  row: Pick<BotRow, "id" | "name" | "persona" | "directory">,
  skillId: string
): boolean {
  const directory = ensureBotFiles(row);
  const sid = safeSkillId(skillId);
  const skillsRoot = path.resolve(directory, "skills");
  const skillDir = path.resolve(skillsRoot, sid);
  if (!isInside(skillsRoot, skillDir) || path.dirname(skillDir) !== skillsRoot) {
    throw new Error("非法技能目录路径");
  }
  if (!fs.existsSync(skillDir)) return false;
  fs.rmSync(skillDir, { recursive: true, force: true });
  return true;
}
