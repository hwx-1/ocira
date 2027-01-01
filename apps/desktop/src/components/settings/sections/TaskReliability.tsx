import React from "react";
import type { TaskIssueCode, TaskReliabilityReport } from "@myagent/protocol-sdk";

const labels: Record<TaskIssueCode, [string, string]> = {
  verification: ["验证凭据", "Verification evidence"],
  background: ["后台命令", "Background jobs"],
  delivery: ["文件与分支交付", "File and branch delivery"],
  check: ["检查未通过", "Failed checks"],
  authorization: ["登录与认证", "Authentication"],
  permission: ["权限或审批", "Permissions"],
  environment: ["执行环境", "Environment"],
  connection: ["服务连接", "Connection"],
  model: ["模型响应", "Model response"],
  restart: ["引擎重启", "Engine restart"],
  context: ["上下文容量", "Context capacity"],
  other: ["其他或原因未知", "Other or unknown"]
};

export function TaskReliability({ report, isEn }: { report: TaskReliabilityReport; isEn: boolean }) {
  const { total, failed, recovered, completed, retried, waiting, interrupted, cancelled, issues, reviews } = report;
  return <details className="my-2 text-[13px] tabular-nums" open>
    <summary className="cursor-pointer py-2 font-medium text-fg">
      {isEn ? `Task diagnostics · ${total} recent runs` : `任务诊断 · 最近 ${total} 轮`}
    </summary>
    {reviews && <p className="leading-6 text-fg-muted">{isEn
      ? `Group reviews are counted separately across the last ${report.limit} plan updates. ${reviews.affected} lacked a valid verdict. Ocira rechecked ${reviews.rechecked} automatically. ${reviews.passed} passed, ${reviews.blocked} stayed blocked and ${reviews.invalid} ended without a valid verdict.`
      : `群聊验收单独统计。最近 ${report.limit} 条计划状态中，有 ${reviews.affected} 次验收结论无效，自动补验 ${reviews.rechecked} 次。最终通过 ${reviews.passed} 次，明确未通过 ${reviews.blocked} 次，仍无有效结论 ${reviews.invalid} 次。`}</p>}
    {total === 0 ? <p className="text-fg-muted">{isEn ? "No settled task runs yet." : "本机还没有已结束的执行记录。"}</p> : <>
      <p className="leading-6 text-fg-muted">{isEn
        ? `${completed} completed, ${failed} failed, ${waiting} waiting for input, ${cancelled} cancelled and ${interrupted} interrupted.`
        : `完成 ${completed} 轮，失败 ${failed} 轮，等待回答 ${waiting} 轮，取消 ${cancelled} 轮，中断 ${interrupted} 轮。`}</p>
      <p className="leading-6 text-fg">{isEn
        ? `Automatic recovery ran in ${retried} runs. ${recovered} of those completed successfully.`
        : `自动处理了 ${retried} 轮异常，其中 ${recovered} 轮最终交付成功。`}</p>
      {!!issues.length && <div className="my-2 overflow-x-auto">
        <table className="w-full text-right text-[12px] leading-5">
          <thead className="text-fg-muted">
            <tr>{(isEn ? ["Issue", "Runs", "Auto-handled", "Recovered", "Failed", "Waiting"] :
              ["问题分类", "涉及轮次", "自动处理", "已恢复", "失败", "待回答"]).map((header, i) =>
              <th scope="col" key={header} className={`whitespace-nowrap py-1 font-medium ${i ? "pl-3" : "text-left"}`}>{header}</th>)}</tr>
          </thead>
          <tbody>{issues.map(row => <tr key={row.code} className="border-t border-line">
            <th scope="row" className="py-1.5 text-left font-normal">{(labels[row.code] ?? labels.other)[isEn ? 1 : 0]}</th>
            {[row.affected, row.retried, row.recovered, row.failed, row.waiting].map((count, i) =>
              <td key={i} className={`pl-3 ${count ? "text-fg" : "text-fg-muted"}`}>{count || "—"}</td>)}
          </tr>)}</tbody>
        </table>
      </div>}
      <p className="text-xs leading-5 text-fg-muted">{isEn
        ? `Local only. Up to ${report.limit} runs. Each issue counts once per run. Older versions may lack recovery data.`
        : `只统计本机最近 ${report.limit} 轮。同一轮可涉及多类问题，每类只计一次。旧版本可能缺少恢复记录。`}</p>
    </>}
  </details>;
}
