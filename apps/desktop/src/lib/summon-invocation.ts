import type { BotInfo, LocalSkillView } from "@myagent/protocol-sdk";

export interface SummonTriggerMatch {
  /** "/" 召唤本机 Skill；"@" 召唤 Bot */
  trigger: "/" | "@";
  query: string;
  start: number;
  end: number;
}

/**
 * 检测光标前是否处于 `/skill`（召唤 Skill）或 `@bot`（召唤 Bot）输入态。
 * 触发符必须位于行首或空白字符之后，避免邮箱地址或文件路径中的 @ / 误触发。
 */
export function detectSummonTrigger(text: string, caret: number): SummonTriggerMatch | null {
  const safeCaret = Math.max(0, Math.min(caret, text.length));
  const before = text.slice(0, safeCaret);
  const match = before.match(/(?:^|[\s\n])([@/])([^\s@/\n]{0,60})$/);
  if (!match) return null;
  const trigger = match[1] as "/" | "@";
  const query = match[2] ?? "";
  const start = safeCaret - query.length - 1;
  return { trigger, query, start, end: safeCaret };
}

/** 选中召唤菜单项后移除输入框中的 `/query` 或 `@query` 触发片段，保持其余文本整洁。 */
export function stripSummonTrigger(
  text: string,
  match: Pick<SummonTriggerMatch, "start" | "end">
): { text: string; caret: number } {
  const left = text.slice(0, match.start);
  const right = text.slice(match.end);
  const joined = `${left}${right.replace(/^[ \t]+/, left.endsWith(" ") || left === "" ? "" : " ")}`;
  return { text: joined, caret: left.length };
}

/** 按输入关键词排序本机 Skill 候选（精确 > 前缀 > 名称包含 > 描述/来源包含）。 */
export function rankSummonSkills(skills: LocalSkillView[], query: string, limit = 16): LocalSkillView[] {
  const needle = query.trim().toLowerCase();
  if (!needle) return skills.slice(0, limit);
  const scored = skills
    .map((skill) => {
      const name = skill.name.toLowerCase();
      const id = skill.id.toLowerCase();
      const desc = skill.description.toLowerCase();
      const source = skill.sourceLabel.toLowerCase();
      let score = 0;
      if (name === needle || id === needle) score = 5;
      else if (name.startsWith(needle) || id.startsWith(needle)) score = 4;
      else if (name.includes(needle) || id.includes(needle)) score = 3;
      else if (desc.includes(needle)) score = 2;
      else if (source.includes(needle)) score = 1;
      return { skill, score };
    })
    .filter((entry) => entry.score > 0);

  return scored
    .sort((a, b) => b.score - a.score || a.skill.name.localeCompare(b.skill.name, "zh-CN"))
    .slice(0, limit)
    .map((entry) => entry.skill);
}

/** 按输入关键词排序已启用 Bot 候选（精确 > 前缀 > 名称包含 > 人设包含）。 */
export function rankSummonBots(bots: BotInfo[], query: string, limit = 12): BotInfo[] {
  const enabled = bots.filter((bot) => bot.enabled);
  const needle = query.trim().toLowerCase();
  if (!needle) return enabled.slice(0, limit);
  const scored = enabled
    .map((bot) => {
      const name = bot.name.toLowerCase();
      const id = bot.id.toLowerCase();
      const persona = (bot.persona ?? "").toLowerCase();
      let score = 0;
      if (name === needle || id === needle) score = 4;
      else if (name.startsWith(needle) || id.startsWith(needle)) score = 3;
      else if (name.includes(needle) || id.includes(needle)) score = 2;
      else if (persona.includes(needle)) score = 1;
      return { bot, score };
    })
    .filter((entry) => entry.score > 0);

  return scored
    .sort((a, b) => b.score - a.score || a.bot.name.localeCompare(b.bot.name, "zh-CN"))
    .slice(0, limit)
    .map((entry) => entry.bot);
}

/**
 * 兜底解析用户直接手打并发送的句首 `/skill` 与 `@bot`（支持多个顺序组合，如 `@前端Bot /frontend-design 优化首页`）。
 * 仅在精确匹配已启用 Bot 或本机 Skill 的 id / name 时生效，避免误伤普通文本或路径。
 */
export function resolveInlineSummons(
  text: string,
  options: { bots?: BotInfo[]; skills?: LocalSkillView[] }
): { bot?: BotInfo; skills: LocalSkillView[]; cleanedText: string } {
  const enabledBots = (options.bots ?? []).filter((b) => b.enabled);
  const allSkills = options.skills ?? [];
  let remaining = text.trim();
  let matchedBot: BotInfo | undefined;
  const matchedSkills: LocalSkillView[] = [];
  const seenSkillIds = new Set<string>();

  for (let i = 0; i < 8; i += 1) {
    const match = remaining.match(/^([@/])([^\s\n]+)(?:\s+([\s\S]*))?$/);
    if (!match) break;
    const trigger = match[1] as "@" | "/";
    const token = (match[2] ?? "").toLowerCase();
    const rest = (match[3] ?? "").trim();

    if (trigger === "@") {
      if (matchedBot) break;
      const bot = enabledBots.find(
        (item) => item.id.toLowerCase() === token || item.name.toLowerCase() === token
      );
      if (!bot) break;
      matchedBot = bot;
      remaining = rest;
    } else {
      const skill = allSkills.find(
        (item) => item.id.toLowerCase() === token || item.name.toLowerCase() === token
      );
      if (!skill) break;
      if (!seenSkillIds.has(skill.id)) {
        seenSkillIds.add(skill.id);
        matchedSkills.push(skill);
      }
      remaining = rest;
    }
  }

  return {
    bot: matchedBot,
    skills: matchedSkills,
    cleanedText: remaining || text.trim()
  };
}
