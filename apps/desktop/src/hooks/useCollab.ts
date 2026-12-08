import { useCallback, useEffect, useRef, useState } from "react";
import { daemonRpc } from "../lib/daemon-rpc";
import type { BotInfo, GroupInfo, GroupMemberStatus, GroupMessageView } from "../lib/workspace-types";

/**
 * 群聊协作数据源：自定义机器人 + 群聊房间 + 群消息流 + 成员实时状态。
 * 群消息由 daemon 持久化并经 group.message 事件推送；成员状态 pill 走 group.member_status。
 */
export function useCollab(enabled: boolean) {
  const [bots, setBots] = useState<BotInfo[]>([]);
  const [groups, setGroups] = useState<GroupInfo[]>([]);
  const [messages, setMessages] = useState<Record<string, GroupMessageView[]>>({});
  const [statuses, setStatuses] = useState<Record<string, GroupMemberStatus[]>>({});
  const loadedRef = useRef<Set<string>>(new Set());

  const refreshBots = useCallback(async () => {
    setBots(await daemonRpc.request<BotInfo[]>("bot.list"));
  }, []);

  const refreshGroups = useCallback(async () => {
    const list = await daemonRpc.request<GroupInfo[]>("group.list");
    setGroups(list);
    // 群被删除后清理本地缓存
    const alive = new Set(list.map((g) => g.id));
    for (const id of [...loadedRef.current]) {
      if (!alive.has(id)) {
        loadedRef.current.delete(id);
        setMessages((prev) => {
          const next = { ...prev };
          delete next[id];
          return next;
        });
        setStatuses((prev) => {
          const next = { ...prev };
          delete next[id];
          return next;
        });
      }
    }
  }, []);

  /** 打开群：拉历史消息 + 成员状态（此后实时事件增量维护） */
  const openGroup = useCallback(async (groupId: string) => {
    const [msgRes, members] = await Promise.all([
      daemonRpc.request<{ groupId: string; messages: GroupMessageView[] }>("group.messages", { groupId, limit: 300 }),
      daemonRpc.request<GroupMemberStatus[]>("group.members", { groupId })
    ]);
    loadedRef.current.add(groupId);
    setMessages((prev) => ({ ...prev, [groupId]: msgRes.messages }));
    setStatuses((prev) => ({ ...prev, [groupId]: members }));
  }, []);

  const refreshStatuses = useCallback(async (groupId: string) => {
    const members = await daemonRpc.request<GroupMemberStatus[]>("group.members", { groupId });
    setStatuses((prev) => ({ ...prev, [groupId]: members }));
  }, []);

  useEffect(() => {
    if (!enabled) return;
    const unsubState = daemonRpc.onState((state) => {
      if (state === "open") {
        void refreshBots().catch(() => undefined);
        void refreshGroups().catch(() => undefined);
        for (const id of [...loadedRef.current]) void openGroup(id).catch(() => undefined);
      }
    });
    const unsubEvent = daemonRpc.onEvent((ev) => {
      const type = String(ev.type ?? "");
      if (type === "bot.updated") {
        void refreshBots().catch(() => undefined);
        return;
      }
      if (type === "group.updated") {
        void refreshGroups().catch(() => undefined);
        const groupId = String(ev.groupId ?? "");
        if (loadedRef.current.has(groupId)) void refreshStatuses(groupId).catch(() => undefined);
        return;
      }
      if (type === "group.message") {
        const groupId = String(ev.groupId ?? "");
        const message = ev.message as GroupMessageView;
        setMessages((prev) => {
          const list = prev[groupId];
          if (!list || list.some((m) => m.id === message.id)) return prev;
          return { ...prev, [groupId]: [...list, message] };
        });
        return;
      }
      if (type === "group.member_status") {
        const groupId = String(ev.groupId ?? "");
        const botId = String(ev.botId ?? "");
        setStatuses((prev) => {
          const list = prev[groupId];
          if (!list) return prev;
          const next: GroupMemberStatus = {
            botId,
            taskId: typeof ev.taskId === "string" ? ev.taskId : null,
            status: ev.status as GroupMemberStatus["status"],
            updatedAt: Date.now()
          };
          return { ...prev, [groupId]: list.map((s) => (s.botId === botId ? next : s)) };
        });
      }
    });
    if (daemonRpc.getState() === "open") {
      void refreshBots().catch(() => undefined);
      void refreshGroups().catch(() => undefined);
    }
    return () => {
      unsubState();
      unsubEvent();
    };
  }, [enabled, refreshBots, refreshGroups, openGroup, refreshStatuses]);

  // ---------- 机器人 ----------

  const createBot = useCallback(async (params: { name: string; avatar?: string; expertId: string; persona?: string; preferredModelId?: string }) => {
    const bot = await daemonRpc.request<BotInfo>("bot.create", params);
    setBots((prev) => [...prev.filter((b) => b.id !== bot.id), bot]);
    return bot;
  }, []);

  const updateBot = useCallback(async (botId: string, patch: Partial<{ name: string; avatar: string; expertId: string; persona: string; preferredModelId: string | null }>) => {
    const bot = await daemonRpc.request<BotInfo>("bot.update", { botId, ...patch });
    setBots((prev) => prev.map((b) => (b.id === botId ? bot : b)));
    return bot;
  }, []);

  const deleteBot = useCallback(async (botId: string) => {
    await daemonRpc.request("bot.delete", { botId });
    setBots((prev) => prev.filter((b) => b.id !== botId));
    void refreshGroups().catch(() => undefined);
  }, [refreshGroups]);

  // ---------- 群聊 ----------

  const createGroup = useCallback(async (params: { name: string; projectPath: string; isolation?: "local" | "worktree"; memberIds?: string[] }) => {
    const group = await daemonRpc.request<GroupInfo>("group.create", params);
    setGroups((prev) => [...prev.filter((g) => g.id !== group.id), group]);
    return group;
  }, []);

  const renameGroup = useCallback(async (groupId: string, name: string) => {
    await daemonRpc.request("group.rename", { groupId, name });
    setGroups((prev) => prev.map((g) => (g.id === groupId ? { ...g, name } : g)));
  }, []);

  const deleteGroup = useCallback(async (groupId: string) => {
    await daemonRpc.request("group.delete", { groupId });
    loadedRef.current.delete(groupId);
    setGroups((prev) => prev.filter((g) => g.id !== groupId));
    setMessages((prev) => {
      const next = { ...prev };
      delete next[groupId];
      return next;
    });
    setStatuses((prev) => {
      const next = { ...prev };
      delete next[groupId];
      return next;
    });
  }, []);

  const addMember = useCallback(async (groupId: string, botId: string) => {
    await daemonRpc.request("group.addMember", { groupId, botId });
    await refreshGroups();
    if (loadedRef.current.has(groupId)) await refreshStatuses(groupId);
  }, [refreshGroups, refreshStatuses]);

  const removeMember = useCallback(async (groupId: string, botId: string) => {
    await daemonRpc.request("group.removeMember", { groupId, botId });
    await refreshGroups();
    if (loadedRef.current.has(groupId)) await refreshStatuses(groupId);
  }, [refreshGroups, refreshStatuses]);

  /** 群内发言：无 @ = 全员并行开工；@某机器人 = 定向接力 */
  const sendGroupMessage = useCallback(async (groupId: string, content: string) => {
    return daemonRpc.request<{ groupId: string; messageId: number; dispatches: { botId: string; botName: string; taskId: string; status: string }[] }>(
      "group.send",
      { groupId, content }
    );
  }, []);

  return {
    bots,
    groups,
    messages,
    statuses,
    refreshBots,
    refreshGroups,
    openGroup,
    refreshStatuses,
    createBot,
    updateBot,
    deleteBot,
    createGroup,
    renameGroup,
    deleteGroup,
    addMember,
    removeMember,
    sendGroupMessage
  };
}

export type CollabApi = ReturnType<typeof useCollab>;