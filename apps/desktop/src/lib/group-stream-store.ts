import { createStore, useStore } from "zustand";
import { mergeGroupMessages, withoutSettledDiscussion } from "./group-recovery";
import type { GroupMessageView } from "./workspace-types";
import type { GroupChatStreamItem, GroupTaskStreamItem } from "../hooks/useCollab";

type Chats = Record<string, GroupChatStreamItem[]>;
type Tasks = Record<string, GroupTaskStreamItem>;
type Update<T> = (prev: T) => T;

interface Streams {
  messages: Record<string, GroupMessageView[]>;
  chats: Chats;
  /** Membership changes drive layout. Only individual replies subscribe to their text. */
  roster: Chats;
  tasks: Tasks;
  /** The task panes already subscribe to task.events for the live transcript. */
  progress: Tasks;
}

export function createGroupStreamStore() {
  const store = createStore<Streams>(() => ({ messages: {}, chats: {}, roster: {}, tasks: {}, progress: {} }));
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
  // Commit a durable receipt and retire its draft in a single render. This
  // also handles missed "done" frames, partial answers and late history RPCs.
  function accept(groupId: string, incoming: GroupMessageView[]) {
    store.setState(state => {
      const saved = mergeGroupMessages(state.messages[groupId], incoming);
      const drafts = state.chats[groupId];
      const active = drafts && withoutSettledDiscussion(drafts, incoming);
      if (saved === state.messages[groupId] && active === drafts) return state;
      return {
        messages: { ...state.messages, [groupId]: saved },
        ...(active && active !== drafts ? {
          chats: { ...state.chats, [groupId]: active },
          roster: { ...state.roster, [groupId]: active }
        } : {})
      };
    });
  }
  function forget(groupId: string) {
    store.setState(state => {
      const messages = { ...state.messages };
      const chats = { ...state.chats };
      const roster = { ...state.roster };
      delete messages[groupId];
      delete chats[groupId];
      delete roster[groupId];
      return { messages, chats, roster };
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
