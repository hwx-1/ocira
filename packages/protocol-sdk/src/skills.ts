import { z } from "zod";

export const LocalSkillScopeSchema = z.enum(["user", "project", "plugin", "bot"]);
export type LocalSkillScope = z.infer<typeof LocalSkillScopeSchema>;

export const LocalSkillViewSchema = z.object({
  /** 稳定标识（含来源或目录名），用于前端选中与 RPC 引用 */
  id: z.string().min(1),
  /** Skill 展示与调用名（frontmatter.name 或目录名） */
  name: z.string().min(1),
  description: z.string().default(""),
  /** 来源标识，如 user-agents / user-claude / user-codex / user-cursor / user-trae / user-gemini / user-myagent / project / plugin / bot */
  source: z.string().min(1),
  /** 来源展示标签，如 Agents / Claude / Codex / Cursor / Trae / Antigravity / MyAgent / 项目 / 插件 */
  sourceLabel: z.string().min(1),
  scope: LocalSkillScopeSchema,
  /** SKILL.md 文件绝对路径 */
  filePath: z.string().min(1),
  /** Skill 包根目录 */
  rootDir: z.string().min(1),
  pluginId: z.string().optional(),
  projectPath: z.string().optional(),
  updatedAt: z.number().int().nonnegative().optional()
});

export type LocalSkillView = z.infer<typeof LocalSkillViewSchema>;

export interface LocalSkillReadResult {
  skill: LocalSkillView;
  content: string;
}
