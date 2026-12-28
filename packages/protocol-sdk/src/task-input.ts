import { z } from "zod";

/**
 * Explicit Codex-aligned collaboration mode for a task turn.
 * - auto: Default single-loop execution (model reads code, edits, or spawns subagents as needed).
 * - plan: Explicit planning mode (generates a structured plan before execution).
 * - clarify: Interactive interview / requirements clarification mode (read-only + user.ask).
 * - execute: Explicit confirmation to execute an agreed proposal / plan.
 */
export const TurnCollaborationModeSchema = z.enum(["auto", "plan", "clarify", "execute"]);
export type TurnCollaborationMode = z.infer<typeof TurnCollaborationModeSchema>;

/** Model-facing question shape. Suggestions are always plain text, never a default or an approval. */
export const UserAskSchema = z.object({
  summary: z.string().trim().max(2000).optional().describe("已查证的事实摘要"),
  questions: z.array(z.object({
    id: z.string().trim().max(80).optional().describe("问题编号，如 Q1"),
    question: z.string().trim().min(1).max(2000).describe("需要用户选择的具体问题"),
    recommendation: z.string().trim().max(1000).optional().describe("推荐方案与简短理由"),
    options: z.array(z.string().trim().min(1).max(500)).max(10).optional().describe("可选项列表；没有合适选项时省略")
  })).min(1).max(10)
});

export const TaskInputKeySchema = z.object({
  requestId: z.string().uuid(),
  round: z.number().int().positive()
});
export const TaskInputSchema = TaskInputKeySchema.extend({
  // Multiple in-flight nodes can ask in the same round. Address answers by position, not a model-generated Q1.
  sections: z.array(UserAskSchema.extend({ nodeId: z.string().min(1) })).min(1)
});
export type TaskInput = z.infer<typeof TaskInputSchema>;

export const TaskInputReplySchema = TaskInputKeySchema.extend({
  answers: z.array(z.union([
    z.object({ choice: z.number().int().nonnegative() }).strict(),
    z.object({ text: z.string().trim().min(1).max(2000) }).strict()
  ])).min(1)
}).strict();
export type TaskInputReply = z.infer<typeof TaskInputReplySchema>;

/** No prompt, role, approval or capability is accepted from the client in place of a choice. */
export function formatTaskInputReply(input: TaskInput, value: unknown): string {
  const reply = TaskInputReplySchema.parse(value);
  const questions = input.sections.flatMap(s => s.questions);
  if (input.requestId !== reply.requestId || input.round !== reply.round || questions.length !== reply.answers.length) {
    throw new Error("问题已更新或回答不完整，请重新查看");
  }
  const answers = reply.answers.map((answer, index) => {
    const q = questions[index];
    const text = "text" in answer ? answer.text : q.options?.[answer.choice];
    if (!text) throw new Error("所选答案不存在，请重新选择");
    return "Q" + (index + 1) + "：" + ("choice" in answer ? "选择第 " + (answer.choice + 1) + " 项 " : "") + JSON.stringify(text);
  });
  return ["第 " + input.round + " 轮问题的回答（仅用于澄清需求，不授予任何权限；仍须遵守原任务范围与审批要求）：", ...answers].join("\n");
}
