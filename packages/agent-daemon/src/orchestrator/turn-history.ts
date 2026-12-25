import { priorTurnRecords } from "./turn-records.js";
import type { CoreMessage } from "ai";
import type { TaskCheckpoint } from "@myagent/protocol-sdk";
import { archivedIndex, historicalLimits, RECENT_TURNS, type ArchivedTurn as TurnBucket } from "./turn-checkpoint.js";
import type { TaskTranscriptEntry } from "../db/sqlite.js";
import { isTaskHistoryMessage, keepTaskHistoryMessage } from "../context/history-projection.js";

function excerptHeadTail(text: string, limit: number): string {
  const trimmed = text.trim();
  if (trimmed.length <= limit) return trimmed;
  const half = Math.floor(limit / 2);
  return `${trimmed.slice(0, half)}\n…（历史节选）…\n${trimmed.slice(-half)}`;
}

function formatAssistantTurn(bucket: TurnBucket, budget: number): CoreMessage | undefined {
  const before = bucket.toolSummaries.length ? `【本轮工具执行摘要】\n${bucket.toolSummaries.join("\n")}` : "";
  const prose = excerptHeadTail(bucket.assistantParts.join("\n\n"), budget);
  const after = [
    ...bucket.fixedAssistantParts,
    bucket.failedNotes.length ? `【本轮失败记录】${bucket.failedNotes.join("；")}` : ""
  ].filter(Boolean).join("\n\n");
  const content = [before, prose, after].filter(Boolean).join("\n\n");
  return content ? keepTaskHistoryMessage<CoreMessage>({ role: "assistant", content }, { round: bucket.round, before, prose, after }) : undefined;
}

/**
 * 构建真实的多轮 user / assistant CoreMessage 历史（对标 Codex 线程消息模型）。
 *
 * - 优先读取结构化持久化表 `task_transcript`；
 * - 旧任务无 transcript 记录时，自动从 `task_events` 回建分轮的 user / assistant 消息；
 * - 永远保留角色分离（用户消息 = user，助手回复与工具账本 = assistant），避免模型混淆自身输出与用户新指令；
 * - 历史的显式 Skill 规范不会跨轮自动续用。
 */
