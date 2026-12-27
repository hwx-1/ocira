import { useEffect, useState } from "react";
import { daemonRpc } from "../lib/daemon-rpc";
import {
  applyTaskEvent,
  emptyDetail,
  isSystemNodeId,
  type NodeStep,
  type TaskDetail
} from "../lib/workspace-types";

import { STREAM_FLUSH_MS } from "../lib/group-stream-coalesce";
import { readTaskDetail, type TaskEventsResult } from "../lib/task-detail-replay";

const detailCache = new Map<string, TaskDetail>();
const listeners = new Map<string, Set<() => void>>();
const notifyTimers = new Map<string, number>();
const subscriptions = new Map<string, () => void>();
function notifyTask(taskId: string) {
  const set = listeners.get(taskId);
  if (!set) return;
  for (const fn of set) fn();
}

function scheduleNotify(taskId: string) {
  if (notifyTimers.has(taskId)) return;
  const timer = window.setTimeout(() => {
    notifyTimers.delete(taskId);
    notifyTask(taskId);
  }, STREAM_FLUSH_MS);
  notifyTimers.set(taskId, timer);
}

function subscribe(taskId: string): () => void {
  let buffer: Record<string, unknown>[] | undefined;
  function reload() {
    const live: Record<string, unknown>[] = [];
    buffer = live;
    const current = () => buffer === live;
    void readTaskDetail(taskId,
      (sinceSeq, limit) => daemonRpc.request<TaskEventsResult>("task.events", { taskId, sinceSeq, limit }),
      current, live, () => {
        if (!detailCache.has(taskId)) detailCache.set(taskId, emptyDetail(false));
        notifyTask(taskId);
      }).then(detail => {
        if (!current() || !detail) return;
        detailCache.set(taskId, detail);
        notifyTask(taskId);
      }).catch(() => {
        if (current() && !detailCache.has(taskId)) {
          detailCache.set(taskId, emptyDetail(false));
          notifyTask(taskId);
        }
      }).finally(() => { if (current()) buffer = undefined; });
  }
  const offState = daemonRpc.onState(state => {
    if (state === "open") reload();
    else buffer = undefined;
  });
  const offEvent = daemonRpc.onEvent(ev => {
    if (ev.taskId !== taskId) return;
    if (ev.type === "task.turn_edited" || ev.type === "task.round_recalled") {
      detailCache.delete(taskId);
      notifyTask(taskId);
      reload();
      return;
    }
    const event = { ...ev, timestamp: typeof ev.timestamp === "number" ? ev.timestamp : Date.now() };
    buffer?.push(event);
    detailCache.set(taskId, applyTaskEvent(detailCache.get(taskId) ?? emptyDetail(true), event));
    scheduleNotify(taskId);
  });
  if (daemonRpc.getState() === "open") reload();
  return () => { buffer = undefined; offState(); offEvent(); };
}

/**
 * 按需加载并实时订阅单个任务的完整结构化事件流（TaskDetail）：
 * 用于 BotSandboxDrawer 与群聊任务卡片，将底层流式事件折叠为干净的 Codex 过程流（思考 / 工具调用 / 阶段说明），
 * 替代原始碎片化的 worker transcript。
 */
export function useTaskDetailStream(taskId: string | null | undefined): TaskDetail | undefined {
  const [, setTick] = useState(0);

  useEffect(() => {
    if (!taskId) return;
    const onUpdate = () => setTick((t) => t + 1);
    let set = listeners.get(taskId);
    if (!set) {
      set = new Set();
      listeners.set(taskId, set);
    }
    set.add(onUpdate);

    if (!subscriptions.has(taskId)) subscriptions.set(taskId, subscribe(taskId));

    return () => {
      const remaining = listeners.get(taskId);
      remaining?.delete(onUpdate);
      if (remaining && remaining.size === 0) {
        listeners.delete(taskId);
        subscriptions.get(taskId)?.();
        subscriptions.delete(taskId);
        const timer = notifyTimers.get(taskId);
        if (timer !== undefined) {
          window.clearTimeout(timer);
          notifyTimers.delete(taskId);
        }
      }
    };
  }, [taskId]);

  return taskId ? detailCache.get(taskId) : undefined;
}

/** 从 TaskDetail 中按时间顺序提取全部业务步骤（含系统节点的思考过程，剔除内部 JSON 文本） */
export function extractStructuredSteps(detail: TaskDetail | undefined): {
  steps: NodeStep[];
  live: boolean;
} {
  if (!detail) return { steps: [], live: false };
  const orderedIds: string[] = [];
  const seen = new Set<string>();
  for (const item of detail.items) {
    if (item.kind === "node" && !seen.has(item.nodeId)) {
      seen.add(item.nodeId);
      orderedIds.push(item.nodeId);
    }
  }
  for (const id of Object.keys(detail.nodes)) {
    if (!seen.has(id)) {
      seen.add(id);
      orderedIds.push(id);
    }
  }

  const steps: NodeStep[] = [];
  let live = false;
  for (const nodeId of orderedIds) {
    const node = detail.nodes[nodeId];
    if (!node) continue;
    if (node.status === "running" || node.status === "waiting_approval") live = true;
    if (isSystemNodeId(nodeId)) {
      // 规划 / 汇总节点只保留思考过程，不把内部协议文案混入过程流
      for (const s of node.steps ?? []) {
        if (s.kind === "thinking" && s.text.trim()) steps.push(s);
      }
      continue;
    }
    for (const s of node.steps ?? []) {
      steps.push(s);
    }
  }
  return { steps, live };
}
