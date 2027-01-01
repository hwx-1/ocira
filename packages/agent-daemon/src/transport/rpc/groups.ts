import { planSnapshot } from "../../group-plan/state.js";
import { RemotePolicy } from "../../system/remote-policy.js";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { defaultGroupThreadId, resolveGroupCoordinator, type GroupInfo, type GroupMemberState } from "@myagent/protocol-sdk";
import { editGroupHandoff, readGroupHandoff } from "../../system/group-handoff.js";
import { daemonDb, groupProjectPaths, type GroupRow, type TaskRow } from "../../db/sqlite.js";
import { modelPool } from "../../model-pool/gateway.js";
import { normalizeGroupSoul } from "../../system/group-soul.js";
import { publicDiscussionError } from "../runtime/group-reply-draft.js";
import type { DaemonRuntime } from "../runtime/daemon-runtime.js";
import { routeGroup, type RpcRoutes } from "./context.js";

export class GroupRpc {
  constructor(private readonly services: Pick<DaemonRuntime, "autoDispatch" | "bots" | "chat" | "discussion" | "events" | "tasks">) {}

  /** 成员状态事实来源：最近一次群派发任务的状态 + 挂起审批 */
  groupMemberStateOf(task: TaskRow | undefined): GroupMemberState {
    if (!task) return "idle";
    if (task.status === "running" || task.status === "queued") {
      const pending = this.services.tasks.approvals.hasPending(task.id);
      return pending ? "awaiting_approval" : task.status;
    }
    return task.status;
  }

