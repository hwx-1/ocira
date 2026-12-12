import { daemonDb } from "../db/sqlite.js";
import { engineSettings } from "./settings.js";

/**
 * 记忆注入：把全局用户记忆、当前项目记忆与机器人自身经验拼成上下文块，
 * 供任务主控提示词与对话 system prompt 使用。总量封顶，避免挤占任务上下文。
 */
export function buildMemoryContext(projectPath?: string, botId?: string): string {
  if (!engineSettings.get().personalization.memoryEnabled) return "";
  const rows = daemonDb.listMemories(projectPath, botId);
  if (rows.length === 0) return "";
  const global = rows.filter((r) => r.scope === "global");
  const project = rows.filter((r) => r.scope === "project");
  const bot = rows.filter((r) => r.scope === "bot");
  const sections: string[] = [];
  if (global.length > 0) {
    sections.push(`【用户长期偏好与约定】\n${global.map((r) => `- ${r.content}`).join("\n")}`);
  }
  if (project.length > 0) {
    sections.push(`【当前项目记忆】\n${project.map((r) => `- ${r.content}`).join("\n")}`);
  }
  if (bot.length > 0) {
    sections.push(`【你的岗位经验记忆】\n${bot.map((r) => `- ${r.content}`).join("\n")}`);
  }
  const text = sections.join("\n\n");
  return text.length > 3000 ? `${text.slice(0, 3000)}\n…(记忆已截断)` : text;
}