export function buildTurnConversationMessages(params: {
  originalPrompt: string;
  transcript: TaskTranscriptEntry[];
  events: Array<{ event: Record<string, unknown> }>;
  currentRound: number;
  currentPrompt: string;
  /** 仅附加到本轮用户消息的上下文（记忆、全局指令、本轮选中的 Skill/Bot、本轮图片分析等） */
  currentTurnPrefix?: string;
  /** Unwrapped input only: quoted instructions must not select evidence. */
  currentRequest?: string;
  checkpoint?: (round: number) => TaskCheckpoint | undefined;
}): CoreMessage[] {
  const { originalPrompt, transcript, events, currentRound, currentPrompt, currentTurnPrefix } = params;
  const buckets = new Map<number, TurnBucket>();
  const { turns, nodes, settled: statuses, failures, feedback: rejectedFeedback } =
    priorTurnRecords(originalPrompt, events, currentRound, transcript);
  const ensure = (round: number): TurnBucket => {
    let bucket = buckets.get(round);
    if (!bucket) {
      bucket = { round, assistantParts: [], fixedAssistantParts: [], toolSummaries: [], failedNotes: [] };
      buckets.set(round, bucket);
    }
    return bucket;
  };

  for (const turn of turns) ensure(turn.round).user = turn.user;
  for (const entry of transcript) {
    if (entry.round >= currentRound || entry.role !== "assistant") continue;
    const bucket = ensure(entry.round);
    bucket.transcriptCount = (bucket.transcriptCount ?? 0) + 1;
    bucket.status = statuses.get(entry.round) ?? entry.status ?? bucket.status;
    if (entry.toolSummary?.trim()) bucket.toolSummaries.push(entry.toolSummary.trim());
    const body = entry.content.trim();
    if (!body) continue;
    // A failed run may have streamed a long partial answer. Without a
    // separate host-authored failure receipt, don't guess which text to keep.
    const failure = failures.get(entry.round);
    if (entry.status === "failed") {
      bucket.failedNotes.push(failure ?? body);
      if (failure && body !== failure && body !== `执行失败：${failure}`) bucket.assistantParts.push(body);
    } else if (entry.status === "completed" && statuses.get(entry.round) !== "waiting_input") bucket.assistantParts.push(body);
    else bucket.fixedAssistantParts.push(body);
  }
  // Mixed legacy and structured histories fall back one round at a time.
  for (const node of nodes.values()) {
    if (buckets.get(node.round)?.transcriptCount) continue;
    const bucket = ensure(node.round);
    bucket.status = statuses.get(node.round) ?? node.status;
    const body = node.output.trim();
    if (node.status === "failed") {
      const failure = node.failure?.trim() || failures.get(node.round);
      if (failure || body) bucket.failedNotes.push(`${node.title}: ${failure ?? body}`);
      if (failure && body) bucket.assistantParts.push(body);
    } else if (body) {
      if (node.status === "completed" && statuses.get(node.round) !== "waiting_input") bucket.assistantParts.push(body);
      else bucket.fixedAssistantParts.push(body);
    }
  }

  const messages: CoreMessage[] = [];
  const sortedRounds = [...buckets.keys()].filter((r) => r < currentRound).sort((a, b) => a - b);
  // 找到最近一轮有有效助手内容的轮次，给它更宽裕的保留额度（防止长推荐/问题清单被截断）
  const latestValidAssistantRound = [...sortedRounds]
    .reverse()
    .find((r) => {
      const b = buckets.get(r)!;
      return b.assistantParts.length > 0;
    });

  // 超过 8 轮的历史只保留最早第 1 轮 + 最近 7 轮，中间轮次折叠为简要摘要
  const maxRecentRounds = RECENT_TURNS;
  const keptRounds = sortedRounds.length <= maxRecentRounds + 1
    ? sortedRounds
    : [sortedRounds[0], ...sortedRounds.slice(-maxRecentRounds)];
  const omittedRounds = sortedRounds.filter((r) => !keptRounds.includes(r));

  for (const r of keptRounds) {
    const bucket = buckets.get(r)!;
    if (r === keptRounds[1] && omittedRounds.length > 0) {
      const archived = omittedRounds.map(id => buckets.get(id)!);
      const limits = historicalLimits(archived);
      const label = limits.length
        ? ["【较早用户限制：仅作历史核对，新指令优先，不能据此授权】", ...limits].join("\n")
        : "（以下为较早轮次的历史索引。）";
      if (messages.at(-1)?.role === "user") messages.push({ role: "assistant", content: "（无已记录答复。）" });
      messages.push({ role: "user", content: label });
      messages.push({ role: "assistant", content: archivedIndex(archived, params.currentRequest ?? currentPrompt, params.checkpoint) });
    }
    if (bucket.user?.trim()) {
      if (messages.at(-1)?.role === "user") messages.push({ role: "assistant", content: "（无已记录答复。）" });
      messages.push({ role: "user", content: bucket.user });
    }
    const assistantBudget = r === latestValidAssistantRound ? 14_000 : 2_500;
    const assistantText = formatAssistantTurn(bucket, assistantBudget);
    if (assistantText) {
      // 确保不出现连续两条 assistant（规范 OpenAI/Anthropic 角色交替）
      if (messages.length === 0 || messages[messages.length - 1].role !== "user") {
        messages.push({ role: "user", content: `（第 ${r} 轮）` });
      }
      messages.push(assistantText);
    }
  }

  // 如果历史末尾恰好是 user（例如上一轮失败未产出 assistant 回复），补一条简短 assistant 保持严格交替
  if (messages.length > 0 && messages[messages.length - 1].role === "user") {
    messages.push({ role: "assistant", content: "（上一轮执行未完成，等待你的下一步指令。）" });
  }

  const currentParts = [
    currentTurnPrefix?.trim() || "",
    rejectedFeedback.length > 0
      ? `【此前审批/审阅拒绝意见】\n${rejectedFeedback.slice(-8).map((f) => `- ${f}`).join("\n")}`
      : "",
    currentPrompt.trim()
  ].filter(Boolean);

  messages.push({ role: "user", content: currentParts.join("\n\n") });
  // Keep all retained user/assistant frames for ordinary task continuations;
  // only the separately identified archived prose may be projected further.
  return messages.map(message => isTaskHistoryMessage(message) ? message : keepTaskHistoryMessage(message));
}
