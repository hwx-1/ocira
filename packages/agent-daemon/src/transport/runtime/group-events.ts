import type { GroupMemberState } from "@myagent/protocol-sdk";
import { daemonDb } from "../../db/sqlite.js";
import { TERMINAL_PROFILE_CHANGED } from "../tasks/approval-manager.js";
import type { DaemonRuntime } from "./daemon-runtime.js";

export class GroupEvents {
  constructor(private readonly services: Pick<DaemonRuntime, "events" | "groups">) {}

  /** 群聊派发的任务 -> 归属群、对话与机器人（任务事件聚合进群消息流的事实来源） */
  groupTasks = new Map<string, { groupId: string; threadId?: string | null; botId: string }>();
  groupTaskStartedNodes = new Map<string, Set<string>>();

  /**
   * 群聊进度同步：任务事件 → 群消息（持久化）+ 成员状态 pill（实时）。
   * 确定性状态机语义：只有关键状态跃迁落群消息，过程流（node running/pty 输出）不刷屏。
   */
  relayGroupEvent(taskId: string, event: Record<string, unknown>) {
    let gt = this.groupTasks.get(taskId);
    if (!gt) {
      const task = daemonDb.getTask(taskId);
      if (!task?.groupId || !task.botId) return;
      gt = { groupId: task.groupId, threadId: task.groupThreadId, botId: task.botId };
      this.groupTasks.set(taskId, gt);
    }
    const { groupId, threadId, botId } = gt;
    if (!daemonDb.getGroup(groupId)) {
      this.groupTasks.delete(taskId);
      return;
    }
    const post = (kind: "progress" | "result" | "approval", content: string, meta?: Record<string, unknown>) => {
      const message = daemonDb.appendGroupMessage({ groupId, threadId, sender: "bot", botId, kind, content, taskId, meta: meta ?? null });
      this.services.events.emit({ type: "group.message", groupId, threadId: message.threadId, message });
    };
    const setStatus = (status: GroupMemberState) => this.services.events.emit({ type: "group.member_status", groupId, threadId: threadId ?? undefined, botId, taskId, status });
    const type = String(event.type);
    if (type === "task.queued") {
      setStatus("queued");
      post("progress", "已进入执行队列，等待空闲槽位", { status: "queued" });
    } else if (type === "task.started") {
      setStatus("running");
      post("progress", "开始执行任务", { status: "running", kind: "task_started" });
    } else if (type === "dag.plan_created") {
      const plan = (event.plan ?? {}) as {
        goalSummary?: string;
        nodes?: Array<{ id?: string; title?: string; expertId?: string; dependsOn?: string[] }>;
      };
      const nodes = Array.isArray(plan.nodes) ? plan.nodes : [];
      const goalSummary = typeof plan.goalSummary === "string" ? plan.goalSummary : "";
      post("progress", `已生成执行计划（${nodes.length} 步）${goalSummary ? `：${goalSummary}` : ""}`, {
        status: "running",
        kind: "plan",
        goalSummary,
        steps: nodes.map((n) => ({
          id: String(n.id ?? ""),
          title: String(n.title ?? n.id ?? ""),
          expertId: typeof n.expertId === "string" ? n.expertId : undefined
        }))
      });
    } else if (type === "dag.node_update") {
      const nodeId = String(event.nodeId ?? "");
      const status = String(event.status ?? "");
      const title = typeof event.title === "string" && event.title ? event.title : nodeId;
      if (status === "running" && nodeId) {
        let started = this.groupTaskStartedNodes.get(taskId);
        if (!started) {
          started = new Set<string>();
          this.groupTaskStartedNodes.set(taskId, started);
        }
        if (!started.has(nodeId)) {
          started.add(nodeId);
          post("progress", `正在执行：${title}`, { status: "running", nodeId, nodeTitle: title });
        }
      } else if (status === "completed") {
        post("progress", `步骤完成：${title}`, { status, nodeId, nodeTitle: title });
      } else if (status === "failed") {
        const errChunk = typeof event.outputChunk === "string" ? event.outputChunk.trim().slice(0, 300) : "";
        post("progress", errChunk ? `步骤失败：${title}（${errChunk}）` : `步骤失败：${title}`, {
          status,
          nodeId,
          nodeTitle: title,
          ...(errChunk ? { error: errChunk } : {})
        });
      }
    } else if (type === "task.vision_analyzed") {
      post("progress", `已分析 ${Array.isArray(event.attachmentIds) ? event.attachmentIds.length : 0} 张图片附件，视觉产出并入上下文`, {
        status: "running"
      });
    } else if (type === "approval.required") {
      setStatus("awaiting_approval");
      post("approval", String(event.summary ?? "等待人工审批"), {
        approvalId: String(event.approvalId ?? ""),
        riskLevel: event.riskLevel as "medium" | "high",
        actionType: String(event.actionType ?? ""),
        command: (event.payload as { command?: string })?.command,
        filePath: (event.payload as { filePath?: string })?.filePath
      });
    } else if (type === "approval.resolved") {
      const approved = Boolean(event.approved);
      if (event.resolvedBy === TERMINAL_PROFILE_CHANGED) {
        post("progress", "终端权限已变化，旧命令未执行", { status: "running" });
      } else if (!approved && event.resolvedBy !== "cli-resumed") {
        post("progress", "审批已拒绝", { status: "failed" });
      }
      setStatus(this.services.groups.groupMemberStateOf(daemonDb.getTask(taskId)));
    } else if (type === "worktree.committed") {
      post("progress", `工作树变更已提交到分支 ${String(event.branch ?? "")}（${Number(event.changedFiles ?? 0)} 个文件）`, {
        changedFiles: Number(event.changedFiles ?? 0),
        branch: String(event.branch ?? "")
      });
    } else if (type === "ephemeral.agent_created") {
      post("progress", `临时子 Agent 已创建：${String(event.name ?? "子 Agent")}（${String(event.role ?? "worker")}）`, { status: "running" });
    } else if (type === "ephemeral.task_published") {
      post("progress", `子任务已发布到任务板：${String(event.title ?? "")}`, { status: "running" });
    } else if (type === "ephemeral.task_claimed") {
      post("progress", `${String(event.agentName ?? "子 Agent")} 认领了子任务 ${String(event.boardTaskId ?? "")}`, { status: "running" });
    } else if (type === "ephemeral.progress") {
      const percent = typeof event.percent === "number" ? `（${event.percent}%）` : "";
      post("progress", `${String(event.agentName ?? "子 Agent")} 汇报【${String(event.phase ?? "进展")}】${percent}：${String(event.summary ?? "")}`, {
        status: "running"
      });
    } else if (type === "ephemeral.task_finished") {
      const status = String(event.status ?? "failed");
      const summary = typeof event.outputSummary === "string" ? event.outputSummary : String(event.error ?? "");
      post("progress", `${String(event.agentName ?? "子 Agent")} 的子任务${status === "completed" ? "完成" : "未完成"}：${summary}`.trim(), {
        status: status === "completed" ? "completed" : "failed"
      });
    } else if (type === "ephemeral.swarm_destroyed") {
      post("progress", `临时 Agent 池已清理（${Number(event.destroyedCount ?? 0)} 个）：${String(event.reason ?? "")}`, { status: "running" });
    }
  }
}
