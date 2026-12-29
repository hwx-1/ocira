import { tool } from "ai";
import { UserAskSchema } from "@myagent/protocol-sdk";
import type { RuntimeDagNode } from "./contracts.js";

/** A text-only interview may lack user.ask. Only the explicit interview route
 * can turn a visible question into a free-text reply, never inferred choices. */
export function captureInterviewQuestion(node: RuntimeDagNode, answer: string) {
  if (!node.clarification || node.inputSections?.length) return;
  const text = answer.trim();
  const questions = text.split(/\r?\n/u).filter(line =>
    /[？?](?:[\s*）)」”"']*)$|请(?:你)?(?:确认|选择|回答|决定)|\bplease (?:confirm|choose|answer)\b/iu.test(line));
  if (!questions.length) throw new Error("访谈未返回可回答的问题，请核对执行记录。");
  const question = text.length <= 2000 ? text : questions.join("\n");
  const parsed = UserAskSchema.safeParse({ questions: [{ question }] });
  if (!parsed.success) throw new Error("访谈问题过长，请精简问题后重试。");
  node.inputSections = [{ nodeId: node.id, ...parsed.data }];
  node.requestedUserInput = true;
  node.askedQuestionsText = text;
}

export function userQuestionTool(node: RuntimeDagNode) {
  return tool({
    description:
      "在遇到无法从代码自行核实、且会实质改变方向的关键决策，或复杂多阶段任务完成一个阶段需由用户确认下一阶段方向（或本轮显式要求访谈）时调用。" +
      "若是阶段暂停，请填写 completed（本阶段已完成条目）与 remaining（后续阶段说明），并给出简短、互斥的选项与推荐理由；这是需求/阶段澄清，不可索要密码、权限或代替操作审批。调用后本轮暂停；不要重复提问。",
    parameters: UserAskSchema,
    execute: async ({ summary, completed, remaining, questions }) => {
      node.requestedUserInput = true;
      const formatted = [
        summary?.trim() ? summary.trim() : "",
        completed?.length ? `已完成：\n${completed.map((item) => `- ${item}`).join("\n")}` : "",
        remaining?.trim() ? `待继续：${remaining.trim()}` : "",
        ...questions.map((q, idx) => {
          const label = q.id?.trim() || `Q${idx + 1}`;
          const opts = q.options?.length ? `\n选项：${q.options.join(" / ")}` : "";
          const rec = q.recommendation?.trim() ? `\n推荐：${q.recommendation.trim()}` : "";
          return `${label}: ${q.question}${opts}${rec}`;
        })
      ].filter(Boolean).join("\n\n");
      (node.inputSections ??= []).push({
        nodeId: node.id,
        summary,
        ...(completed?.length ? { completed } : {}),
        ...(remaining?.trim() ? { remaining: remaining.trim() } : {}),
        questions
      });
      node.askedQuestionsText = [node.askedQuestionsText, formatted].filter(Boolean).join("\n\n");
      return {
        status: "waiting_for_user",
        message: "已记录待用户确认的问题。请停止继续调用其他工具，清晰整理本阶段已完成内容、上述问题和推荐方案后结束本轮回复，等待用户回答。"
      };
    }
  });
}
