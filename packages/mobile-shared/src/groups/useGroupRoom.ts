import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { FlatList } from "react-native";
import * as Haptics from "expo-haptics";
import { useTailLayout } from "@/navigation/KeyboardViewport";
import { useRemote } from "@/state/remote";
import { newRequestId } from "@/lib/crypto";
import { groupAccess, groupCommand, inGroupThread, mergeGroupHistory } from "./group-chat";
import { useGroupBots } from "./useGroupBots";
import { useReducedMotion } from "@/components/ui";
import type { MobileGroupInfo, MobileGroupThread, MobileGroupStep, MobileGroupMemberStatus, MobileDecisionGateView, MobileGroupMessageView } from "@/lib/types";

// The caller keys this hook by device, group and thread to isolate drafts, retries and events.
export function useGroupRoom(groupId: string, threadId?: string, initialDraft = "", initialMode: "chat" | "task" = "chat", retry?: ReturnType<typeof groupCommand>) {
  const { peerOnline, capabilities, request, subscribeEvents } = useRemote();
  const grants = groupAccess(capabilities);
  const readable = peerOnline && grants.read && (!threadId || capabilities.includes("remote.groups.manage.v1"));
  const pending = useRef(retry);
  const pausePending = useRef<ReturnType<typeof groupCommand> | undefined>(undefined);
  const session = useRef(0);

  const [group, setGroup] = useState<MobileGroupInfo | null>(null);
  const { bots, refreshBots } = useGroupBots();
  const [messages, setMessages] = useState<MobileGroupMessageView[]>([]);
  const [statuses, setStatuses] = useState<MobileGroupMemberStatus[]>([]);
  const [gates, setGates] = useState<MobileDecisionGateView[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [draft, setDraft] = useState(initialDraft);
  const [planState, setPlanState] = useState<string | null>(null);
  const [steps, setSteps] = useState<MobileGroupStep[]>([]);
  const [threads, setThreads] = useState<MobileGroupThread[]>([]);
  const manage = grants.send && capabilities.includes("remote.groups.manage.v1");
  const scope = useMemo(() => threadId ? { groupId, threadId } : { groupId }, [groupId, threadId]);
  const [dispatchMode, setDispatchMode] = useState<"chat" | "task">(initialMode);
  const [unconfirmed, setUnconfirmed] = useState(retry);
  const retrying = !!unconfirmed && unconfirmed.content === draft.trim() && unconfirmed.mode === dispatchMode;
  const [sending, setSending] = useState(false);
  const [resolvingGateId, setResolvingGateId] = useState<string | null>(null);
  const follow = useRef(true);
  const reduced = useReducedMotion();
  const [showLatest, setShowLatest] = useState(false);

  const listRef = useRef<FlatList<MobileGroupMessageView>>(null);
  const tailLayout = useTailLayout(listRef, follow, 68, setShowLatest);

  const generation = useRef(0);
  // Preserve live changes that arrive between the individual history RPCs.
  const liveStatuses = useRef(new Map<string, MobileGroupMemberStatus>());
  const liveGates = useRef(new Map<string, MobileDecisionGateView>());
  const load = useCallback(async () => {
    if (!groupId || !readable) return;
    const ticket = ++generation.current;
    liveStatuses.current.clear();
    liveGates.current.clear();
    setError(null);
    try {
      const [groupList, msgRes, memberRes, gateRes, threadRows] = await Promise.all([
        request<MobileGroupInfo[]>("group.list"),
        request<{ messages: MobileGroupMessageView[]; planState?: string; steps?: MobileGroupStep[]; threadId?: string }>("group.messages", { ...scope, limit: 200 }),
        request<MobileGroupMemberStatus[]>("group.members", { groupId }),
        request<{ gates: MobileDecisionGateView[] }>("group.gate.list", { groupId }),
        manage ? request<MobileGroupThread[]>("group.thread.list", { groupId }) : [],
        refreshBots()
      ]);
      if (ticket !== generation.current) return;
      const found = (Array.isArray(groupList) ? groupList : []).find((g) => g.id === groupId) ?? null;
      if (!found || !Array.isArray(gateRes?.gates) || !Array.isArray(msgRes?.messages) || !Array.isArray(memberRes)) {
        throw new Error("群聊信息不完整，请重新加载");
      }
      if (threadId && msgRes.threadId !== threadId) throw new Error("该对话已不存在，请返回主对话");
      setGroup(found);
      setPlanState(msgRes.planState ?? null);
      setSteps(msgRes.steps ?? []);
      setThreads(Array.isArray(threadRows) ? threadRows : []);
      setMessages(prev => mergeGroupHistory(groupId, prev, msgRes.messages));
      setStatuses(memberRes.map(row => liveStatuses.current.get(row.botId) ?? row));
      const byId = new Map(gateRes.gates.map(row => [row.id, row]));
      for (const [id, row] of liveGates.current) byId.set(id, row);
      setGates([...byId.values()]);
    } catch (err) {
      if (ticket !== generation.current) return;
      setMessages([]);
      setGroup(null);
      setThreads([]);
      setPlanState(null);
      setSteps([]);
      setGates([]);
      setStatuses([]);
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      if (ticket === generation.current) setLoading(false);
    }
  }, [groupId, readable, request, refreshBots, manage, scope, threadId]);

  useEffect(() => {
    setMessages([]);
    setGroup(null);
    setStatuses([]);
    setGates([]);
    setThreads([]);
    setPlanState(null);
    setSteps([]);
    setLoading(readable);

    setError(null);
    setSending(false);
    setResolvingGateId(null);
    void load();
    return () => { generation.current++; session.current++; };
  }, [load]);

  useEffect(() => {
    if (!readable) return;
    let refresh: ReturnType<typeof setTimeout> | undefined;
    const schedule = () => {
      if (refresh) return;
      refresh = setTimeout(() => { refresh = undefined; void load(); }, 300);
    };
    const unsubscribe = subscribeEvents((ev) => {
      if (ev.type === "group.updated") { void load(); return; }
      const evRecord = ev as unknown as Record<string, unknown>;
      if (evRecord.groupId !== groupId) return;
      if (ev.type === "group.thread.updated" && manage) { schedule(); return; }
      if (threadId && (ev.type === "group.message" || ev.type === "group.messagesChanged")) return;
      if (ev.type === "group.message" && evRecord.message) {
        if (manage) schedule();
        const incoming = evRecord.message as MobileGroupMessageView;
        setMessages(prev => mergeGroupHistory(groupId, prev, [incoming]));
      } else if (evRecord.type === "group.messagesChanged" && Array.isArray(evRecord.messages)) {
        const changes = evRecord.messages as MobileGroupMessageView[];
        setMessages(prev => mergeGroupHistory(groupId, prev, changes));
      } else if (ev.type === "group.member_status") {
        if (manage) schedule();
        const botId = String(evRecord.botId ?? "");
        const status = String(evRecord.status ?? "idle");
        const taskId = typeof evRecord.taskId === "string" ? evRecord.taskId : null;
        const nextItem = { botId, taskId, status, threadId: typeof evRecord.threadId === "string" ? evRecord.threadId : undefined, updatedAt: Date.now() };
        liveStatuses.current.set(botId, nextItem);
        setStatuses((prev) => {
          return prev.some((s) => s.botId === botId)
            ? prev.map((s) => (s.botId === botId ? nextItem : s))
            : [...prev, nextItem];
        });
      } else if (ev.type === "group.gate.updated" && evRecord.gate) {
        if (manage) schedule();
        const gate = evRecord.gate as MobileDecisionGateView;
        liveGates.current.set(gate.id, gate);
        setGates((prev) =>
          prev.some((g) => g.id === gate.id) ? prev.map((g) => (g.id === gate.id ? gate : g)) : [gate, ...prev]
        );
      }
    });
    return () => { clearTimeout(refresh); unsubscribe(); };
  }, [groupId, readable, load, subscribeEvents, manage, threadId]);

  const visibleMessages = useMemo(
    () => messages.filter(m => m.kind !== "progress" && m.meta?.editState !== "superseded"),
    [messages]
  );

  const current = threads.find(row => threadId ? row.id === threadId : row.isDefault);
  const pendingGates = useMemo(() => gates.filter(gate => gate.status === "pending" && (!manage ||
    ((!threadId || current) && inGroupThread(gate, current)))), [gates, current, manage, threadId]);

  const jumpToLatest = () => {
    follow.current = true;
    setShowLatest(false);
    listRef.current?.scrollToEnd({ animated: !reduced });
  };

  const sendLock = useRef(false);
  const handleSend = async (pause = false) => {
    if (sendLock.current || (pause && (!manage || (planState !== "executing" && planState !== "reviewing")))) return;
    const content = pause ? "暂停计划" : draft.trim();
    if (!content || sending || !readable || !grants.send || !group) return;
    const ticket = session.current;
    sendLock.current = true;
    const intent = pause ? pausePending : pending;
    const command = groupCommand({ ...scope, content, mode: pause ? "chat" : dispatchMode }, intent.current, newRequestId);
    intent.current = command;
    setSending(true);
    setError(null);
    try {
      const receipt = await request<{ dispatchUnknown?: boolean; dispatches: { status: string }[] }>("group.send", command);
      if (ticket !== session.current) return;
      intent.current = undefined;
      if (!pause) setUnconfirmed(undefined);
      if (!pause) setDraft(value => value.trim() === content ? "" : value);
      void load();
      if (receipt.dispatchUnknown || receipt.dispatches.some(d => d.status === "failed")) {
        setError("消息已收到，部分派发未确认。请核对群聊记录后再操作。");
      }
      jumpToLatest();
    } catch (err) {
      if (!pause) setUnconfirmed(command);
      if (ticket === session.current) setError(err instanceof Error ? err.message : String(err));
    } finally {
      sendLock.current = false;
      if (ticket === session.current) setSending(false);
    }
  };

  const decisionLock = useRef(false);
  const handleResolveGate = async (gateId: string, status: "resolved" | "rejected", selectedOption?: string) => {
    if (decisionLock.current || resolvingGateId || !readable || !grants.decide || !group || !pendingGates.some(g => g.id === gateId)) return;
    decisionLock.current = true;
    const ticket = session.current;
    void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => undefined);
    setResolvingGateId(gateId);
    setError(null);
    try {
      const res = await request<{ gate: MobileDecisionGateView }>("group.gate.resolve", {
        groupId, gateId,
        status,
        selectedOption
      });
      if (ticket === session.current && res?.gate) {
        liveGates.current.set(gateId, res.gate);
        setGates((prev) => prev.map((g) => (g.id === res.gate.id ? res.gate : g)));
        void load();
        return true;
      }
    } catch (err) {
      if (ticket === session.current) {
        void load();
        setError(err instanceof Error ? err.message : String(err));
      }
    } finally {
      decisionLock.current = false;
      if (ticket === session.current) setResolvingGateId(null);
    }
  };

  return { peerOnline,
    grants, readable, group, bots, statuses, loading, error, setError, draft, setDraft, dispatchMode, setDispatchMode,
    steps, retrying, unconfirmed, sending, resolvingGateId, follow, showLatest, listRef, tailLayout, load, visibleMessages, pendingGates,
    detach: () => { follow.current = false; setShowLatest(true); }, jumpToLatest, handleSend, handleResolveGate, setLoading, threads, manage, planState };
}
