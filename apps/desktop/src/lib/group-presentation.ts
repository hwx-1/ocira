import type { GroupBoardTaskView, GroupMessageView } from "./workspace-types";
import { hideDispatchBlocks } from "./group-dispatch";
import { cleanGroupSummary } from "./group-batch";
import { parseGeneratedAssets, type GeneratedAssetView } from "./generated-assets";

const lanes = { ready: "待开始", active: "进行中", review: "待确认", closed: "已结束" } as const;
const laneByStatus: Record<GroupBoardTaskView["status"], keyof typeof lanes> = {
  open: "ready", waiting_dependency: "ready", approved: "ready",
  claimed: "active", queued: "active", revising: "active", running: "active",
  submitted: "review", pending_approval: "review",
  completed: "closed", failed: "closed", cancelled: "closed"
};

export function groupBoardColumns(tasks: readonly GroupBoardTaskView[]) {
  return Object.entries(lanes).map(([id, label]) => ({
    id, label, tasks: tasks.filter(task => laneByStatus[task.status] === id)
  }));
}

export function messagePreview(message: GroupMessageView) {
  if (message.meta?.editState === "superseded") return "";
  if (message.meta?.editState === "recalled") return "已撤回一条消息";
  return hideDispatchBlocks(message.content).replace(/\s+/g, " ").trim();
}

/** Render and copy the same public answer across single, split and detail views. */
export function groupAnswer(raw: string) {
  return parseGeneratedAssets(cleanGroupSummary(hideDispatchBlocks(raw)));
}

/** Superseded replies still occupy history rows to reject stale replays. */
export function latestGroupPreview(history: readonly GroupMessageView[], query = "") {
  for (let index = history.length - 1; index >= 0; index--) {
    const message = history[index];
    if (message.meta?.editState === "superseded") continue;
    if (!query || messagePreview(message).toLowerCase().includes(query)) return message;
  }
}

export function recentGroupAssets(messages: readonly GroupMessageView[], tasks: readonly GroupBoardTaskView[]) {
  const entries = [
    ...messages.filter(m => m.sender === "bot" || m.kind === "result" || m.kind === "board")
      .map(m => ({ time: m.createdAt, text: m.meta?.result || m.content })),
    ...tasks.map(t => ({ time: t.updatedAt, text: t.output }))
  ];
  const assets = new Map<string, GeneratedAssetView>();
  for (const { text } of entries.sort((a, b) => b.time - a.time)) {
    if (!text?.includes("已生成素材")) continue;
    for (const asset of parseGeneratedAssets(text).assets) {
      if (!assets.has(asset.path)) assets.set(asset.path, asset);
    }
  }
  return Array.from(assets.values());
}
