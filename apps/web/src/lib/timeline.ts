/**
 * 工作台任务时间线：把 Daemon 事件归并成可渲染的视图模型（纯展示态，不含业务逻辑）。
 * 回放（task.events 按 seq 续传）与实时广播共用同一 reducer，按 seq 幂等去重。
 */
import type { DagExecutionPlan, DagNodeStatus } from "@myagent/protocol-sdk";

/** task.list 返回行（daemon 侧 tasks 表别名后的形状） */
export interface TaskRow {
  id: string;
  prompt: string;
  workspacePath: string;
  status: "queued" | "running" | "completed" | "failed" | "cancelled" | "interrupted";
  isolation?: "local" | "worktree";
  worktreePath?: string | null;
  branchName?: string | null;
  baseRef?: string | null;
  worktreeState?: "active" | "applied" | "discarded" | null;
  round?: number;
  priority?: number;
  claimedBy?: string | null;
  parentTaskId?: string | null;
  claimMode?: "auto" | "manual";
  expertId?: string | null;
  groupId?: string | null;
  botId?: string | null;
  attachmentIds?: string[];
  createdAt: number;
  updatedAt: number;
}

export interface ApprovalItem {
  approvalId: string;
  taskId: string;
  riskLevel?: "medium" | "high";
  actionType: string;
  summary: string;
  payload: { command?: string; filePath?: string; unifiedDiff?: string };
  createdAt?: number;
}

export interface NodeState {
  nodeId: string;
  title: string;
  expertId: string;
  status: DagNodeStatus;
  output: string;
}

export type TimelineItem =
  | { kind: "plan"; plan: DagExecutionPlan }
  | { kind: "node"; nodeId: string }
  | { kind: "terminal"; id: string; text: string }
  | { kind: "approval"; approval: ApprovalItem; resolved?: boolean; approved?: boolean }
  | { kind: "job"; jobId: string; command: string; status: string; exitCode: number | null }
  | { kind: "follow_up"; prompt: string; round: number }
  | { kind: "vision"; summary: string; attachmentIds: string[] }
  | {
      kind: "worktree";
      action: "created" | "committed" | "applied" | "discarded";
      branch: string;
      worktreePath?: string;
      baseRef?: string;
      changedFiles?: number;
      hasChanges?: boolean;
    }
  | { kind: "finished"; status: "completed" | "failed" | "cancelled" };

export interface WorktreeView {
  branch: string;
  worktreePath: string;
  baseRef: string;
  state: "active" | "applied" | "discarded";
  changedFiles?: number;
  hasChanges?: boolean;
}

export interface TaskDetail {
  items: TimelineItem[];
  nodes: Record<string, NodeState>;
  lastSeq: number;
  loaded: boolean;
  finished?: "completed" | "failed" | "cancelled";
  worktree?: WorktreeView;
}

export function emptyDetail(loaded = false): TaskDetail {
  return { items: [], nodes: {}, lastSeq: 0, loaded };
}

let terminalSeq = 0;

