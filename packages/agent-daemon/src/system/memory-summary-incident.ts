import {
  formatMemorySummaryInsight, MEMORY_SUMMARY_INCIDENTS, MEMORY_SUMMARY_LABELS
} from "@myagent/protocol-sdk";
import type { ProjectFact } from "./memory-summary-extract.js";

// Only recognize whole, owner-attributed reports. Never turn a mention of an
// error into a cause, combine fragments from different turns or infer a fix
// from the next tool command. These alias sets are for exact field matching.
const phrases: Record<string, string[]> = {
  "8K 首轮报错": ["8K首轮报错", "8K 一开聊就报错", "8K一开聊就报错", "8K 首轮超限", "8K首轮超限", "8K first-turn error"],
  "工具定义过大": ["工具定义太大", "工具定义占用过多上下文", "tool definitions were too large"],
  "按需加载工具": ["按需加载工具定义", "工具按需加载", "loading tools on demand"],
  "历史消息过长": ["对话历史过长", "chat history was too long"],
  "压缩对话历史": ["压缩历史消息", "compacting chat history"],
  "模型窗口配置错误": ["模型上下文窗口配置错误", "incorrect model context window"],
  "校正模型窗口": ["修正模型窗口配置", "correcting the context window setting"],
  "首屏卡顿": ["首屏加载卡顿", "slow initial load"],
  "全量加载": ["一次性全量加载", "loading everything at once"],
  "消息重复": ["重复消息"],
  "取消旧订阅": ["移除旧订阅"],
  "按消息编号去重": ["按消息 ID 去重", "按消息ID去重"],
  "构建失败": ["build failed"]
};
function variants(key: string): string[] {
  return [key, ...(MEMORY_SUMMARY_LABELS[key] ? [MEMORY_SUMMARY_LABELS[key]] : []), ...(phrases[key] ?? [])]
    .map(text => text.toLowerCase());
}
const incidents = MEMORY_SUMMARY_INCIDENTS.map(item => ({
  item, symptoms: variants(item.symptom), causes: variants(item.cause), remedies: variants(item.remedy),
  // An unqualified or competing diagnosis in the same area is a veto, not
  // another independent vote (including the two chat-context symptoms).
  topic: "incident:" + item.topic
}));

/** Caller has already screened privacy, provenance and project eligibility.
 * Unknown, negated or partial diagnoses only invalidate a matching topic. */
export function incidentFacts(text: string): ProjectFact[] {
  const sentence = text.replace(/[。.!]$/u, "").replace(/\s+/gu, " ").toLowerCase();
  const match = /^(?:本项目|这个项目|我们团队)\s*(?:(?:已查明|已查清|已定位|已明确)\s*:?\s*|的\s*)([^,]{1,55}?)\s*(?:,\s*|的)(?:根因|原因)(?:是|为|:)\s*([^,]{1,50}?),\s*(?:修复方式|解决方案|处理方式|修复方案)(?:是|为|:)\s*([^,]{1,55})$/u.exec(sentence)
    ?? /^(?:本项目|这个项目|我们团队)\s*(?:已查明|已查清|已定位|已明确|的)\s*([^,]{1,55}?)\s*(?:,\s*|的)(?:根因|原因)(?:是|为|:)\s*([^,]{1,50}?),\s*已(?:通过|用)\s*([^,]{1,55}?)\s*(?:修复|解决)$/u.exec(sentence)
    ?? /^(?:this project|our team) (?:identified|traced|confirmed) (?:the )?([^,]{1,55}?) (?:was caused by|was due to|caused by|to) ([^,]{1,50}?),? (?:and fixed it by|and resolved it by|and the fix was) ([^,]{1,55})$/u.exec(sentence);
  if (match) {
    const [, symptom, cause, remedy] = match.map(part => part.trim());
    const found = incidents.find(i => i.symptoms.includes(symptom) && i.causes.includes(cause) && i.remedies.includes(remedy));
    if (found) {
      const insight = { kind: "incident" as const, ...found.item };
      return [{ topic: found.topic, value: found.item.symptom, content: formatMemorySummaryInsight(insight), insight }];
    }
  }

  // A failure reason in a valid architecture decision is handled separately.
  // Ordinary error mentions do not constitute a diagnosis or a retraction.
  if (!/根因|原因|修复|解决方案|处理方式|查明|已定位|不是|并非|误判|无效|不再适用|不成立|\b(?:cause[ds]?|fix(?:ed)?|incorrect|wrong|not|misdiagnosed|no longer|resolved|traced)\b/u.test(sentence)) return [];
  const disputed = new Set(incidents.filter(i => i.symptoms.some(s => sentence.includes(s))).map(i => i.topic));
  return [...disputed].map(topic => ({ topic, value: "", content: "" }));
}
