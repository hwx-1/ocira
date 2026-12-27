import type { BotInfo, ChatMessageView, NamedAgentRun } from "@myagent/protocol-sdk";
import { chatProjectMismatch } from "./chat-project";

/** Templates may seed public fields only. Binding, instructions and capabilities stay separate. */
export function agentProfilePrefill(name: string, description: string): Pick<BotInfo, "name" | "persona"> {
  const limit = (text: string, size: number) => text.slice(0, size).replace(/[\uD800-\uDBFF]$/, "");
  return { name: limit(name, 40), persona: limit(description, 2000) };
}

export function agentAvailable(bot: BotInfo, projectPath: string) {
  return bot.enabled && !chatProjectMismatch(projectPath, bot.projectPath);
}

export function activeAgent(run: NamedAgentRun) {
  return run.status === "queued" || run.status === "running";
}

export function retryableAgent(run: NamedAgentRun) {
  return run.status === "failed" || run.status === "cancelled" || run.status === "interrupted";
}

/** Exact leading mention only. A fuzzy search result must never choose the recipient of a send. */
export function parseAgentAddress(draft: string, bots: BotInfo[]) {
  const text = draft.trimStart();
  if (!text.startsWith("@")) return null;
  const lower = text.slice(1).toLowerCase();
  const matches = bots.flatMap(bot => [bot.name.trim(), bot.id].filter(token =>
    token && lower.startsWith(token.toLowerCase()) && (!lower[token.length] || /\s/.test(lower[token.length]))
  ).map(token => ({ bot, token })));
  const length = Math.max(0, ...matches.map(item => item.token.length));
  const candidates = new Set(matches.filter(item => item.token.length === length).map(item => item.bot));
  const token = text.slice(1, 1 + (length || lower.search(/\s|$/)));
  return { bot: candidates.size === 1 ? [...candidates][0] : undefined, ambiguous: candidates.size > 1,
    token, prompt: text.slice(token.length + 1).trimStart() };
}

/** Never replace an unrelated/streaming row, regress a result, or resurrect a deleted run.
 * Only the ack of this window's explicit action may add a pair. */
export function mergeAgentRun(
  messages: ChatMessageView[], sessionId: string, run: NamedAgentRun, append = false
): ChatMessageView[] {
  if (run.sessionId !== sessionId || !run.id || !run.requestId || !Number.isSafeInteger(run.messageId)
    || !Number.isSafeInteger(run.userMessageId) || run.userMessageId <= 0 || run.messageId <= run.userMessageId
    || !Number.isFinite(run.updatedAt) || !Number.isFinite(run.createdAt)) return messages;
  const index = messages.findIndex(item => item.id === run.messageId && item.sessionId === sessionId);
  const previous = messages[index]?.agentRun;
  if (index < 0) {
    if (!append || messages.some(item => item.id === run.userMessageId || item.agentRun?.id === run.id)) return messages;
  } else if (!previous || previous.id !== run.id || previous.requestId !== run.requestId || previous.botId !== run.botId
    || previous.userMessageId !== run.userMessageId || previous.updatedAt >= run.updatedAt || !activeAgent(previous)
    || (previous.status === "running" && run.status === "queued")) return messages;
  const assistant: ChatMessageView = {
    ...messages[index], sessionId, id: run.messageId, role: "assistant", agentRun: run,
    content: `【智能体：${run.botName}】\n${run.result ?? run.error ?? run.status}`, createdAt: run.createdAt
  };
  if (index < 0) {
    const user: ChatMessageView = { sessionId, role: "user", id: run.userMessageId, content: run.prompt, createdAt: run.createdAt };
    return [...messages, user, assistant].slice(-200);
  }
  const next = messages.slice();
  next[index] = assistant;
  return next;
}

/** Blockquote untrusted output, including a leading @ or /, without triggering a new invocation. */
export function appendAgentQuote(draft: string, run: NamedAgentRun, en: boolean) {
  if (run.status !== "completed" || !run.result) return draft;
  const label = en ? "Agent result" : "智能体结果";
  const body = run.result.replace(/\r\n?/g, "\n").split("\n").map(line => `> ${line}`).join("\n");
  return `${draft}${draft ? "\n\n" : ""}【${label} · ${run.botName}】\n${body}\n\n`;
}
