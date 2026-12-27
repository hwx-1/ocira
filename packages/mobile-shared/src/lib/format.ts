import { currentBotReview } from "../tasks/bot-review";
import type { CloudModel, DaemonEvent, TaskStatus, TaskSummary } from "./types";

export type Tone = "neutral" | "green" | "red" | "amber" | "blue";

export function taskStatusLabel(status: TaskStatus): string {
  switch (status) {
    case "queued":
      return "排队中";
    case "running":
      return "执行中";
    case "completed":
      return "已完成";
    case "failed":
      return "失败";
    case "cancelled":
      return "已取消";
    case "waiting_input":
      return "等待回答";
    case "interrupted":
      return "已中断";
    default:
      return status;
  }
}

export function taskStatusTone(status: TaskStatus): Tone {
  switch (status) {
    case "running":
      return "blue";
    case "waiting_input":
    case "queued":
      return "amber";
    case "completed":
      return "green";
    case "failed":
      return "red";
    default:
      return "neutral";
  }
}

export function isTaskActive(status: TaskStatus): boolean {
  return status === "running" || status === "queued";
}

/** 运行中的任务可能实际阻塞在人工决策点；列表与详情共用这一展示状态。 */
export function taskAttentionLabel(
  task: Pick<TaskSummary, "id" | "status" | "botReview" | "archivedAt"> & { round?: number },
  approvals: Array<{ taskId: string; actionType: string }>
): string | null {
  const decision = currentBotReview(task)?.state;
  if (decision === "pending") return "待验收";
  if (decision === "returned") return "待补充";
  if (decision === "superseded") return "已过期";
  if (!isTaskActive(task.status)) return null;
  const pending = approvals.filter((approval) => approval.taskId === task.id);
  if (pending.some((approval) => approval.actionType === "plan.review")) return "待批准计划";
  if (pending.length > 0) return "待审批";
  return null;
}

function pad(value: number): string {
  return value < 10 ? `0${value}` : String(value);
}

