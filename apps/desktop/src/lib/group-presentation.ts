import { isBlockedReview, parseGroupReview, type GroupPlanSnapshot, type GroupReviewVerdict } from "@myagent/protocol-sdk";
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
  const text = message.sender === "bot" && (message.meta?.reviewVerdict || /REVIEW:/i.test(message.content))
    ? groupAnswer(message.content, message.meta?.reviewVerdict).body : hideDispatchBlocks(message.content);
  return text.replace(/\s+/g, " ").trim();
}

/** Presentation never determines what runs. Only older engines need the linked reply fallback. */
export function groupPlanDisplay(messages: readonly GroupMessageView[], sourceId: number, coordinatorId?: string,
  snapshot?: GroupPlanSnapshot) {
  const current = snapshot?.sourceId === sourceId ? snapshot : undefined;
  const transitions = sourceId ? messages.filter(m => m.sender === "system" &&
    m.meta?.sourceMessageId === sourceId && m.meta.planState) : [];
  const last = transitions.at(-1);
  const state = current?.state ?? last?.meta?.planState;
  const hiddenNotices = new Set<number>();
  let legacyBlocked = false;
  for (const [i, notice] of transitions.entries()) {
    const previous = transitions[i - 1];
    if (notice.meta?.planState === "reviewing" && (notice !== last || state !== "reviewing")) {
      hiddenNotices.add(notice.id);
    }
    if (notice.meta?.planState !== "paused") continue;
    const blocked = notice.meta.planSnapshot ? isBlockedReview(notice.meta.planSnapshot) :
      notice.meta.reviewBlocked === true || (previous?.meta?.planState === "reviewing" && !!coordinatorId &&
        messages.some(m => m.id > previous.id && m.id < notice.id && m.sender === "bot" && m.botId === coordinatorId &&
          m.meta?.replyToId === previous.id && !m.meta.incomplete &&
          (m.meta.reviewVerdict ?? parseGroupReview(m.content)?.verdict) === "BLOCKED"));
    if (blocked) hiddenNotices.add(notice.id);
    if (notice === last) legacyBlocked = blocked;
  }
  return { state, blocked: current ? isBlockedReview(current) : legacyBlocked, hiddenNotices };
}

/** Render and copy the same public answer across single, split and detail views. */
export function groupAnswer(raw: string, storedVerdict?: GroupReviewVerdict) {
  const visible = hideDispatchBlocks(raw);
  const review = parseGroupReview(visible);
  const verdict = storedVerdict ?? review?.verdict;
  const fallback = { PASS: "验收通过", BLOCKED: "验收未通过", RETRY: "需要重试" };
  const body = verdict ? (review?.body ?? visible).replace(/^(?:【(?:总控|验收阶段)】\s*)+/u, "") || fallback[verdict] : visible;
  return { ...parseGeneratedAssets(cleanGroupSummary(body)), verdict };
}

/** Older reviews lead with a long checklist. Keep the outcome and any pending user decision visible. */
export function groupReviewSummary(answer: ReturnType<typeof groupAnswer>) {
  const heading = answer.verdict === "BLOCKED" ? /^(?:剩余阻塞|未通过项|待修复项|遗留问题)$/u
    : answer.verdict === "PASS" ? /^(?:最终结论|验收结论)$/u : undefined;
  if (!heading) return;
  const section = [...answer.body.matchAll(/^#{1,6}[ \t]*(?:[一二三四五六七八九十\d]+[、.][ \t]*)?(.+?)[：:]?[ \t]*$/gmu)]
    .find(match => heading.test(match[1]));
  const index = section?.index ?? -1;
  if (index <= 0) return;
  return { summary: answer.body.slice(index), details: answer.body.slice(0, index).trim() };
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
