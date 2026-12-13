/**
 * 节点产出质量判定：任务节点「跑完了」不等于「交付了」。
 *
 * 典型事故：模型在 maxSteps 内一直在调工具，最后一步仍是 tool-calls（AI SDK 的
 * finishReason = "tool-calls"），流正常结束但没有任何结论文本；旧实现只看是否抛错，
 * 于是把这种节点标成 completed，用户端只看到「✅ 节点完成」却没有任何回答。
 * 这里把「空产出 / 只有开场白 / 被步数或长度截断」显式判定为未完成，交给编排器收尾。
 */

/** 模型只回了一句「我准备开始…」式开场白就停止（未调用工具、无实际结论）的识别 */
export function isIntroOnlyOutput(text: string): boolean {
  const t = text.trim();
  if (!t || t.length > 200) return false;
  return /^(I'll|I will|Let me|First,?|Now I|我会先|我将先|我先|我来|首先|我需要先|让我|接下来我|我先看|我先熟悉|我先查看|我先了解)/i.test(t);
}

export type NodeOutputProblem = "empty" | "intro-only" | "step-limit" | "length" | "content-filter" | "interrupted";

export interface NodeOutputAssessment {
  ok: boolean;
  problem?: NodeOutputProblem;
}

/**
 * 判定节点本轮产出是否可交付。
 * - finishReason = "tool-calls"：步数耗尽时仍想调工具，没有最终结论；
 * - finishReason = "length"：被输出 token 上限截断；
 * - 文本为空或只有开场白：无论是否调用过工具，都不能算完成。
 */
export function assessNodeOutput(
  text: string,
  options: { finishReason?: string } = {}
): NodeOutputAssessment {
  const trimmed = text.trim();
  const finishReason = options.finishReason;
  if (!trimmed) {
    return { ok: false, problem: finishReason === "tool-calls" ? "step-limit" : "empty" };
  }
  if (finishReason === "tool-calls") return { ok: false, problem: "step-limit" };
  if (finishReason === "length") return { ok: false, problem: "length" };
  if (finishReason === "content-filter") return { ok: false, problem: "content-filter" };
  if (finishReason === "interrupted" || finishReason === "unknown") return { ok: false, problem: "interrupted" };
  if (isIntroOnlyOutput(trimmed)) return { ok: false, problem: "intro-only" };
  return { ok: true };
}

/** 给用户看的失败原因，明确「不是没跑，而是没跑完」。 */
export function describeNodeOutputProblem(problem: NodeOutputProblem): string {
  switch (problem) {
    case "step-limit":
      return "模型在工具调用步数上限内没有产出最终结论（最后一步仍在调用工具）";
    case "length":
      return "模型输出被长度上限截断，没有产出最终结论";
    case "interrupted":
      return "模型流没有完成信号，任务可能中途断开";
    case "content-filter":
      return "模型输出被内容过滤中断，没有产出完整结论";
    case "intro-only":
      return "模型只输出了开场白就停止，没有产出实际内容";
    case "empty":
      return "模型没有返回任何内容";
  }
}

/**
 * 工具执行记录摘录：收尾阶段把它作为证据交给模型，避免「工具结果丢失后从头再来」。
 * 只保留最近若干条并按字符预算截断，防止上下文爆炸。
 */
export function buildToolTranscript(
  entries: Array<{ toolName: string; output: string }>,
  options: { maxEntryChars?: number; maxTotalChars?: number } = {}
): string {
  const maxEntryChars = options.maxEntryChars ?? 2_000;
  const maxTotalChars = options.maxTotalChars ?? 40_000;
  const lines: string[] = [];
  let used = 0;
  for (let index = entries.length - 1; index >= 0; index--) {
    const entry = entries[index];
    const body = entry.output.length > maxEntryChars
      ? `${entry.output.slice(0, maxEntryChars)}\n…（已截断，原长 ${entry.output.length} 字符）`
      : entry.output;
    const block = `### ${entry.toolName}\n${body}`;
    if (used + block.length > maxTotalChars) break;
    lines.unshift(block);
    used += block.length;
  }
  return lines.join("\n\n");
}
