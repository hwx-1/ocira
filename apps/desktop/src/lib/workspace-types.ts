/**
 * 桌面端工作台视图模型：任务列表 / 任务时间线 / 审批。
 * 仅做展示态聚合，不含业务逻辑（核壳分离基线），全部事实来自 Daemon 事件。
 */
import type { DagExecutionPlan, DagNodeStatus, ExpertConfig, LogicalModel, TaskModelChoice, TaskModelOption } from "@myagent/protocol-sdk";

export interface TaskSummary {
  id: string;
  prompt: string;
  workspacePath: string;
  /** 附加根：各自独立 Git 仓库，直接访问原目录、无工作树隔离；缺省 = 单根 */
  extraRoots?: string[];
  status: "queued" | "running" | "completed" | "failed" | "cancelled" | "interrupted";
  createdAt: number;
  updatedAt: number;
  isolation?: "local" | "worktree";
  worktreePath?: string | null;
  branchName?: string | null;
  baseRef?: string | null;
  worktreeState?: "active" | "applied" | "discarded" | null;
  round?: number;
  attachmentIds?: string[];
  modelChoice?: TaskModelChoice;
  modelName?: string;
  modelSource?: TaskModelOption["source"];
}

export interface ApprovalItem {
  approvalId: string;
  taskId: string;
  riskLevel?: "medium" | "high";
  actionType: string;
  summary: string;
  payload: {
    command?: string;
    filePath?: string;
    unifiedDiff?: string;
    rootPath?: string;
    rootName?: string;
    plan?: DagExecutionPlan;
    round?: number;
    frontApp?: string;
    x?: number;
    y?: number;
    text?: string;
    keys?: string;
    direction?: "up" | "down";
    amount?: number;
    reason?: string;
    source?: "agent" | "remote";
  };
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
  | { kind: "approval"; approval: ApprovalItem; resolved?: boolean; approved?: boolean; feedback?: string }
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

/** 将单条 Daemon 事件归并进任务详情（回放与实时共用同一 reducer，按 seq 去重） */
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
      const node: NodeState = {
        nodeId,
        title: typeof ev.title === "string" && ev.title ? ev.title : prev?.title ?? nodeId,
        expertId: String(ev.expertId ?? prev?.expertId ?? ""),
        status: ev.status as DagNodeStatus,
        output: (prev?.output ?? "") + (typeof ev.outputChunk === "string" ? ev.outputChunk : "")
      };
      next.nodes[nodeId] = node;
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
      const idx = next.items.findIndex(
        (it) => it.kind === "approval" && it.approval.approvalId === ev.approvalId
      );
      if (idx >= 0) {
        const item = next.items[idx] as Extract<TimelineItem, { kind: "approval" }>;
        next.items[idx] = {
          ...item,
          resolved: true,
          approved: Boolean(ev.approved),
          ...(typeof ev.feedback === "string" ? { feedback: ev.feedback } : {})
        };
      }
      break;
    }
    case "job.started": {
      next.items.push({
        kind: "job",
        jobId: String(ev.jobId),
        command: String(ev.command ?? ""),
        status: "running",
        exitCode: null
      });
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
        next.worktree = {
          ...next.worktree,
          changedFiles: Number(ev.changedFiles ?? 0),
          hasChanges: Boolean(ev.hasChanges)
        };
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
      next.items.push({
        kind: "worktree",
        action: "applied",
        branch: String(ev.branch ?? ""),
        changedFiles: Number(ev.changedFiles ?? 0)
      });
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

/** 引擎提议的文件改动（fs.writeFile 审批）：编辑器内联审阅用 */
export interface FileProposal {
  approvalId: string;
  taskId: string;
  /** 任务工作区根（绝对路径） */
  root: string;
  /** 相对工作区路径，用于展示 */
  relPath: string;
  /** 已与工作区根拼接的绝对路径，编辑器据此读写 */
  filePath: string;
  summary: string;
  unifiedDiff: string;
  createdAt?: number;
}

/** POSIX / Windows 双兼容路径拼接 */
export function joinPath(dir: string, name: string): string {
  const sep = dir.includes("\\") ? "\\" : "/";
  return `${dir.replace(/[/\\]+$/, "")}${sep}${name.replace(/^[/\\]+/, "")}`;
}

/** 绝对路径判定（POSIX / 盘符 / UNC 均视为绝对） */
export function isAbsolutePath(path: string): boolean {
  return /^([A-Za-z]:[\\/]|[\\/])/.test(path);
}

export type { ExpertConfig, LogicalModel };

/** 大数字缩写：1286400 → 128.6万 / 412300 → 41.2万 / 980 → 980 */
export function formatCount(n: number): string {
  if (n >= 100_000_000) return `${(n / 100_000_000).toFixed(1)}亿`;
  if (n >= 10_000) return `${(n / 10_000).toFixed(1)}万`;
  return String(Math.round(n));
}

export type {
  ProjectInfo,
  AttachmentInfo,
  PluginInfo,
  ChatSessionInfo,
  ChatMessageView,
  MemoryEntry,
  BotInfo,
  BotAutomation,
  BotRun,
  BotFileView,
  BotWebhookStatus,
  BotWebhookSecret,
  BotEventFilterRule,
  GroupInfo,
  GroupMessageView,
  GroupMemberStatus,
  GroupMemberState,
  WorkerInfo,
  WorkerState,
  WorkerInstruction,
  WorkerTranscriptItem,
  WorkerReadResult,
  WorkerWaitResult,
  WorkerAuditEntry,
  MailboxMessage,
  RunInfo,
  RunStatus,
  RunTaskInfo,
  RunTaskStatus,
  RunDetail,
  FsEntry,
  FsReadResult,
  AccountOverview
} from "@myagent/protocol-sdk";
