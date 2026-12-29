import path from "node:path";
import { defaultGroupThreadId, groupGrants, resolveGroupCoordinator, type GroupSendResult } from "@myagent/protocol-sdk";
import { daemonDb, groupProjectPaths, type GroupRow } from "../db/sqlite.js";
import type { DecisionGateRow } from "../db/groups/decisions.js";
import type { GroupMessageRow } from "../db/groups/messages.js";
import type { RemotePolicy } from "./remote-policy.js";

const unavailable = "群聊不存在或不在远程开放范围";
const readMethods = new Set(["group.list", "bot.list", "group.messages", "group.members", "group.gate.list"]);
const management = new Set(["group.create", "group.rename", "group.thread.create", "group.thread.list", "group.soul.get"]);
type Fields = Record<string, unknown>;

/** Both replay and live notifications use these allow-listed mobile views.
 * Never include local profile files, model configuration, receipts or raw tool metadata. */
export class RemoteGroups {
  readonly grants;
  constructor(private readonly policy: RemotePolicy) {
    this.grants = groupGrants(policy.scope);
  }

  get canManage() {
    return this.grants.send && this.policy.scope.allowGroupManagement === true;
  }

  private eligibleBot(id: string) {
    const bot = daemonDb.getBot(id);
    return !!bot?.enabled && !this.policy.workspaceDenial(bot.project_path);
  }

  private creationDenial(params: Fields) {
    const { projectPath, memberIds, name } = params;
    // The remote create command can neither register a path nor select local execution.
    if (Object.keys(params).some(key => !["name", "projectPath", "memberIds"].includes(key)) ||
        typeof name !== "string" || !name.trim() || name.length > 60 ||
        typeof projectPath !== "string" || projectPath.trim() !== projectPath ||
        !path.isAbsolute(projectPath) || path.resolve(projectPath) !== projectPath ||
        this.policy.workspaceDenial(projectPath) || !daemonDb.listProjects().some(p => p.path === projectPath) ||
        !Array.isArray(memberIds) || memberIds.length < 1 || memberIds.length > 50 ||
        new Set(memberIds).size !== memberIds.length ||
        !memberIds.every(id => typeof id === "string" && this.eligibleBot(id))) {
      return "请选择已开放的项目和可用的成员";
    }
    return null;
  }

  visible(group?: GroupRow) {
    if (!this.grants.read || !group || groupProjectPaths(group).some((p) => this.policy.workspaceDenial(p))) return false;
    return daemonDb.listGroupMembers(group.id).every(id => {
      const bot = daemonDb.getBot(id);
      return bot && (!bot.project_path || !this.policy.workspaceDenial(bot.project_path));
    });
  }

  private task(groupId: string, id: string | null) {
    return !id || (daemonDb.getTask(id)?.groupId === groupId && this.policy.taskId(id));
  }

  private member(groupId: string, id: string | null) {
    return !id || daemonDb.listGroupMembers(groupId).includes(id);
  }

  threadOf(taskId?: string | null) {
    const threadId = this.canManage && taskId && daemonDb.getTask(taskId)?.groupThreadId;
    return threadId ? { threadId } : {};
  }

  gate(groupId: string, row: DecisionGateRow) {
    if (row.groupId !== groupId || !this.task(groupId, row.taskId) || !this.member(groupId, row.botId)) return false;
    if (!row.boardTaskId) return true;
    const board = daemonDb.getGroupBoardTask(row.boardTaskId);
    return board?.groupId === groupId && this.task(groupId, board.taskId);
  }

  denial(method: string, params: Fields) {
    if (!this.grants.read) return "桌面端未开放远程群聊";
    if (management.has(method)) {
      if (!this.canManage) return "电脑未开放手机管理群聊";
      if (method === "group.create") return this.creationDenial(params);
    } else if (!readMethods.has(method) && method !== "group.send" && method !== "group.gate.resolve") return "远程未开放该群操作";
    if (method === "group.list" || method === "bot.list") return null;
    const groupId = String(params.groupId ?? "");
    if (!this.visible(daemonDb.getGroup(groupId))) return unavailable;
    if (params.threadId !== undefined && (!this.canManage || typeof params.threadId !== "string" ||
        !daemonDb.getGroupThread(groupId, params.threadId))) return unavailable;
    if (method === "group.send") {
      if (!this.grants.send) return "桌面端未开放群聊派发";
      if (typeof params.requestId !== "string" || !params.requestId ||
          (params.mode !== "chat" && params.mode !== "task") ||
          Object.keys(params).some(key => !["groupId", "requestId", "mode", "content", "threadId"].includes(key))) {
        return "远程群聊仅接受带请求编号的讨论或任务";
      }
    }
    if (method === "group.gate.resolve") {
      if (!this.grants.decide) return "桌面端未开放群聊决策";
      const gate = daemonDb.getDecisionGate(String(params.gateId ?? ""));
      if (!gate || !this.gate(groupId, gate)) return unavailable;
      if ((params.status !== "resolved" && params.status !== "rejected") ||
          (params.status === "resolved" && gate.options.length
            ? !gate.options.some(option => option.key === params.selectedOption)
            : params.selectedOption != null)) return "请核对决策状态和选项";
    }
    return null;
  }

  planSteps(groupId: string, sourceId: number) {
    if (!this.canManage) return [];
    return daemonDb.groupPlanSteps({ groupId, sourceId }).flatMap(row => {
      const botId = row.claimedByBotId ?? row.assigneeBotId;
      if (!this.task(groupId, row.taskId) || !this.member(groupId, botId)) return [];
      return [{ id: row.id, title: row.title, status: row.status, taskId: row.taskId, botId }];
    });
  }