export function applyTaskEvent(detail: TaskDetail, ev: Record<string, unknown>): TaskDetail {
  const seq = typeof ev.seq === "number" ? ev.seq : undefined;
  if (seq !== undefined && seq <= detail.lastSeq) return detail;

  const next: TaskDetail = {
    ...detail,
    items: detail.items.slice(),
    nodes: { ...detail.nodes },
    lastSeq: seq !== undefined ? seq : detail.lastSeq
  };

  switch (ev.type) {
    case "dag.plan_created": {
      const plan = ev.plan as DagExecutionPlan;
      next.items.push({ kind: "plan", plan });
      for (const n of plan.nodes) {
        next.nodes[n.id] = { nodeId: n.id, title: n.title, expertId: n.expertId, status: "pending", output: "" };
        next.items.push({ kind: "node", nodeId: n.id });
      }
      break;
    }
    case "dag.node_update": {
      const nodeId = String(ev.nodeId);
      const prev = next.nodes[nodeId];
      next.nodes[nodeId] = {
        nodeId,
        title: typeof ev.title === "string" && ev.title ? ev.title : prev?.title ?? nodeId,
        expertId: String(ev.expertId ?? prev?.expertId ?? ""),
        status: ev.status as DagNodeStatus,
        output: (prev?.output ?? "") + (typeof ev.outputChunk === "string" ? ev.outputChunk : "")
      };
      if (!prev) next.items.push({ kind: "node", nodeId });
      break;
    }
    case "pty.stdout": {
      const chunk = String(ev.chunk ?? "");
      const last = next.items[next.items.length - 1];
      if (last && last.kind === "terminal") {
        next.items[next.items.length - 1] = { ...last, text: last.text + chunk };
      } else {
        next.items.push({ kind: "terminal", id: `term_${++terminalSeq}`, text: chunk });
      }
      break;
    }
    case "approval.required": {
      next.items.push({
        kind: "approval",
        approval: {
          approvalId: String(ev.approvalId),
          taskId: String(ev.taskId),
          riskLevel: ev.riskLevel as ApprovalItem["riskLevel"],
          actionType: String(ev.actionType),
          summary: String(ev.summary ?? ""),
          payload: (ev.payload ?? {}) as ApprovalItem["payload"]
        }
      });
      break;
    }
    case "approval.resolved": {
      const idx = next.items.findIndex((it) => it.kind === "approval" && it.approval.approvalId === ev.approvalId);
      if (idx >= 0) {
        const item = next.items[idx] as Extract<TimelineItem, { kind: "approval" }>;
        next.items[idx] = { ...item, resolved: true, approved: Boolean(ev.approved) };
      }
      break;
    }
    case "job.started": {
      next.items.push({ kind: "job", jobId: String(ev.jobId), command: String(ev.command ?? ""), status: "running", exitCode: null });
      break;
    }
    case "job.finished": {
      const idx = next.items.findIndex((it) => it.kind === "job" && it.jobId === ev.jobId);
      if (idx >= 0) {
        const item = next.items[idx] as Extract<TimelineItem, { kind: "job" }>;
        next.items[idx] = { ...item, status: String(ev.status), exitCode: (ev.exitCode as number | null) ?? null };
      }
      break;
    }
    case "task.follow_up": {
      next.items.push({ kind: "follow_up", prompt: String(ev.prompt ?? ""), round: Number(ev.round ?? 1) });
      next.finished = undefined;
      break;
    }
    case "task.vision_analyzed": {
      next.items.push({
        kind: "vision",
        summary: String(ev.summary ?? ""),
        attachmentIds: Array.isArray(ev.attachmentIds) ? ev.attachmentIds.map(String) : []
      });
      break;
    }
    case "worktree.created": {
      next.worktree = {
        branch: String(ev.branch ?? ""),
        worktreePath: String(ev.worktreePath ?? ""),
        baseRef: String(ev.baseRef ?? ""),
        state: "active"
      };
      next.items.push({
        kind: "worktree",
        action: "created",
        branch: String(ev.branch ?? ""),
        worktreePath: String(ev.worktreePath ?? ""),
        baseRef: String(ev.baseRef ?? "")
      });
      break;
    }
    case "worktree.committed": {
      if (next.worktree) {
        next.worktree = { ...next.worktree, changedFiles: Number(ev.changedFiles ?? 0), hasChanges: Boolean(ev.hasChanges) };
      }
      next.items.push({
        kind: "worktree",
        action: "committed",
        branch: String(ev.branch ?? ""),
        changedFiles: Number(ev.changedFiles ?? 0),
        hasChanges: Boolean(ev.hasChanges)
      });
      break;
    }
    case "worktree.applied": {
      if (next.worktree) next.worktree = { ...next.worktree, state: "applied" };
      next.items.push({ kind: "worktree", action: "applied", branch: String(ev.branch ?? ""), changedFiles: Number(ev.changedFiles ?? 0) });
      break;
    }
    case "worktree.discarded": {
      if (next.worktree) next.worktree = { ...next.worktree, state: "discarded" };
      next.items.push({ kind: "worktree", action: "discarded", branch: String(ev.branch ?? "") });
      break;
    }
    case "task.finished": {
      const status = ev.status === "completed" ? "completed" : ev.status === "cancelled" ? "cancelled" : "failed";
      next.finished = status;
      next.items.push({ kind: "finished", status });
      break;
    }
    default:
      return detail;
  }
  return next;
}

/** 相对时间：刚刚 / 5m / 3h / 2d / 11/30 */
export function relativeTime(ts: number): string {
  const diff = Date.now() - ts;
  if (diff < 60_000) return "刚刚";
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)}m`;
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)}h`;
  if (diff < 7 * 86_400_000) return `${Math.floor(diff / 86_400_000)}d`;
  const d = new Date(ts);
  return `${d.getMonth() + 1}/${d.getDate()}`;
}

export function baseName(path: string): string {
  const parts = path.replace(/[\\/]+$/, "").split(/[\\/]/);
  return parts[parts.length - 1] || path;
}

export function formatBytes(n: number): string {
  if (n >= 1024 * 1024) return `${(n / 1024 / 1024).toFixed(1)}MB`;
  if (n >= 1024) return `${(n / 1024).toFixed(1)}k`;
  return `${n}b`;
}
