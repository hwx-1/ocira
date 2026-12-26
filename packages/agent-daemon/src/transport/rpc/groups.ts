import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import type { GroupInfo, GroupMemberState } from "@myagent/protocol-sdk";
import { editGroupHandoff, readGroupHandoff } from "../../system/group-handoff.js";
import { daemonDb, type GroupRow, type TaskRow } from "../../db/sqlite.js";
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

  private groupView(row: GroupRow): GroupInfo {
    return {
      id: row.id,
      name: row.name,
      projectPath: row.project_path,
      isolation: row.isolation,
      groupSoul: row.group_soul ?? "",
      memberIds: daemonDb.listGroupMembers(row.id),
      createdAt: row.created_at,
      updatedAt: row.updated_at
    };
  }

  readonly routes: RpcRoutes = {
    "group.create": ({ params, reply }) => {
      const name = String(params.name || "").trim();
      if (!name) throw new Error("群聊名称不能为空");
      const projectPath = path.resolve(String(params.projectPath || "").trim());
      if (!fs.existsSync(projectPath) || !fs.statSync(projectPath).isDirectory()) throw new Error(`项目目录不存在: ${projectPath}`);
      const isolation = params.isolation === "local" ? "local" : "worktree";
      if (!daemonDb.listProjects().some((p) => p.path === projectPath)) {
        daemonDb.addProject(projectPath, path.basename(projectPath));
        this.services.events.broadcast({ type: "project.added", path: projectPath, name: path.basename(projectPath) });
      }
      const groupId = `grp_${randomUUID().slice(0, 8)}`;
      daemonDb.createGroup({ id: groupId, name: name.slice(0, 60), projectPath, isolation });
      for (const botId of Array.isArray(params.memberIds) ? params.memberIds.map(String) : []) {
        if (daemonDb.getBot(botId)) daemonDb.addGroupMember(groupId, botId);
      }
      this.services.events.emit({ type: "group.updated", groupId });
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
    "group.delete": ({ params, reply }) => {
      const groupId = String(params.groupId || "");
      for (const chat of this.services.chat.activeChats.values()) {
        if (daemonDb.getChatSession(chat.sessionId)?.groupId === groupId) chat.controller.abort();
      }
      const ok = daemonDb.deleteGroup(groupId);
      if (ok) modelPool.clearContextSummaries();
      if (ok) this.services.events.emit({ type: "group.updated", groupId });
      reply({ deleted: ok });
    },
    "group.list": ({ reply }) => {
      reply(daemonDb.listGroups().map((g) => this.groupView(g)));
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
    "group.soul.save": ({ params, reply }) => {
      const groupId = String(params.groupId || "");
      if (!daemonDb.getGroup(groupId)) throw new Error("群聊不存在");
      const content = normalizeGroupSoul(String(params.content ?? ""));
      daemonDb.updateGroupSoul(groupId, content);
      this.services.events.emit({ type: "group.updated", groupId });
      reply({ groupId, content });
    },
    "group.messages": ({ params, reply, notify, remote }) => {
      const groupId = String(params.groupId || "");
      if (!daemonDb.getGroup(groupId)) throw new Error("群聊不存在");
      const messages = daemonDb.getGroupMessages(groupId, Number(params.limit || 300));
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
      if (!remote && params.includeActiveReplies === true) this.services.discussion.replayActive(groupId, notify);
      reply({ groupId, messages });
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
    "group.members": ({ params, reply }) => {
      const groupId = String(params.groupId || "");
      if (!daemonDb.getGroup(groupId)) throw new Error("群聊不存在");
      const replies = daemonDb.latestGroupDiscussions(groupId);
      const members = daemonDb.listGroupMembers(groupId).map((botId) => {
        const task = daemonDb.latestGroupTask(groupId, botId);
        const last = replies.get(botId);
        if (last && (!task || (last.updatedAt > task.updatedAt &&
            !["running", "queued", "waiting_input"].includes(task.status)))) {
          return { botId, taskId: null, status: last.failed ? "failed" : "completed", updatedAt: last.updatedAt };
        }
        return { botId, taskId: task?.id ?? null, status: this.groupMemberStateOf(task), updatedAt: task?.updatedAt ?? 0 };
      });
      reply(members);
    }
  };
}
