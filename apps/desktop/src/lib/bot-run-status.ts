import type { BotRunStatus } from "@myagent/protocol-sdk";
import { botRunNeedsAttention } from "@myagent/protocol-sdk";
import type { Language } from "./i18n";

const labels = {
  queued: { zh: "排队中", en: "Queued" },
  running: { zh: "执行中", en: "Running" },
  waiting_approval: { zh: "待审批", en: "Needs approval" },
  waiting_input: { zh: "待回答", en: "Needs input" },
  completed: { zh: "已完成", en: "Completed" },
  failed: { zh: "失败", en: "Failed" },
  cancelled: { zh: "已取消", en: "Cancelled" },
  interrupted: { zh: "已中断", en: "Interrupted" },
  skipped: { zh: "已跳过", en: "Skipped" }
} satisfies Record<BotRunStatus, Record<Language, string>>;

export function botRunLabel(lang: Language, status: BotRunStatus | null) {
  return (status && labels[status]?.[lang]) || (lang === "en" ? "Not run" : "未运行");
}

export function botRunClass(status: BotRunStatus | null) {
  if (status && botRunNeedsAttention(status)) return "bg-amber-bg text-amber";
  if (status === "completed") return "bg-green-bg text-green";
  if (status === "failed" || status === "interrupted") return "bg-red-bg text-red";
  if (status === "running" || status === "queued") return "bg-blue-bg text-blue";
  return "bg-active text-fg-muted";
}
