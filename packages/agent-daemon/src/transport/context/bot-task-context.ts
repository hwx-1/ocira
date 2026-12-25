import { daemonDb, type BotRow } from "../../db/sqlite.js";
import { requireSummonedSkillsPrompt, type LocalSkillScanOptions } from "../../skills/local-skills.js";
import { composeBotTaskInput, loadBotPrompt } from "../../system/bot-store.js";
import { GROUP_BOARD_PROMPT_MARK } from "../../system/group-board.js";
import { formatGroupSoulPrompt } from "../../system/group-soul.js";
export function buildBotTaskPrompt(
  bot: BotRow,
  projectPath: string,
  sessionId: string | undefined,
  input: { prompt: string; skillIds?: string[] },
  skills: LocalSkillScanOptions
) {
  const history = sessionId ? daemonDb.getChatMessages(sessionId, 16) : [];
  const conversationContext = history
    .filter((message) => !message.taskId && message.content)
    .map((message) => `${message.role === "user" ? "用户" : bot.name}：${message.content}`)
    .join("\n").slice(-8_000);
  const hasUntrustedEvent = history.some((message) =>
    message.taskId && daemonDb.getTask(message.taskId)?.untrustedEvent === 1
  );
  const summonedSkills = requireSummonedSkillsPrompt(input.skillIds, skills);
  const effectivePrompt = [
    loadBotPrompt(bot, { projectPath, instruction: input.prompt, conversationContext, includeMemory: false }),
    summonedSkills.prompt
  ].filter(Boolean).join("\n\n");
  return { effectivePrompt, skillPrompt: summonedSkills.prompt, hasUntrustedEvent };
}

export function buildGroupTaskPrompt(params: {
  mode: "task" | "board";
  content: string;
  quoteBlock?: string;
  skillPrompt?: string;
}) {
  const { content, mode } = params;
  const quoteBlock = params.quoteBlock ?? "";
  const skillPrompt = params.skillPrompt ?? "";
  // Daemon-owned round metadata opens board tools. prepareExecution provides the one
  // fresh board snapshot to executors after planning/approval, not stale copies.
  const boardBlock = mode === "board" ? `${GROUP_BOARD_PROMPT_MARK} 先认领一条可执行任务，再按任务指令推进。` : "";
  // Do not persist the role, project tree or history in task_rounds.
  // The planner/executor resolve them once per turn, after group authorization.
  const effectivePrompt = [composeBotTaskInput({ instruction: content }), skillPrompt, quoteBlock, boardBlock]
    .filter(Boolean).join("\n\n");
  return { effectivePrompt, skillPrompt };
}

export function buildGroupCliPrompt(
  bot: BotRow, groupId: string, projectPath: string, content: string, effectivePrompt: string
) {
  const groupSoul = formatGroupSoulPrompt(daemonDb.getGroup(groupId)?.group_soul);
  return [
    loadBotPrompt(bot, { projectPath, instruction: content, includeMemory: false }),
    groupSoul,
    effectivePrompt
  ].filter(Boolean).join("\n\n");
}
