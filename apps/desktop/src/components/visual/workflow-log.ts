import type { NodeStep, TaskDetail } from "../../lib/workspace-types";
import type { WorkflowNotice } from "../../lib/workflow-state";
import type { VisualNodeItem } from "./agent-visual-model";
import type { WorkflowView } from "./workflow-view";

export interface LogEntry {
  nodeId?: string;
  at?: number;
  who: string;
  verb: string;
  label: string;
  state: "completed" | "failed" | "running" | "pending" | "paused" | "skipped";
  /** Step bookends that repeat a confirmed operation in the compact log. */
  redundant?: boolean;
}

const actions: Record<string, string> = {
  读取文件: "读取", 读取: "读取", 精准编辑: "修改", 写入文件: "写入", 浏览目录: "浏览",
  检索内容: "检索", 执行命令: "命令", 运行命令: "命令", 调用工具: "调用", 加载技能: "加载"
};

function toolLabel(label: string) {
  const pos = label.indexOf(" ");
  const verb = pos > 0 && actions[label.slice(0, pos)];
  return verb ? { verb, label: label.slice(pos + 1) } : { verb: "操作", label };
}

function toolRows(item: VisualNodeItem, steps: NodeStep[] | undefined, live: boolean) {
  return (steps ?? []).flatMap((step): LogEntry[] => {
    if (step.kind !== "tool") return [];
    const state = step.reported ? step.status : live && step.status === "running" ? "running" : "pending";
    return [{ who: item.agentName, nodeId: item.nodeId, at: step.endedAt ?? step.startedAt, state, ...toolLabel(step.label) }];
  });
}

function noticeRow(entry: WorkflowNotice, item?: VisualNodeItem): LogEntry {
  const v = entry.revision ? " · 指令 v" + (entry.revision + 1) : "";
  const label = item?.title ?? "工作流";
  const captions = {
    applied: ["修改", label + v + " 已生效"], queued: ["提交", label + v + " 等待采用"],
    missed: ["未采用", label + " 已结束，修改未执行"], retry: ["重试", label + v + " · 第 " + entry.attempt + " 次尝试"],
    skip: ["预设", "跳过「" + label + "」"], unskip: ["取消", "跳过「" + label + "」"],
    pause: ["暂停", "已暂停调度，已发出的操作会继续返回结果"],
    resume: ["继续", "继续执行剩余步骤"], finish: ["结束", "不再重试失败步骤"]
  };
  const [verb, text] = captions[entry.action];
  return { nodeId: entry.nodeId, who: "你", verb, at: entry.at, label: text,
    state: entry.action === "pause" ? "paused" : entry.action === "missed" ? "failed" :
      entry.action === "queued" ? "pending" : "completed" };
}

/** The activity surface contains public action summaries only. Never project
 * reasoning, command output, instruction bodies or raw model text here. */
export function workflowLog(view: WorkflowView, detail?: TaskDetail): LogEntry[] {
  const rows: LogEntry[] = [];
  const byId = new Map(view.nodes.map(item => [item.nodeId, item]));
  for (const item of view.nodes) {
    const { node, nodeId, status, agentName: who } = item;
    for (const run of node.previousRuns ?? []) {
      rows.push(...toolRows(item, run.steps, false));
      rows.push({ nodeId, who, at: run.completedAt, verb: "失败", state: "failed", label: run.failureSummary || item.title });
    }
    const actions = toolRows(item, node.steps, view.live && status === "running");
    if (node.startedAt) rows.push({ nodeId, who, at: node.startedAt, state: "pending", verb: "开始", label: item.title,
      redundant: actions.length > 0 });
    if (actions.length) rows.push(...actions);
    else for (const phase of node.phases) rows.push({ who, nodeId, state: "pending", ...toolLabel(phase) });
    if (status === "completed" || status === "failed") rows.push({
      nodeId, who, at: node.completedAt, state: node.skippedByUser ? "skipped" : status,
      redundant: status === "completed" && !node.skipped && actions.at(-1)?.state === "completed",
      verb: node.skipped ? "跳过" : status === "failed" ? "失败" : "完成",
      label: node.autoSkipped && !node.recoveredBy ? "已自动跳过 · " + (node.failureSummary || item.title) :
        node.skippedByUser ? item.title : node.failureSummary || item.title
    });
  }
  for (const entry of detail?.workflowLog ?? []) {
    if (entry.round === view.round) rows.push(noticeRow(entry, entry.nodeId ? byId.get(entry.nodeId) : undefined));
  }
  return rows.sort((a, b) => (a.at ?? 0) - (b.at ?? 0));
}