  private normalizeGroupProjects(params: Record<string, unknown>): string[] {
    const rawList: string[] = [];
    if (Array.isArray(params.projectPaths)) {
      for (const item of params.projectPaths) {
        if (typeof item === "string" && item.trim()) rawList.push(item.trim());
      }
    }
    if (typeof params.projectPath === "string" && params.projectPath.trim()) {
      const primary = params.projectPath.trim();
      if (!rawList.includes(primary)) rawList.unshift(primary);
    }
    if (rawList.length === 0) throw new Error("请至少选择一个关联项目");
    const resolved: string[] = [];
    const seen = new Set<string>();
    for (const raw of rawList) {
      const dir = path.resolve(raw);
      if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) {
        throw new Error(`项目目录不存在或不是文件夹: ${dir}`);
      }
      if (!seen.has(dir)) {
        seen.add(dir);
        resolved.push(dir);
      }
    }
    const existing = new Set(daemonDb.listProjects().map((p) => p.path));
    for (const dir of resolved) {
      if (!existing.has(dir)) {
        const name = path.basename(dir) || dir;
        daemonDb.addProject(dir, name);
        existing.add(dir);
        this.services.events.broadcast({ type: "project.added", path: dir, name });
      }
    }
    return resolved;
  }

  private groupView(row: GroupRow): GroupInfo {
    const memberIds = daemonDb.listGroupMembers(row.id);
    const members = memberIds.flatMap(id => daemonDb.getBot(id) ?? []);
    const projectPaths = groupProjectPaths(row);
    const defaultThreadId = defaultGroupThreadId(row.id);
    const threads = daemonDb.listGroupThreads(row.id);
    return {
      coordinatorSetting: row.coordinator_id ?? null,
      coordinatorBotId: resolveGroupCoordinator(members, row.coordinator_id)?.id ?? null,
      id: row.id,
      name: row.name,
      projectPath: projectPaths[0] ?? row.project_path,
      projectPaths,
      isolation: row.isolation,
      groupSoul: row.group_soul ?? "",
      memberIds,
      defaultThreadId,
      threads,
      createdAt: row.created_at,
      updatedAt: row.updated_at
    };
  }

  readonly routes: RpcRoutes = {
    "group.create": ({ params, reply, remote }) => {
      const name = String(params.name || "").trim();
      if (!name) throw new Error("群聊名称不能为空");
      const projectPaths = this.normalizeGroupProjects(params);
      const projectPath = projectPaths[0]!;
      const isolation = remote ? "worktree" : params.isolation === "worktree" ? "worktree" : "local";
      const lead = z.string().max(128).nullish().parse(params.coordinatorBotId);
      if (lead && (!Array.isArray(params.memberIds) || !params.memberIds.includes(lead) || !daemonDb.getBot(lead))) {
        throw new Error("总控必须是本群成员");
      }
      const groupId = `grp_${randomUUID().slice(0, 8)}`;
      daemonDb.createGroup({ id: groupId, name: name.slice(0, 60), projectPath, projectPaths, isolation });
      for (const botId of Array.isArray(params.memberIds) ? params.memberIds.map(String) : []) {
        if (daemonDb.getBot(botId)) daemonDb.addGroupMember(groupId, botId);
      }
      if (lead != null) daemonDb.setGroupCoordinator(groupId, lead);
      this.services.events.emit({ type: "group.updated", groupId });
      if (remote) return reply({ id: groupId });
      reply(this.groupView(daemonDb.getGroup(groupId)!));
    },
    "group.rename": ({ params, reply }) => {
      const groupId = String(params.groupId || "");
      const name = String(params.name || "").trim();
      if (!name) throw new Error("群聊名称不能为空");
      if (!daemonDb.renameGroup(groupId, name.slice(0, 60))) throw new Error("群聊不存在");
      this.services.events.emit({ type: "group.updated", groupId });
      reply({ renamed: true });
    },
    "group.updateProjects": ({ params, reply }) => {
      const groupId = String(params.groupId || "");
      const existing = daemonDb.getGroup(groupId);
      if (!existing) throw new Error("群聊不存在");
      const projectPaths = this.normalizeGroupProjects(params);
      const projectPath = projectPaths[0]!;
      if (!daemonDb.updateGroupProjects(groupId, projectPath, projectPaths)) throw new Error("群聊不存在");
      this.services.events.emit({ type: "group.updated", groupId });
      reply(this.groupView(daemonDb.getGroup(groupId)!));
    },
    "group.updateIsolation": ({ params, reply, remote }) => {
      if (remote) throw new Error("仅本机桌面端可以修改群执行位置");
      const groupId = String(params.groupId || "");
      const existing = daemonDb.getGroup(groupId);
      if (!existing) throw new Error("群聊不存在");
      const isolation = params.isolation === "worktree" ? "worktree" : params.isolation === "local" ? "local" : null;
      if (!isolation) throw new Error("执行位置仅支持 local 或 worktree");
      if (!daemonDb.updateGroupIsolation(groupId, isolation)) throw new Error("群聊不存在");
      this.services.events.emit({ type: "group.updated", groupId });
      reply(this.groupView(daemonDb.getGroup(groupId)!));
    },
    "group.delete": ({ params, reply }) => {
      const groupId = String(params.groupId || "");
      for (const chat of this.services.chat.activeChats.values()) {
        if (daemonDb.getChatSession(chat.sessionId)?.groupId === groupId) chat.controller.abort();
      }
      this.services.autoDispatch.coordinator.forget(groupId);
      const ok = daemonDb.deleteGroup(groupId);
      if (ok) modelPool.clearContextSummaries();
      if (ok) this.services.events.emit({ type: "group.updated", groupId });
      reply({ deleted: ok });
    },
    "group.list": ({ params, remote, reply }) => {
      if (remote) return reply(new RemotePolicy().groups.list(params?.overview === true));
      reply(daemonDb.listGroups().map((g) => this.groupView(g)));
    },
    "group.thread.list": ({ params, reply, remote }) => {
      const groupId = String(params.groupId || "");
      if (!daemonDb.getGroup(groupId)) throw new Error("群聊不存在");
      const threads = daemonDb.listGroupThreads(groupId);
      // Desktop previews may include non-public task text.
      reply(remote ? threads.map(({ id, title, isDefault, updatedAt }) => ({ id, title, isDefault, updatedAt })) : threads);
    },
    "group.thread.create": ({ params, reply }) => {
      const groupId = String(params.groupId || "");
      if (!daemonDb.getGroup(groupId)) throw new Error("群聊不存在");
      const title = typeof params.title === "string" ? params.title.trim().slice(0, 60) : undefined;
      const threadId = `gth_${randomUUID().slice(0, 8)}`;
      const thread = daemonDb.createGroupThread({ id: threadId, groupId, title });
      this.services.events.emit({ type: "group.thread.updated", groupId, threadId: thread.id });
      reply(thread);
    },
    "group.thread.rename": ({ params, reply }) => {
      const groupId = String(params.groupId || "");
      const threadId = String(params.threadId || "");
      const title = String(params.title || "").trim();
      if (!daemonDb.getGroup(groupId)) throw new Error("群聊不存在");
      const thread = daemonDb.renameGroupThread(groupId, threadId, title);
      if (!thread) throw new Error("群对话不存在");
      this.services.events.emit({ type: "group.thread.updated", groupId, threadId: thread.id });
      reply({ renamed: true, thread });
    },
    "group.thread.delete": ({ params, reply }) => {
      const groupId = String(params.groupId || "");
      const threadId = String(params.threadId || "");
      if (!daemonDb.getGroup(groupId)) throw new Error("群聊不存在");
      this.services.autoDispatch.coordinator.forget(groupId, threadId);
      const deleted = daemonDb.deleteGroupThread(groupId, threadId);
      if (deleted) {
        modelPool.clearContextSummaries();
        this.services.events.emit({ type: "group.thread.updated", groupId, threadId });
      }
      reply({ deleted });
    },
    "group.addMember": ({ params, reply }) => {
      const groupId = String(params.groupId || "");
      const botId = String(params.botId || "");
      if (!daemonDb.getGroup(groupId)) throw new Error("群聊不存在");
      if (!daemonDb.getBot(botId)) throw new Error("机器人不存在");
      const added = daemonDb.addGroupMember(groupId, botId);
      if (added) {
        this.services.events.emit({ type: "group.updated", groupId });
        // 新成员入群：任务板上仍有待认领任务时补一次自动派发
        this.services.autoDispatch.scheduleBoardAutoDispatch(groupId, "group_member_added");
      }
      reply({ added });
    },
    "group.removeMember": ({ params, reply }) => {
      const groupId = String(params.groupId || "");
      const removed = daemonDb.removeGroupMember(groupId, String(params.botId || ""));
      if (removed) this.services.events.emit({ type: "group.updated", groupId });
      reply({ removed });
    },
    ...routeGroup(["group.handoff.read", "group.handoff.edit"], ({ method, params, stdio, remote, reply }) => {
      if (!stdio || remote) {
        throw new Error("群交接仅允许在本机桌面端管理");
      }
      const result = method === "group.handoff.read"
        ? readGroupHandoff(z.string().min(1).max(128).parse(params.groupId))
        : editGroupHandoff(params);
      reply(result);
    }),
    "group.soul.get": ({ params, reply }) => {
      const groupId = String(params.groupId || "");
      const group = daemonDb.getGroup(groupId);
      if (!group) throw new Error("群聊不存在");
      reply({ groupId, content: group.group_soul ?? "" });
    },
    "group.soul.save": ({ params, reply, clientOwner }) => {
      const groupId = String(params.groupId || "");
      if (!daemonDb.getGroup(groupId)) throw new Error("群聊不存在");
      const content = normalizeGroupSoul(String(params.content ?? ""));
      if (params.coordinatorBotId !== undefined) {
        if (!clientOwner()) throw new Error("仅本机桌面端可以指定总控");
        const lead = z.string().max(128).nullable().parse(params.coordinatorBotId);
        daemonDb.setGroupCoordinator(groupId, lead);
      }
      daemonDb.updateGroupSoul(groupId, content);
      this.services.events.emit({ type: "group.updated", groupId });
      reply({ groupId, content });
    },
    "group.messages": ({ params, reply, notify, remote, clientOwner }) => {
      const groupId = String(params.groupId || "");
      if (!daemonDb.getGroup(groupId)) throw new Error("群聊不存在");
      const threadId = daemonDb.resolveGroupThreadId(groupId, typeof params.threadId === "string" ? params.threadId : undefined);
      const limit = Number(params.limit || 300);
      const messages = daemonDb.getGroupMessages(groupId, remote ? Math.max(1, Math.min(300, limit || 200)) : limit, { owner: clientOwner() }, threadId);
      if (remote) {
        const access = new RemotePolicy().groups;
        const plan = access.canManage ? daemonDb.currentGroupPlan(groupId, threadId) : undefined;
        return reply({ groupId, messages: access.messages(groupId, messages),
          ...(access.canManage && { threadId, planState: plan?.state ?? null,
            steps: plan ? access.planSteps(groupId, plan.sourceId) : [] }) });
      }
      // Older engines saved SDK payloads and raw thinking. Sanitize replay
      // without mutating the database or projecting unrelated task failures.
      for (const m of messages) {
        if (m.kind !== "text" || m.meta?.mode !== "chat") continue;
        if (m.meta.thinking) m.meta.thinking = "推理";
        if (m.sender === "system" && typeof m.meta.error === "string") {
          const error = publicDiscussionError(m.meta.error);
          if (error !== m.meta.error) {
            m.content = error;
            m.meta.error = error;
          }
        }
      }
      if (!remote && params.includeActiveReplies === true) this.services.discussion.replayActive(groupId, notify, threadId);
      const plan = daemonDb.currentGroupPlan(groupId, threadId);
      reply({ groupId, threadId, messages, ...(plan && { plan: planSnapshot(plan) }) });
    },
    "group.botChat.open": ({ params, reply }) => {
      const groupId = String(params.groupId || "");
      const botId = String(params.botId || "");
      const group = daemonDb.getGroup(groupId);
      if (!group || !daemonDb.listGroupMembers(groupId).includes(botId)) {
        throw new Error("该 Bot 不在这个群聊中");
      }
      const bot = this.services.bots.requireBot(botId);
      const sessionId = daemonDb.getOrCreateGroupBotChat(groupId, bot.id, `${group.name} · ${bot.name}`, `cs_${randomUUID()}`);
      reply({ sessionId });
    },
    "group.members": ({ params, remote, reply }) => {
      const groupId = String(params.groupId || "");
      if (!daemonDb.getGroup(groupId)) throw new Error("群聊不存在");
      const policy = remote ? new RemotePolicy() : undefined;
      const replies = daemonDb.latestGroupDiscussions(groupId);
      const members = daemonDb.listGroupMembers(groupId).map((botId) => {
        const latest = daemonDb.latestGroupTask(groupId, botId);
        const task = policy && latest && policy.taskDenial(latest) ? undefined : latest;
        const last = replies.get(botId);
        if (last && (!task || (last.updatedAt > task.updatedAt &&
            !["running", "queued", "waiting_input"].includes(task.status)))) {
          return { botId, taskId: null, status: last.failed ? "failed" : "completed", updatedAt: last.updatedAt,
            ...((!remote || policy?.groups.canManage) && last.threadId && { threadId: last.threadId }) };
        }
        return { botId, taskId: task?.id ?? null, status: this.groupMemberStateOf(task), updatedAt: task?.updatedAt ?? 0,
          ...((!remote || policy?.groups.canManage) && task?.groupThreadId && { threadId: task.groupThreadId }) };
      });
      reply(members);
    }
  };
}
