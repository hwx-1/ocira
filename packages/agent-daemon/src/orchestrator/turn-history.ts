import type { CoreMessage } from "ai";
import type { TaskTranscriptEntry } from "../db/sqlite.js";

function excerptHeadTail(text: string, limit: number): string {
  const trimmed = text.trim();
  if (trimmed.length <= limit) return trimmed;
  const half = Math.floor(limit / 2);
  return `${trimmed.slice(0, half)}\n…（历史节选）…\n${trimmed.slice(-half)}`;
}

interface TurnBucket {
  round: number;
  user?: string;
  assistantParts: string[];
  toolSummaries: string[];
  failedNotes: string[];
}

function formatAssistantTurn(bucket: TurnBucket, budget: number): string {
  const sections: string[] = [];
  if (bucket.toolSummaries.length > 0) {
    sections.push(`【本轮工具执行摘要】\n${bucket.toolSummaries.join("\n")}`);
  }
  const prose = bucket.assistantParts.map((p) => p.trim()).filter(Boolean).join("\n\n");
  if (prose) sections.push(prose);
  if (bucket.failedNotes.length > 0) {
    sections.push(`【本轮失败记录】${bucket.failedNotes.join("；")}`);
  }
  return excerptHeadTail(sections.join("\n\n"), budget);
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
}): CoreMessage[] {
  const { originalPrompt, transcript, events, currentRound, currentPrompt, currentTurnPrefix } = params;
  const buckets = new Map<number, TurnBucket>();
  const ensure = (round: number): TurnBucket => {
    let bucket = buckets.get(round);
    if (!bucket) {
      bucket = { round, assistantParts: [], toolSummaries: [], failedNotes: [] };
      buckets.set(round, bucket);
    }
    return bucket;
  };

  // 1. 优先用结构化 transcript
  const priorTranscript = transcript.filter((entry) => entry.round < currentRound);
  if (priorTranscript.length > 0) {
    for (const entry of priorTranscript) {
      const bucket = ensure(entry.round);
      if (entry.role === "user") {
        bucket.user = bucket.user ? `${bucket.user}\n${entry.content}` : entry.content;
      } else {
        if (entry.toolSummary?.trim()) bucket.toolSummaries.push(entry.toolSummary.trim());
        if (entry.content.trim()) {
          if (entry.status === "failed") bucket.failedNotes.push(entry.content.trim());
          else bucket.assistantParts.push(entry.content.trim());
        }
      }
    }
  } else if (currentRound > 1) {
    // 2. 兼容旧任务：从 task_events 重建分轮 user / assistant
    ensure(1).user = originalPrompt;
    let activeRound = 1;
    const nodeText = new Map<string, { round: number; status: string; title: string; output: string }>();
    for (const { event: e } of events) {
      if (e.type === "task.follow_up") {
        const r = Number(e.round ?? activeRound + 1);
        if (r >= currentRound) break;
        activeRound = r;
        ensure(r).user = String(e.prompt ?? "");
      } else if (e.type === "dag.node_update") {
        const id = String(e.nodeId ?? "");
        if (!id || /^(?:r\d+_)?(?:planner|summary|orchestrator-.*)$/.test(id)) continue;
        const node = nodeText.get(id) ?? { round: activeRound, status: "pending", title: id, output: "" };
        if (typeof e.title === "string" && e.title) node.title = e.title;
        if (typeof e.status === "string") node.status = e.status;
        if (typeof e.outputChunk === "string" && (e.chunkKind !== "status" || e.status === "failed")) {
          node.output += e.outputChunk;
        }
        nodeText.set(id, node);
      }
    }
    for (const node of nodeText.values()) {
      if (node.round >= currentRound || !node.output.trim()) continue;
      const bucket = ensure(node.round);
      if (node.status === "failed") bucket.failedNotes.push(`${node.title}: ${node.output.trim()}`);
      else bucket.assistantParts.push(node.output.trim());
    }
  }

  // 收集此前拒绝的审批/审阅意见，作为用户反馈参考
  const rejectedFeedback: string[] = [];
  for (const { event: e } of events) {
    if (
      (e.type === "approval.resolved" || e.type === "plan.review_resolved") &&
      e.approved === false &&
      typeof e.feedback === "string" &&
      e.feedback.trim()
    ) {
      rejectedFeedback.push(e.feedback.trim());
    }
  }

  const messages: CoreMessage[] = [];
  const sortedRounds = [...buckets.keys()].filter((r) => r < currentRound).sort((a, b) => a - b);
  // 找到最近一轮有有效助手内容的轮次，给它更宽裕的保留额度（防止长推荐/问题清单被截断）
  const latestValidAssistantRound = [...sortedRounds]
    .reverse()
    .find((r) => {
      const b = buckets.get(r)!;
      return b.assistantParts.length > 0 || b.toolSummaries.length > 0;
    });

  // 超过 8 轮的历史只保留最早第 1 轮 + 最近 7 轮，中间轮次折叠为简要摘要
  const maxRecentRounds = 7;
  const keptRounds = sortedRounds.length <= maxRecentRounds + 1
    ? sortedRounds
    : [sortedRounds[0], ...sortedRounds.slice(-maxRecentRounds)];
  const omittedRounds = sortedRounds.filter((r) => !keptRounds.includes(r));

  for (const r of keptRounds) {
    const bucket = buckets.get(r)!;
    if (r === keptRounds[1] && omittedRounds.length > 0) {
      const brief = omittedRounds
        .map((or) => {
          const ob = buckets.get(or)!;
          return `第 ${or} 轮用户：${excerptHeadTail(ob.user ?? "", 160)}`;
        })
        .join("\n");
      messages.push({ role: "user", content: `【更早轮次简略记录】\n${brief}` });
      messages.push({ role: "assistant", content: "已了解更早轮次背景。" });
    }
    const userText = bucket.user?.trim();
    if (userText) {
      messages.push({ role: "user", content: excerptHeadTail(userText, 4000) });
    }
    const assistantBudget = r === latestValidAssistantRound ? 14_000 : 2_500;
    const assistantText = formatAssistantTurn(bucket, assistantBudget);
    if (assistantText) {
      // 确保不出现连续两条 assistant（规范 OpenAI/Anthropic 角色交替）
      if (messages.length === 0 || messages[messages.length - 1].role !== "user") {
        messages.push({ role: "user", content: `（第 ${r} 轮）` });
      }
      messages.push({ role: "assistant", content: assistantText });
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
  return messages;
}