  private summary(groupId: string) {
    const rows = daemonDb.getGroupMessages(groupId, 8, {});
    const last = this.messages(groupId, rows).reverse().find(m => m.content);
    const pending = daemonDb.listDecisionGates(groupId).some(g => g.status === "pending" && this.gate(groupId, g));
    const running = daemonDb.listGroupMembers(groupId).some(id => {
      const current = daemonDb.latestGroupTask(groupId, id);
      return current && ["running", "queued"].includes(current.status) && this.task(groupId, current.id);
    });
    return { pending, running, ...(last && { lastMessage: { id: last.id, botId: last.botId,
      content: last.content.replace(/\s+/g, " ").slice(0, 120), createdAt: last.createdAt } }) };
  }

  list(overview = false) {
    return daemonDb.listGroups().filter(group => this.visible(group)).map(group => {
      const members = group.memberIds.flatMap(id => daemonDb.getBot(id) ?? []);
      return {
        id: group.id, name: group.name, projectName: path.basename(group.project_path),
        isolation: group.isolation, memberIds: group.memberIds,
        ...(overview && this.summary(group.id)),
        coordinatorBotId: resolveGroupCoordinator(members, group.coordinator_id)?.id ?? null,
        createdAt: group.created_at, updatedAt: group.updated_at
      };
    });
  }

  bots(includeAvailable = false) {
    const members = new Set(this.list().flatMap(group => group.memberIds));
    return daemonDb.listBots().filter(bot => members.has(bot.id) || (includeAvailable && this.canManage && this.eligibleBot(bot.id)))
      .map(({ id, name, avatar, enabled }) => ({ id, name, avatar, enabled: !!enabled }));
  }

  message(groupId: string, row: GroupMessageRow) {
    if (row.groupId !== groupId || !this.task(groupId, row.taskId) || row.kind === "approval" || row.kind === "progress") return;
    const { id, sender, botId, kind, taskId, createdAt, meta } = row;
    const withdrawn = meta?.editState === "recalled" || meta?.editState === "superseded";
    const failed = sender === "system" && typeof meta?.error === "string";
    const content = withdrawn ? "" : failed ? "群成员回复失败，请在电脑上查看详情。" : row.content;
    return { id, groupId, sender, botId, kind, taskId, createdAt, content, meta: {
      revision: typeof meta?.revision === "number" ? meta.revision : 1,
      editState: withdrawn ? meta?.editState : "readonly",
      ...(kind === "result" && !withdrawn && !failed && typeof meta?.result === "string" && { result: meta.result })
    } };
  }

  messages(groupId: string, rows: GroupMessageRow[]) {
    return rows.flatMap(row => this.message(groupId, row) ?? []);
  }

  event(event: Fields): Fields | undefined {
    if (!this.grants.read) return;
    const type = event.type;
    if (type === "bot.updated") return this.bots().some(bot => bot.id === event.botId) ? { type } : undefined;
    const groupId = String(event.groupId ?? "");
    // Invalidation after a deletion carries no group identifier.
    if (type === "group.updated") return { type };
    if (this.canManage && type === "group.thread.updated") {
      if (this.visible(daemonDb.getGroup(groupId))) return { type, groupId };
      return;
    }
    if (type !== "group.message" && type !== "group.messagesChanged" && type !== "group.member_status" &&
        type !== "group.gate.updated") return;
    if (!this.visible(daemonDb.getGroup(groupId))) return;
    if (type === "group.message" && event.message) {
      const raw = event.message as GroupMessageRow;
      if (raw.threadId && raw.threadId !== defaultGroupThreadId(groupId)) {
        // Older clients only know the main thread. Never merge another conversation into it.
        return this.canManage && this.message(groupId, raw) ? { type: "group.thread.updated", groupId } : undefined;
      }
      const message = this.message(groupId, raw);
      if (message) return { type, groupId, message };
    }
    if (type === "group.messagesChanged" && Array.isArray(event.messages)) {
      const defaultId = defaultGroupThreadId(groupId);
      const scoped = (event.messages as GroupMessageRow[]).filter(m => !m.threadId || m.threadId === defaultId);
      if (!scoped.length) return this.canManage ? { type: "group.thread.updated", groupId } : undefined;
      return { type, groupId, messages: this.messages(groupId, scoped) };
    }
    if (type === "group.member_status" && typeof event.botId === "string" && this.member(groupId, event.botId) &&
        this.task(groupId, event.taskId as string | null)) {
      return { type, groupId, botId: event.botId, taskId: event.taskId, status: event.status, ...this.threadOf(event.taskId as string | null) };
    }
    if (type === "group.gate.updated" && event.gate) {
      const gate = daemonDb.getDecisionGate(String((event.gate as Fields).id));
      if (gate && this.gate(groupId, gate)) return { type, groupId, gate: { ...gate, ...this.threadOf(gate.taskId) } };
    }
    return;
  }
}

export function remoteGroupReceipt(result: GroupSendResult) {
  const { groupId, messageId, mode, intent, duplicated, dispatchUnknown } = result;
  return { groupId, messageId, mode, intent, duplicated, dispatchUnknown,
    dispatches: result.dispatches.map(({ botId, status, taskId }) => ({ botId, status, taskId })) };
}
