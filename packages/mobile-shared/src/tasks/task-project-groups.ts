import { formatRelativeTime, formatTime, isTaskActive } from "../lib/format";
import type { TaskBotReview, TaskStatus } from "../lib/types";

export type TaskFilter = "all" | "running" | "review" | "done" | "archived";

/** A paused or returned task still needs a reply, even when the worker is idle. */
export function matchesTaskFilter(status: TaskStatus, filter: TaskFilter, review?: TaskBotReview["state"]) {
  const ongoing = isTaskActive(status) || status === "waiting_input" || review === "returned";
  if (filter === "running") return ongoing;
  if (filter === "review") return review === "pending";
  if (filter === "done") return !ongoing && review !== "pending";
  return true;
}

export interface TaskProjectEntry {
  id: string;
  workspacePath: string;
  workspaceName?: string;
  deviceId?: string;
  deviceName?: string;
  createdAt: number;
  updatedAt: number;
  lastConversationAt?: number | null;
}

export type TaskProjectGroup<T> = {
  key: string;
  title: string;
  path: string;
  deviceId?: string;
  deviceName?: string;
  tasks: T[];
  latest: { at: number; kind: "conversation" | "activity" };
};

export function taskProjectPath(path: string): string {
  const raw = path.trim();
  const normalized = /^[A-Za-z]:[\\/]|^\\\\/.test(raw) ? raw.replace(/\\/g, "/") : raw;
  return normalized === "/" ? normalized : normalized.replace(/\/+$/, "");
}

export function taskRecency(task: TaskProjectEntry) {
  const conversation = task.lastConversationAt;
  if (typeof conversation === "number" && Number.isFinite(conversation) && conversation > 0) {
    return { at: conversation, kind: "conversation" } as const;
  }
  return { at: Math.max(task.updatedAt || 0, task.createdAt || 0), kind: "activity" } as const;
}

export function taskRecencyLabel(latest: ReturnType<typeof taskRecency>, detailed = false): string {
  if (!latest.at) return "暂无时间";
  return `${latest.kind === "conversation" ? "最近对话" : "最近活动"} · ${detailed ? formatTime(latest.at) : formatRelativeTime(latest.at)}`;
}

export function groupProjectTasks<T extends TaskProjectEntry>(
  tasks: readonly T[], source: "desktop" | "cloud", currentDevice: string,
  names: ReadonlyMap<string, string> = new Map()
): TaskProjectGroup<T>[] {
  const groups = new Map<string, TaskProjectGroup<T>>();
  for (const task of tasks) {
    const path = taskProjectPath(task.workspacePath);
    // Live pairing and read-only history must not share collapse state, even for identical paths.
    const device = source === "cloud" ? task.deviceId : currentDevice;
    const key = JSON.stringify([source, device, path]);
    const latest = taskRecency(task);
    const group = groups.get(key);
    if (group) {
      group.tasks.push(task);
      const previous = group.latest;
      if ((latest.kind === "conversation" && previous.kind !== "conversation") ||
          (latest.kind === previous.kind && latest.at > previous.at)) group.latest = latest;
      group.deviceName ||= task.deviceName;
    } else {
      const title = names.get(path) || task.workspaceName?.trim() || path.split("/").at(-1) || path || "未归类项目";
      groups.set(key, { key, title, path, deviceId: source === "cloud" ? device : undefined, deviceName: task.deviceName, tasks: [task], latest });
    }
  }
  const result = [...groups.values()];
  for (const group of result) group.tasks.sort((a, b) => taskRecency(b).at - taskRecency(a).at);
  return result.sort((a, b) => b.latest.at - a.latest.at || a.key.localeCompare(b.key));
}
