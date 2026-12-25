import { createHash } from "node:crypto";
import {
  type MemorySummaryInsight,
  formatMemorySummaryInsight,
  isMemorySummaryInsight,
  memorySummaryFactText,
  MEMORY_SUMMARY_CHOICES,
  MEMORY_SUMMARY_INCIDENTS,
  MEMORY_SUMMARY_RATIONALES,
  MEMORY_SUMMARY_REASONS
} from "@myagent/protocol-sdk";

export function projectMemoryVocabulary() {
  const byContent = new Map<string, MemorySummaryInsight>();
  const add = (insight: MemorySummaryInsight) => byContent.set(formatMemorySummaryInsight(insight), insight);
  for (const [topic, choices] of Object.entries(MEMORY_SUMMARY_CHOICES)) {
    for (const choice of choices) {
      for (const rationale of MEMORY_SUMMARY_RATIONALES) {
        add({ kind: "decision", topic, choice, rationale });
        add({ kind: "decision", topic, choice, rationale, confirmed: true });
      }
      for (const reason of MEMORY_SUMMARY_REASONS) add({ kind: "ruled-out", topic, choice, reason });
    }
  }
  for (const item of MEMORY_SUMMARY_INCIDENTS) add({ kind: "incident", ...item });
  return byContent;
}

export function projectMemoryClaim(insight?: MemorySummaryInsight) {
  if (!isMemorySummaryInsight(insight) || insight.kind === "verification") return;
  const { kind, topic } = insight;
  const factKey = createHash("sha256").update(memorySummaryFactText(insight)).digest("hex");
  if (insight.kind === "incident") {
    const signature = topic === "对话上下文" ? "context-budget-error" : insight.symptom;
    return { kind, topic, factKey, group: `incident:${topic}:${signature}`, value: factKey };
  }
  // Domains like frontend languages and storage can coexist in a project. A
  // differing positive choice alone is not a reliable conflict for those.
  const exclusive = new Set(["依赖管理", "回复语言", "列表加载", "消息更新"]);
  if (!exclusive.has(topic)) {
    if (kind === "decision" || kind === "ruled-out") return { kind, topic, factKey, group: `choice:${topic}:${insight.choice}`, value: insight.choice };
  }
  return { kind, topic, factKey, group: `choice:${topic}`, value: insight.choice };
}
