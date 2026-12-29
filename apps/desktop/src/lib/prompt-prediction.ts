import { getTurnFollowUp, type ChatMessageView, type GroupMessageView, type TaskDetail, type TaskSummary } from "./workspace-types";
import { t } from "./i18n";

export interface PromptPrediction {
  /** Ephemeral UI state (dismissal, selected suggestion) belongs to a single turn. */
  turn: string;
  prompts: string[];
}

// Only select from local, translated prompts. Never replay a message, a command,
// a reasoning trace or another conversation as the user's proposed next input.
function prediction(turn: string, ...keys: string[]): PromptPrediction {
  return { turn, prompts: [...new Set(keys)].map(key => t(key.includes(".") ? key : `prediction.${key}`)) };
}

function followUp(text: string) {
  const tail = text.slice(-1500);
  if (/失败|未通过|异常|报错|\b(?:failed|exception|error)\b/i.test(tail)) return "diagnose";
  if (/未验证|未测试|待验证|没(?:有)?运行|not (?:tested|verified|run)|untested/i.test(tail)) return "verify";
  if (/\bREADME\b|文档|documentation/i.test(tail)) return "docs";
  if (/测试通过|全部通过|测试均通过|通过.*检查|tests? passed|all checks pass/i.test(tail)) return "risks";
  if (/\x60\x60\x60|配置|安装|接入|实现|代码|\b(?:install|config|implement|code)\b/i.test(tail)) return "example";
  if (/方案|选择|优缺点|\b(?:options?|alternatives?|trade-offs?)\b/i.test(tail)) return "compare";
  return "next";
}

export function taskPrediction(task: TaskSummary | null, detail?: TaskDetail): PromptPrediction | null {
  if (!task) return prediction("new", "newThread.readmePrompt", "newThread.testsPrompt", "newThread.reviewPrompt");
  if (task.worktreeState === "discarded" || detail?.input || !detail?.loaded) return null;
  const round = task.round ?? 1;
  const turn = `${task.id}:${round}:${task.status}`;
  // Prefer daemon/model contextual next-step prompts over static local templates.
  if (task.status === "completed" || task.status === "failed") {
    const dynamic = getTurnFollowUp(detail, round);
    const prompts = dynamic?.nextSteps.map((step) => step.prompt.trim()).filter(Boolean) ?? [];
    if (prompts.length > 0) {
      return { turn, prompts: [...new Set(prompts)] };
    }
  }
  if (task.status === "failed") return prediction(turn, "diagnose", "risks", "next");
  if (task.status === "interrupted" || task.status === "cancelled") return prediction(turn, "resume", "next");
  if (task.status !== "completed") return null;
  // Only inspect this round's final visible text; never feed tool output into a prompt.
  for (let i = detail.items.length - 1; i >= 0; i--) {
    const item = detail.items[i];
    if (item.kind === "follow_up") break;
    if (item.kind !== "node") continue;
    const result = detail.nodes[item.nodeId]?.resultText;
    if (result?.trim()) return prediction(turn, followUp(result), "verify", "risks");
  }
  return prediction(turn, "verify", "risks", "next");
}

export function chatPrediction(sessionId: string | null, last: ChatMessageView | undefined,
  mode: "chat" | "bot" | "private"): PromptPrediction | null {
  if (!last) {
    if (mode === "bot") return prediction(`bot:${sessionId ?? "new"}`, "capabilities", "botReview", "botMemory");
    if (mode === "private") return prediction(`private:${sessionId}`, "capabilities", "plan");
    return prediction(`chat:${sessionId ?? "new"}`, "plan", "compare", "explain");
  }
  if (!sessionId || last.sessionId !== sessionId || last.role !== "assistant" || last.agentRun || last.id < 0) return null;
  const turn = `${sessionId}:${last.id}`;
  if (last.task) {
    if (last.task.status === "failed") return prediction(turn, "diagnose", "next");
    if (last.task.status !== "completed") return null;
  }
  const reply = last.task?.result?.trim() || last.content || "";
  if (!reply.trim() && !last.artifacts?.length) return null;
  return prediction(turn, followUp(reply), "example", "next", "explain");
}

export function groupPrediction(groupId: string, last?: GroupMessageView): PromptPrediction | null {
  if (!last) return prediction(groupId, "groupPlan", "compare");
  if (last.groupId !== groupId || last.sender !== "bot" || (last.kind !== "result" && last.kind !== "text")) return null;
  return prediction(`${groupId}:${last.id}`, "groupRecap", followUp(last.content), "risks");
}

/** Match only a literal prefix; never replace or normalize any typed character. */
export function matchingPrompts(prompts: string[], value: string): string[] {
  if (value.length > 80 || /[\n\r@/]/.test(value)) return [];
  const prefix = value.toLowerCase();
  return prompts.filter(prompt => prompt.length > value.length && prompt.toLowerCase().startsWith(prefix))
    .map(prompt => value + prompt.slice(value.length));
}
