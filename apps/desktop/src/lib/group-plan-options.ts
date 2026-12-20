import {
  extractGroupPlanOptions,
  type GroupPlanOption,
  type GroupPlanOptionsProposal
} from "@myagent/protocol-sdk";
import type { GroupMessageView } from "./workspace-types";
import type { GroupDispatchCandidate } from "./group-dispatch";
import { pruneDispatchTargets } from "./group-dispatch";

export interface PendingGroupPlanOptions {
  messageId: number;
  botId: string | null;
  proposal: GroupPlanOptionsProposal;
}

function readMetaPlanOptions(meta: unknown): GroupPlanOptionsProposal | null {
  const raw = meta && typeof meta === "object" ? (meta as { planOptions?: unknown }).planOptions : undefined;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as { question?: unknown; options?: unknown };
  if (!Array.isArray(obj.options) || obj.options.length < 2) return null;
  const options: GroupPlanOption[] = [];
  for (const item of obj.options) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const entry = item as Record<string, unknown>;
    if (typeof entry.key !== "string" || typeof entry.title !== "string" || !entry.title.trim()) continue;
    options.push({
      key: entry.key,
      title: entry.title,
      ...(typeof entry.summary === "string" && entry.summary.trim() ? { summary: entry.summary } : {}),
      ...(entry.recommended === true ? { recommended: true } : {}),
      ...(Array.isArray(entry.bots) ? { bots: entry.bots.filter((b): b is string => typeof b === "string") } : {}),
      ...(typeof entry.instruction === "string" && entry.instruction.trim() ? { instruction: entry.instruction } : {})
    });
  }
  if (options.length < 2) return null;
  return {
    ...(typeof obj.question === "string" && obj.question.trim() ? { question: obj.question } : {}),
    options
  };
}

/**
 * 查找当前群聊最新一轮尚未被用户回复或已开工消耗的 A/B/C/D 备选方案。
 * 一旦该 Bot 消息之后出现新的用户发言或任务批次派发，卡片自动隐藏。
 */
export function findLatestPendingPlanOptions(
  messages: readonly GroupMessageView[]
): PendingGroupPlanOptions | null {
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i];
    if (msg.sender === "user") return null;
    if (msg.sender === "system" && msg.meta?.taskSessionBatch === true) return null;
    if (msg.sender === "bot" && msg.kind === "text") {
      const proposal = readMetaPlanOptions(msg.meta) ?? extractGroupPlanOptions(msg.content);
      if (proposal && proposal.options.length >= 2) {
        return { messageId: msg.id, botId: msg.botId, proposal };
      }
    }
  }
  return null;
}

/** 解析选定方案后要派活的目标成员：优先方案内指定的 bots → 用户当前多选成员 → 提出该方案的 Bot。 */
export function resolveOptionTargetBotIds(
  option: GroupPlanOption,
  members: readonly GroupDispatchCandidate[],
  selectedTargets: readonly string[],
  fallbackBotId: string | null
): string[] {
  const enabled = members.filter((m) => m.enabled);
  if (option.bots && option.bots.length > 0) {
    const matched: string[] = [];
    for (const ref of option.bots) {
      const clean = ref.replace(/^@/, "").trim();
      const hit = enabled.find((m) => m.id === clean || m.name === clean);
      if (hit && !matched.includes(hit.id)) matched.push(hit.id);
    }
    if (matched.length > 0) return matched;
  }
  const manual = pruneDispatchTargets(selectedTargets, members);
  if (manual.length > 0) return manual;
  if (fallbackBotId && enabled.some((m) => m.id === fallbackBotId)) return [fallbackBotId];
  return enabled[0] ? [enabled[0].id] : [];
}

export const MAX_DISPATCH_DETAIL_CHARS = 1_200;

function trimDispatchDetail(raw: string, messageId?: number): string {
  const clean = raw.replace(/\n{3,}/g, "\n\n").trim();
  if (clean.length <= MAX_DISPATCH_DETAIL_CHARS) return clean;
  const ref = messageId ? `（完整讨论见群消息 #${messageId}，可按需读取）` : "（已精简，避免超长输入挤占上下文预算）";
  return `${clean.slice(0, MAX_DISPATCH_DETAIL_CHARS).trimEnd()}…\n${ref}`;
}

/** 构造「一键从 Bot 讨论回复派活」的精简任务单，避免把数千字讨论原文硬塞进不可压缩的 prompt。 */
export function buildReplyDispatchPrompt(content: string, messageId?: number): string {
  const brief = trimDispatchDetail(content, messageId);
  return [
    "【按群聊方案直接派活】",
    "请基于以下方案要点落地修改并完成验证；若核查后确认代码已满足需求无需改动，请给出核查证据并说明结论：",
    brief
  ].join("\n\n");
}

/** 构造选定 A/B/C/D 方案后发送给 daemon 的清晰精简指令正文。 */
export function buildPlanOptionPrompt(
  option: GroupPlanOption,
  note: string,
  mode: "task" | "chat",
  messageId?: number
): string {
  const header = `选择方案 ${option.key}：${option.title}`;
  const rawDetail = option.instruction || option.summary || "";
  const detail = rawDetail ? trimDispatchDetail(rawDetail, messageId) : "";
  const trimmedNote = note.trim();
  if (mode === "chat") {
    return [
      `我${header}`,
      detail ? `方案要点：${detail}` : "",
      trimmedNote ? `补充说明：${trimmedNote}` : ""
    ].filter(Boolean).join("\n");
  }
  return [
    `【已选定方案 ${option.key} 并立即派活】`,
    `目标方案：${option.title}`,
    detail ? `执行要求：${detail}` : "",
    trimmedNote ? `用户补充：${trimmedNote}` : "",
    "请按该方案直接落地修改并完成验证；若核查后确认无需改动代码，请给出具体检查证据。"
  ].filter(Boolean).join("\n");
}
