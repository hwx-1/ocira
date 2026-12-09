"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import type { BotInfo, GroupInfo, GroupMemberStatus, GroupMessageView } from "@myagent/protocol-sdk";
import type { AgentRpcClient } from "./cloud-client";

/**
 * 群聊协作数据源：自定义机器人 + 群聊房间 + 群消息流 + 成员实时状态。
 * 群消息由 daemon 持久化并经 group.message 事件推送；成员状态走 group.member_status。
 */
export function useCollab(client: AgentRpcClient | null, ready: boolean) {
  const [bots, setBots] = useState<BotInfo[]>([]);
  const [groups, setGroups] = useState<GroupInfo[]>([]);
  const [messages, setMessages] = useState<Record<string, GroupMessageView[]>>({});
  const [statuses, setStatuses] = useState<Record<string, GroupMemberStatus[]>>({});
  const loadedRef = useRef<Set<string>>(new Set());

  const refreshBots = useCallback(async () => {
    if (!client) return;
    setBots(await client.call<BotInfo[]>("bot.list"));
  }, [client]);

  const refreshGroups = useCallback(async () => {
    if (!client) return;
    const list = await client.call<GroupInfo[]>("group.list");
    setGroups(list);
    // 群被删除后清理本地缓存
    const alive = new Set(list.map((g) => g.id));
    for (const id of [...loadedRef.current]) {
      if (alive.has(id)) continue;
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
  }, [client]);

  /** 打开群：拉历史消息 + 成员状态（此后实时事件增量维护） */
  const openGroup = useCallback(
    async (groupId: string) => {
      if (!client) return;
      const [msgRes, members] = await Promise.all([
        client.call<{ groupId: string; messages: GroupMessageView[] }>("group.messages", { groupId, limit: 300 }),
        client.call<GroupMemberStatus[]>("group.members", { groupId })
      ]);
      loadedRef.current.add(groupId);
      setMessages((prev) => ({ ...prev, [groupId]: msgRes.messages }));
      setStatuses((prev) => ({ ...prev, [groupId]: members }));
    },
    [client]
  );

  const refreshStatuses = useCallback(
    async (groupId: string) => {
      if (!client) return;
      const members = await client.call<GroupMemberStatus[]>("group.members", { groupId });
      setStatuses((prev) => ({ ...prev, [groupId]: members }));
    },
    [client]
  );

  useEffect(() => {
    if (!client || !ready) return;

    const unsubEvent = client.onEvent((raw) => {
      const ev = raw as Record<string, unknown>;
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

    const unsubConn = client.onConnectionChange((ok) => {
      if (!ok) return;
      void refreshBots().catch(() => undefined);
      void refreshGroups().catch(() => undefined);
      for (const id of [...loadedRef.current]) void openGroup(id).catch(() => undefined);
    });

    void refreshBots().catch(() => undefined);
    void refreshGroups().catch(() => undefined);

    return () => {
      unsubEvent();
      unsubConn();
    };
  }, [client, ready, refreshBots, refreshGroups, openGroup, refreshStatuses]);

  /** 切换设备时清空上一台设备的群聊 / 机器人缓存 */
  const reset = useCallback(() => {
    loadedRef.current.clear();
    setBots([]);
    setGroups([]);
    setMessages({});
    setStatuses({});
  }, []);

  // ---------- 机器人 ----------

  const createBot = useCallback(
    async (params: { name: string; avatar?: string; expertId: string; persona?: string; preferredModelId?: string }) => {
      if (!client) throw new Error("云端引擎未连接");
      const bot = await client.call<BotInfo>("bot.create", params);
      setBots((prev) => [...prev.filter((b) => b.id !== bot.id), bot]);
      return bot;
    },
    [client]
  );

  const updateBot = useCallback(
    async (
      botId: string,
      patch: Partial<{ name: string; avatar: string; expertId: string; persona: string; preferredModelId: string | null }>
    ) => {
      if (!client) throw new Error("云端引擎未连接");
      const bot = await client.call<BotInfo>("bot.update", { botId, ...patch });
      setBots((prev) => prev.map((b) => (b.id === botId ? bot : b)));
      return bot;
    },
    [client]
  );

  const deleteBot = useCallback(
    async (botId: string) => {
      if (!client) throw new Error("云端引擎未连接");
      await client.call("bot.delete", { botId });
      setBots((prev) => prev.filter((b) => b.id !== botId));
      void refreshGroups().catch(() => undefined);
    },
    [client, refreshGroups]
  );

  // ---------- 群聊 ----------

  const createGroup = useCallback(
    async (params: { name: string; projectPath: string; isolation?: "local" | "worktree"; memberIds?: string[] }) => {
      if (!client) throw new Error("云端引擎未连接");
      const group = await client.call<GroupInfo>("group.create", params);
      setGroups((prev) => [...prev.filter((g) => g.id !== group.id), group]);
      return group;
    },
    [client]
  );

  const renameGroup = useCallback(
    async (groupId: string, name: string) => {
      if (!client) throw new Error("云端引擎未连接");
      await client.call("group.rename", { groupId, name });
      setGroups((prev) => prev.map((g) => (g.id === groupId ? { ...g, name } : g)));
    },
    [client]
  );

  const deleteGroup = useCallback(
    async (groupId: string) => {
      if (!client) throw new Error("云端引擎未连接");
      await client.call("group.delete", { groupId });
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
    },
    [client]
  );

  const addMember = useCallback(
    async (groupId: string, botId: string) => {
      if (!client) throw new Error("云端引擎未连接");
      await client.call("group.addMember", { groupId, botId });
      await refreshGroups();
      if (loadedRef.current.has(groupId)) await refreshStatuses(groupId);
    },
    [client, refreshGroups, refreshStatuses]
  );

  const removeMember = useCallback(
    async (groupId: string, botId: string) => {
      if (!client) throw new Error("云端引擎未连接");
      await client.call("group.removeMember", { groupId, botId });
      await refreshGroups();
      if (loadedRef.current.has(groupId)) await refreshStatuses(groupId);
    },
    [client, refreshGroups, refreshStatuses]
  );

  /** 群内发言：无 @ = 全员并行开工；@某机器人 = 定向接力 */
  const sendGroupMessage = useCallback(
    async (groupId: string, content: string) => {
      if (!client) throw new Error("云端引擎未连接");
      return client.call<{
        groupId: string;
        messageId: number;
        dispatches: { botId: string; botName: string; taskId: string; status: string }[];
      }>("group.send", { groupId, content });
    },
    [client]
  );

  return {
    bots,
    groups,
    messages,
    statuses,
    refreshBots,
    refreshGroups,
    openGroup,
    refreshStatuses,
    reset,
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
