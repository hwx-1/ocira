import { botRunNeedsAttention, type BotRun, type BotRunStatus, type BotRunBucket } from "@myagent/protocol-sdk";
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
  skipped: { zh: "已跳过", en: "Skipped" },
  skipped_precheck: { zh: "预检跳过", en: "Precheck skipped" }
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

const buckets = {
  decision: { zh: "待我决定", en: "Needs a decision" },
  tracking: { zh: "跟进中", en: "In progress" },
  review: { zh: "可验收", en: "Ready for review" },
  history: { zh: "历史", en: "History" }
} satisfies Record<BotRunBucket, Record<Language, string>>;

export const botBucketLabel = (lang: Language, bucket: BotRunBucket) => buckets[bucket][lang];

export function botResultLabel(lang: Language, run: BotRun) {
  if (run.status !== "completed" || !run.review) return botRunLabel(lang, run.status);
  switch (run.review.state) {
    case "accepted": return lang === "en" ? "Accepted" : "已接受";
    case "returned": return lang === "en" ? "Returned" : "已退回";
    case "superseded": return lang === "en" ? "Superseded" : "已过期";
    default: return lang === "en" ? "Awaiting review" : "待验收";
  }
}

export function botProgressLabel(lang: Language, run: BotRun) {
  const p = run.checkpoint;
  if (!p) return "";
  const en = lang === "en";
  const facts = [en ? `Round ${p.round}` : `第 ${p.round} 轮`];
  if (p.total) facts.push(`${en ? "Steps" : "步骤"} ${p.completed}/${p.total}`);
  if (p.totalChecks) {
    facts.push(
      p.unverifiedChecks
        ? (en
            ? `Checks passed ${p.passedChecks}/${p.totalChecks} (${p.unverifiedChecks} unverified)`
            : `检查通过 ${p.passedChecks}/${p.totalChecks}（${p.unverifiedChecks} 项未核对）`)
        : `${en ? "Checks passed" : "检查通过"} ${p.passedChecks}/${p.totalChecks}`
    );
  }
  else if (p.status === "completed") facts.push(en ? "No command checks recorded" : "未记录命令检查");
  if (p.delivery) {
    const zh = { task_branch: "任务分支", workspace: "项目目录", applied: "已应用到本地", draft: "草稿" };
    const english = { task_branch: "Task branch", workspace: "Workspace", applied: "Applied locally", draft: "Draft" };
    facts.push((en ? english : zh)[p.delivery]);
  }
  if (p.commitSha) facts.push(p.commitSha.slice(0, 10));
  return facts.join(" · ");
}
