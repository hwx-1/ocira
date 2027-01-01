import type Database from "better-sqlite3";
import type { TaskIssueCode, TaskReliabilityReport } from "@myagent/protocol-sdk";
import type { TaskOutcome } from "./task-outcomes.js";

const codes = new Set<TaskIssueCode>(["verification", "background", "delivery", "check", "authorization",
  "permission", "environment", "connection", "model", "restart", "context", "other"]);

/** One record per attempt, written in the existing receipt transaction. A
 * skipped dependent and the orchestrator's error banner are not new incidents. */
export interface TaskInterventions {
  actions?: TaskIssueCode[];
  issue?: TaskIssueCode;
}

export function issueCode(error: string): TaskIssueCode {
  // A legacy summary includes every skipped title. A task about authentication
  // or networking can have an unrelated failure. Prefer the recorded cause.
  error = error.replace(/^本轮存在未完成节点[（(]\d+ 个[）)][：:][\s\S]*?。原因[：:]\s*/u, "");
  // “查询/只读工具” counts observations. It does not prove a permission denial.
  if (/^本步骤要求修改文件，.*未取得相对于任务基线的新提交/u.test(error)) {
    return /审批.{0,8}拒绝|拒绝.{0,8}审批|未获执行授权|无写入权限|只读沙箱/u.test(error) ? "permission" : "delivery";
  }
  if (/ContextBudgetError|上下文预算|上下文窗口|context length/iu.test(error)) return "context";
  if (/后台命令|后台检查|检查尚未结束|缺少退出码/u.test(error)) return "background";
  if (/静态核查(?:缺少|未通过)|实际检查结果未满足|本步仅读取|已运行终端命令|报告验证失败|没有观察到通过|验证结果标记|未取得通过验证|尚无与目标匹配|验证步骤未确认|无法核对检查结果|没有可确认的检查结果|尚未确认是否满足|针对最新内容重新检查/u.test(error)) return "verification";
  if (/模型连接失败|ECONN|ENOTFOUND|无法连接|连接中断|网络|ETIMEDOUT/iu.test(error)) return "connection";
  if (/认证|登录状态|401|403|unauthorized|forbidden/iu.test(error)) return "authorization";
  if (/^只读分析或复测产生了文件改动/u.test(error)) return "delivery";
  if (/权限|审批|拒绝|未获执行授权|只读|沙箱/u.test(error)) return "permission";
  if (/未找到检查命令|找不到命令|要求的版本|退出码 127|运行环境|环境限制|检查命令超时/u.test(error)) return "environment";
  if (/未取得相对于任务基线|文件变更|工作树|文件改动|文件修改|文件交付|自动提交失败|文件写入|工作区改动|必交文件/u.test(error)) return "delivery";
  if (/验证命令失败|检查失败|检查结果|命令执行失败|验收条件|检查时的文件/u.test(error)) return "check";
  if (/模型|工具参数|schema|ZodError|invalid_type|AI_[A-Za-z]+Error/iu.test(error)) return "model";
  return "other";
}

export function compactInterventions(status: TaskOutcome, interventions?: TaskInterventions, error?: string): TaskInterventions {
  const actions = [...new Set(interventions?.actions?.filter(code => codes.has(code)))];
  const issue = interventions?.issue && codes.has(interventions.issue) ? interventions.issue :
    status === "interrupted" ? "restart" : status === "failed" ? issueCode(error ?? "") : undefined;
  return { ...(actions.length && { actions }), ...(issue && { issue }) };
}

const limit = 500;

/** Read only the compact proof. Older versions have no structured issue code,
 * so use the terminal event joined by receipt sequence, never message text. */
export function taskReliability(db: Database.Database): TaskReliabilityReport {
  const rows = db.prepare(`
    SELECT a.status,
      CASE WHEN json_valid(a.receipt_json) THEN json_extract(a.receipt_json, '$.interventions') END AS interventions,
      CASE WHEN a.status = 'failed' AND json_valid(e.event_json)
        THEN substr(json_extract(e.event_json, '$.error'), 1, 1200) END AS legacy
    FROM (SELECT task_id, receipt_seq, receipt_json, status FROM task_attempts
      WHERE status IN ('completed','failed','waiting_input','cancelled','interrupted')
      ORDER BY updated_at DESC, rowid DESC LIMIT ?) a
    LEFT JOIN task_events e ON e.seq = a.receipt_seq AND e.task_id = a.task_id
  `).all(limit) as { status: TaskOutcome; interventions: string | null; legacy: string | null }[];
  const report: TaskReliabilityReport = { limit, total: rows.length, completed: 0, failed: 0, waiting: 0,
    cancelled: 0, interrupted: 0, retried: 0, recovered: 0, issues: [] };
  const buckets = new Map<TaskIssueCode, TaskReliabilityReport["issues"][number]>();
  for (const { status, interventions, legacy } of rows) {
    if (status === "waiting_input") report.waiting++;
    else report[status]++;
    let stored: TaskInterventions | undefined;
    if (typeof interventions === "string" && interventions.startsWith("{")) {
      try { stored = JSON.parse(interventions); } catch { /* Ignore a malformed legacy projection. */ }
    }
    const { actions = [], issue } = compactInterventions(status, {
      actions: Array.isArray(stored?.actions) ? stored.actions : undefined, issue: stored?.issue
    }, legacy ?? "");
    if (actions.length) {
      report.retried++;
      if (status === "completed") report.recovered++;
    }
    for (const code of new Set(issue ? [...actions, issue] : actions)) {
      const row = buckets.get(code) ?? { code, affected: 0, retried: 0, recovered: 0, failed: 0, waiting: 0 };
      row.affected++;
      if (actions.includes(code)) {
        row.retried++;
        if (status === "completed") row.recovered++;
      }
      if (status === "failed") row.failed++;
      if (status === "waiting_input") row.waiting++;
      buckets.set(code, row);
    }
  }
  report.issues = [...buckets.values()].sort((a, b) => b.affected - a.affected || a.code.localeCompare(b.code));
  // A plan may have twelve completed workers and one malformed lead verdict.
  // Only the transition, not its bot reply or the workers, records that incident.
  if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='group_messages'").get()) {
    const reviews = { affected: 0, rechecked: 0, passed: 0, blocked: 0, invalid: 0 };
    const transitions = db.prepare(`
      SELECT json_extract(meta, '$.planSnapshot.state') AS state,
        json_extract(meta, '$.planSnapshot.continuation') AS continuation,
        json_extract(meta, '$.reviewCorrection.result') AS correction
      FROM group_messages
      WHERE sender='system' AND CASE WHEN json_valid(meta) THEN json_type(meta,'$.planSnapshot')='object' END
      ORDER BY id DESC LIMIT ?
    `).all(limit) as { state: string; continuation?: string; correction?: string }[];
    for (const row of transitions) {
      if (row.state === "paused" && row.continuation === "review") reviews.invalid++;
      else if (row.state === "completed" && row.correction === "PASS") reviews.passed++;
      else if (row.state === "paused" && row.correction === "BLOCKED") reviews.blocked++;
      else continue;
      reviews.affected++;
      if (row.correction === "PASS" || row.correction === "BLOCKED" || row.correction === "invalid") reviews.rechecked++;
    }
    if (reviews.affected) report.reviews = reviews;
  }
  return report;
}
