import type { GroupPlanSnapshot } from "@myagent/protocol-sdk";
import { createStore, useStore } from "zustand";
import { mergeGroupMessages, withoutSettledDiscussion } from "./group-recovery";
import type { GroupMessageView } from "./workspace-types";
import type { GroupChatStreamItem, GroupTaskStreamItem } from "../hooks/useCollab";

type Chats = Record<string, GroupChatStreamItem[]>;
type Tasks = Record<string, GroupTaskStreamItem>;
type Update<T> = (prev: T) => T;

interface Streams {
  plans: Record<string, GroupPlanSnapshot>;
  messages: Record<string, GroupMessageView[]>;
  chats: Chats;
  /** Membership changes drive layout. Only individual replies subscribe to their text. */
  roster: Chats;
  tasks: Tasks;
  /** The task panes already subscribe to task.events for the live transcript. */
  progress: Tasks;
}

export function createGroupStreamStore() {
  const store = createStore<Streams>(() => ({ plans: {}, messages: {}, chats: {}, roster: {}, tasks: {}, progress: {} }));
  function updateChats(update: Update<Chats>) {
    store.setState(state => {
      const chats = update(state.chats);
      if (chats === state.chats) return state;
      let roster = state.roster;
      for (const [id, list] of Object.entries(chats)) {
        if (list === state.chats[id]) continue;
        const old = roster[id];
        if (old?.length === list.length && list.every((s, i) =>
          old[i].streamId === s.streamId && old[i].botId === s.botId && old[i].replyToId === s.replyToId)) continue;
        if (roster === state.roster) roster = { ...roster };
        roster[id] = list;
      }
      return { chats, roster };
    });
  }
  // Apply live transitions and history in the same commit as the message. The history
  // window may contain no plan messages, and can arrive after newer live events.
  function accept(threadId: string, incoming: GroupMessageView[], history?: { groupId: string; plan?: GroupPlanSnapshot }) {
    store.setState(state => {
      const previous = state.plans[threadId];
      let latest = previous;
      function consider(groupId: string, plan?: GroupPlanSnapshot) {
        if (!plan || plan.threadId !== threadId || plan.groupId !== groupId ||
            !Number.isSafeInteger(plan.sourceId) || !Number.isSafeInteger(plan.version) || plan.sourceId < 1 || plan.version < 1) return;
        if (!latest || (latest.groupId === groupId && (plan.sourceId > latest.sourceId ||
            (plan.sourceId === latest.sourceId && plan.version > latest.version)))) latest = plan;
      }
      if (history) consider(history.groupId, history.plan);
      for (const m of incoming) {
        if (m.sender === "system" && m.meta?.planSnapshot && m.meta.sourceMessageId === m.meta.planSnapshot.sourceId &&
            (!m.threadId || m.threadId === threadId) && (!history || m.groupId === history.groupId)) {
          consider(m.groupId, m.meta.planSnapshot);
        }
      }
      const saved = mergeGroupMessages(state.messages[threadId], incoming);
      const drafts = state.chats[threadId];
      const active = drafts && withoutSettledDiscussion(drafts, incoming);
      if (latest === previous && saved === state.messages[threadId] && active === drafts) return state;
      return {
        ...(latest !== previous ? { plans: { ...state.plans, [threadId]: latest } } : {}),
        ...(saved !== state.messages[threadId] ? { messages: { ...state.messages, [threadId]: saved } } : {}),
        ...(active && active !== drafts ? {
          chats: { ...state.chats, [threadId]: active },
          roster: { ...state.roster, [threadId]: active }
        } : {})
      };
    });
  }
  function forget(threadId: string) {
    store.setState(state => {
      const plans = { ...state.plans };
      const messages = { ...state.messages };
      const chats = { ...state.chats };
      const roster = { ...state.roster };
      delete plans[threadId];
      delete messages[threadId];
      delete chats[threadId];
      delete roster[threadId];
      return { plans, messages, chats, roster };
    });
  }
  function updateTasks(update: Update<Tasks>) {
    store.setState(state => {
      const tasks = update(state.tasks);
      if (tasks === state.tasks) return state;
      let progress = state.progress;
      for (const [id, item] of Object.entries(tasks)) {
        const old = state.tasks[id];
        if (old === item) continue;
        if (old?.status === "running" && item.status === "running" && old.steps === item.steps &&
            old.phase === item.phase && old.nodeTitle === item.nodeTitle && old.branch === item.branch &&
            old.goalSummary === item.goalSummary && !!old.thinking === !!item.thinking &&
            old.thinkingDurationMs === item.thinkingDurationMs && !!old.output === !!item.output) continue;
        if (progress === state.progress) progress = { ...progress };
        progress[id] = item.status === "running" ? { ...item, output: "" } : item;
      }
      return { tasks, progress };
    });
  }
  return Object.assign(store, { updateChats, updateTasks, accept, forget,
    clear: () => store.setState({ chats: {}, roster: {}, tasks: {}, progress: {} }) });
}

export type GroupStreamStore = ReturnType<typeof createGroupStreamStore>;

export function useGroupReply(store: GroupStreamStore, groupId: string, streamId?: string) {
  return useStore(store, state => streamId ? state.chats[groupId]?.find(s => s.streamId === streamId) : undefined);
}
