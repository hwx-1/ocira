import { useEffect, useState } from "react";
import { daemonRpc } from "../lib/daemon-rpc";
import {
  applyTaskEvent,
  emptyDetail,
  isSystemNodeId,
  type NodeStep,
  type TaskDetail
} from "../lib/workspace-types";

interface TaskEventsResult {
  events?: Array<{ seq: number; createdAt: number; event: Record<string, unknown> }>;
}

const detailCache = new Map<string, TaskDetail>();
const listeners = new Map<string, Set<() => void>>();
const notifyTimers = new Map<string, number>();
/** 与群聊流式事件同节奏合批：任务事件逐 token 推送，但订阅组件每 80ms 才刷新一次 */
const NOTIFY_INTERVAL_MS = 80;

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
  }, NOTIFY_INTERVAL_MS);
  notifyTimers.set(taskId, timer);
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
    let cancelled = false;
    const onUpdate = () => setTick((t) => t + 1);
    let set = listeners.get(taskId);
    if (!set) {
      set = new Set();
      listeners.set(taskId, set);
    }
    set.add(onUpdate);

    // 首次加载（或未标记 loaded）时分页拉取历史事件并折叠为 TaskDetail
    const existing = detailCache.get(taskId);
    if (!existing?.loaded) {
      void (async () => {
        try {
          let sinceSeq = 0;
          let detail = emptyDetail(true);
          const PAGE_LIMIT = 500;
          for (let page = 0; page < 8; page++) {
            const res = await daemonRpc.request<TaskEventsResult>("task.events", {
              taskId,
              sinceSeq,
              limit: PAGE_LIMIT
            });
            const rows = res?.events ?? [];
            for (const row of rows) {
              const evTs = (row.event as Record<string, unknown>).timestamp;
              const timestamp = typeof evTs === "number" ? evTs : row.createdAt;
              detail = applyTaskEvent(detail, { ...row.event, seq: row.seq, timestamp });
            }
            if (rows.length < PAGE_LIMIT) break;
            const nextSeq = rows[rows.length - 1]?.seq ?? sinceSeq;
            if (nextSeq <= sinceSeq) break;
            sinceSeq = nextSeq;
          }
          if (!cancelled) {
            detailCache.set(taskId, detail);
            notifyTask(taskId);
          }
        } catch {
          if (!cancelled && !detailCache.has(taskId)) {
            detailCache.set(taskId, emptyDetail(true));
            notifyTask(taskId);
          }
        }
      })();
    }

    // 订阅实时事件，保持思考过程 / 工具调用 / 正文同步更新
    const unsub = daemonRpc.onEvent((ev) => {
      if (ev.taskId !== taskId) return;
      const cur = detailCache.get(taskId) ?? emptyDetail(true);
      const next = applyTaskEvent(cur, { ...ev, timestamp: typeof ev.timestamp === "number" ? ev.timestamp : Date.now() });
      detailCache.set(taskId, next);
      scheduleNotify(taskId);
    });

    return () => {
      cancelled = true;
      unsub();
      const remaining = listeners.get(taskId);
      remaining?.delete(onUpdate);
      if (remaining && remaining.size === 0) {
        listeners.delete(taskId);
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
