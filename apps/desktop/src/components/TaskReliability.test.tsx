import React from "react";
import { renderToStaticMarkup as render } from "react-dom/server";
import { expect, it } from "vitest";
import type { TaskReliabilityReport } from "@myagent/protocol-sdk";
import { applyTaskEvent, emptyDetail, type TaskSummary } from "../lib/workspace-types";
import { failureExplanation } from "../lib/task-answer";
import { TaskThread } from "./TaskThread";
import { TaskReliability } from "./settings/sections/TaskReliability";

it("separates invalid group verdicts and valid blocks from successful reviews", () => {
  const sample = { ...report, reviews: { affected: 3, rechecked: 2, passed: 1, blocked: 1, invalid: 1 } };
  const zh = render(<TaskReliability report={sample} isEn={false} />);
  expect(zh).toContain("自动补验 2 次");
  expect(zh).toContain("最终通过 1 次，明确未通过 1 次，仍无有效结论 1 次");
  expect(render(<TaskReliability report={sample} isEn />)).toContain("1 passed, 1 stayed blocked");
});

const report: TaskReliabilityReport = {
  limit: 500, total: 4, completed: 2, failed: 1, waiting: 1, cancelled: 0, interrupted: 0,
  retried: 2, recovered: 1, issues: [
    { code: "verification", affected: 2, retried: 2, recovered: 1, failed: 1, waiting: 0 },
    { code: "authorization", affected: 1, retried: 0, recovered: 0, failed: 0, waiting: 1 }
  ]
};
it("presents terminal counts, interventions and outcomes separately in both languages", () => {
  const zh = render(<TaskReliability report={report} isEn={false} />);
  expect(zh).toContain("最近 4 轮");
  expect(zh).toContain("自动处理了 2 轮异常，其中 1 轮最终交付成功");
  expect(zh).toContain("登录与认证");
  expect(zh).toContain("每类只计一次");
  const en = render(<TaskReliability report={report} isEn />);
  expect(en).toContain("Authentication");
  expect(en).toContain("Recovered");
  expect(en).toContain("Local only");
  expect(render(<TaskReliability report={{ ...report, total: 0, issues: [] }} isEn={false} />))
    .not.toContain("<table");
});

const legacy = "本轮存在未完成节点（2 个）：检查、汇总。原因：报告验证失败，但未观察到对应的失败命令";
function thread(failureReport: boolean) {
  const task: TaskSummary = { id: "one", prompt: "核对版本", workspacePath: "/test", status: "failed", createdAt: 1, updatedAt: 2 };
  const detail = applyTaskEvent(emptyDetail(true), { type: "task.finished", status: "failed", round: 1,
    error: legacy, ...(failureReport && { finalAnswerKind: "failure_report", finalAnswer: "已核对两个步骤。实测命令退出码 7。" }) });
  const noop = () => {};
  return render(<TaskThread files={[]} task={task} detail={detail} experts={[]} pendingApprovals={[]} approvalBusy={{}}
    onResolve={noop} onRefresh={noop} onOpenWeb={noop} changesOpen={false} onOpenChanges={noop}
    executionOpen={false} onToggleExecution={noop} composer={null} />);
}

it("renders a host failure report once, keeping a focus target and the actual failed state", () => {
  const html = thread(true);
  expect(html.match(/实测命令退出码 7/g)).toHaveLength(1);
  expect(html).toContain('data-last-failure="true"');
  expect(html).toContain('data-assistant-reply="partial"');
  expect(html).not.toContain("本轮存在未完成节点");
  expect(html).not.toContain("oc-failure-info");
});

it("keeps the cause visible for legacy failures and unrelated terminal errors", () => {
  expect(thread(false)).toContain("验证结论缺少对应的命令记录");
  expect(failureExplanation("本步骤要求修改文件，但未取得相对于任务基线的新提交（两次审批被拒绝）。已停止后续派发。"))
    .toContain("两次审批被拒绝");
  expect(failureExplanation("无法连接服务")).toBe("无法连接服务");
});