export function formatTime(ts: number): string {
  if (!ts) return "";
  const date = new Date(ts);
  return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

export function formatRelativeTime(ts: number): string {
  if (!ts) return "";
  const diff = Date.now() - ts;
  if (diff < 60_000) return "刚刚";
  if (diff < 3600_000) return `${Math.floor(diff / 60_000)} 分钟前`;
  if (diff < 86400_000) return `${Math.floor(diff / 3600_000)} 小时前`;
  return formatTime(ts);
}

export function formatDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return "0 秒";
  const seconds = Math.round(ms / 1000);
  if (seconds < 60) return `${seconds} 秒`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes} 分 ${seconds % 60} 秒`;
  return `${Math.floor(minutes / 60)} 小时 ${minutes % 60} 分`;
}

export function basename(path: string): string {
  const parts = path.replace(/\/+$/, "").split("/");
  return parts[parts.length - 1] || path;
}

function formatPrice(value: number): string {
  return Number.isInteger(value) ? String(value) : value.toFixed(2);
}

export function modelPriceText(model: CloudModel): string {
  if (model.inputPer1k === 0 && model.outputPer1k === 0) return "免费";
  return `${formatPrice(model.inputPer1k)} / ${formatPrice(model.outputPer1k)} 点每千 token`;
}

const DAG_STATUS_LABEL: Record<string, string> = {
  pending: "待执行",
  ready: "就绪",
  running: "执行中",
  completed: "完成",
  failed: "失败",
  skipped: "跳过",
  awaiting_approval: "待审批"
};

const JOB_STATUS_LABEL: Record<string, string> = {
  running: "运行中",
  terminating: "结束中",
  completed: "已完成",
  failed: "失败",
  killed: "已终止",
  exited: "已退出",
  interrupted: "已中断"
};

const TASK_FINISHED_LABEL: Record<string, string> = {
  completed: "完成",
  failed: "失败",
  cancelled: "已取消"
};

/** 把 daemon.event 翻译成一行可读文案；返回 null 表示该事件不进时间线（如高频输出） */
export function describeEvent(event: DaemonEvent): string | null {
  const taskId = typeof event.taskId === "string" ? event.taskId : "";
  switch (event.type) {
    case "task.enqueued":
      return "任务已进入队列";
    case "task.queued":
      return `排队中，前方还有 ${Number(event.position ?? 0)} 个任务`;
    case "task.started":
      return "开始执行";
    case "task.model_selected":
      return `第 ${Number(event.round ?? 1)} 轮选用模型 ${String(event.modelName ?? "")}`;
    case "task.finished":
      if (event.status === "waiting_input") return "等待你的回答";
      return `任务结束：${TASK_FINISHED_LABEL[String(event.status ?? "")] ?? String(event.status ?? "")}`;
    case "task.follow_up":
      return `追加指令（第 ${Number(event.round ?? 0)} 轮）`;
    case "task.follow_up_queued":
      return `追问已排队，位置 ${Number(event.position ?? 0)}`;
    case "task.vision_analyzed":
      return "已完成附件图片分析";
    case "dag.plan_created": {
      const plan = event.plan as { nodes?: unknown[] } | undefined;
      const count = Array.isArray(plan?.nodes) ? plan.nodes.length : 0;
      return count > 0 ? `已生成执行计划（${count} 个节点）` : "已生成执行计划";
    }
    case "dag.node_update": {
      const title = String(event.title ?? event.nodeId ?? "");
      const status = DAG_STATUS_LABEL[String(event.status ?? "")] ?? String(event.status ?? "");
      return title ? `节点「${title}」：${status}` : `节点状态：${status}`;
    }
    case "plan.review_required":
      return "执行计划已生成，等待批准";
    case "plan.review_resolved":
      return event.approved ? "计划已批准，开始执行" : "计划已驳回，未执行修改";
    case "task.renamed":
      return null;
    case "task.plan_approval_changed":
      return event.required ? "后续轮次将先等待计划批准" : "已关闭执行前计划批准";
    case "task.follow_ups_changed":
      return null;
    case "approval.required":
      return `需要审批：${String(event.summary ?? "")}`;
    case "approval.resolved": {
      const verdict = event.approved ? "已允许" : "已拒绝";
      return event.auto ? `审批${verdict}（策略自动放行）` : `审批${verdict}`;
    }
    case "worktree.created":
      return `已创建隔离工作树 ${String(event.branch ?? "")}`;
    case "worktree.committed":
      return event.hasChanges
        ? `工作树已提交：${Number(event.changedFiles ?? 0)} 个文件变更`
        : "工作树无变更";
    case "worktree.applied":
      return `变更已应用到主工作区（${Number(event.changedFiles ?? 0)} 个文件）`;
    case "worktree.discarded":
      return `工作树已丢弃 ${String(event.branch ?? "")}`;
    case "job.started":
      return `后台命令启动：${String(event.command ?? "")}`;
    case "job.finished":
      return `后台命令结束：${JOB_STATUS_LABEL[String(event.status ?? "")] ?? String(event.status ?? "")}`;
    case "chat.delta":
    case "chat.done":
    case "chat.error":
      return event.type === "chat.error" ? `对话出错：${String(event.message ?? "")}` : null;
    case "pty.stdout":
    case "terminal.output":
    case "terminal.exit":
    case "models.updated":
    case "group.member_status":
      return null;
    default:
      return taskId ? null : null;
  }
}

export function eventTone(event: DaemonEvent): Tone {
  switch (event.type) {
    case "task.finished":
      return event.status === "completed" ? "green" : event.status === "failed" ? "red" : "neutral";
    case "task.started":
    case "task.model_selected":
    case "dag.node_update":
      return event.status === "failed" ? "red" : event.status === "completed" ? "green" : "blue";
    case "approval.required":
      return "amber";
    case "approval.resolved":
      return event.approved ? "green" : "red";
    case "job.finished":
      return event.status === "completed" ? "green" : event.status === "failed" ? "red" : "neutral";
    case "chat.error":
      return "red";
    default:
      return "neutral";
  }
}

export function jobStatusLabel(status: string): string {
  return JOB_STATUS_LABEL[status] ?? status;
}

/** 去掉 ANSI 转义序列与裸回车（终端镜像按纯文本渲染） */
export function stripAnsi(text: string): string {
  return text
    .replace(/\u001B\][^\u0007]*(?:\u0007|\u001B\\)/g, "")
    .replace(/\u001B\[[0-9;?]*[ -/]*[@-~]/g, "")
    .replace(/\u001B[@-Z\\-_]/g, "")
    .replace(/\r(?!\n)/g, "");
}

export function actionTypeLabel(actionType: string): string {
  switch (actionType) {
    case "pty.execCommand":
      return "执行命令";
    case "terminal.complete":
      return "复核 CLI 本轮结果";
    case "terminal.input":
      return "发送终端指令";
    case "fs.writeFile":
      return "写入文件";
    case "computer.screenshot":
      return "截屏";
    case "computer.click":
      return "鼠标点击";
    case "computer.type":
      return "键盘输入";
    case "computer.keys":
      return "组合键";
    case "computer.scroll":
      return "滚动";
    case "computer.session":
      return "实时桌面会话授权";
    default:
      return actionType;
  }
}
