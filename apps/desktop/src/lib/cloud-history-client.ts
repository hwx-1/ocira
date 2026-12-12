/**
 * 云端历史只读客户端。
 *
 * accessToken 与 cloudUrl 均向本机 Daemon 获取；桌面端不接触 refreshToken。
 * 这里只负责会话/任务历史查询，不包含上传、续聊或任务控制。
 */
import type {
  CloudConversationSummary,
  CloudHistoryMessage,
  CloudTaskEventPage
} from "@myagent/protocol-sdk";
import { daemonRpc } from "./daemon-rpc";
import { isMockPreview } from "./cloud-client";

/** 本地会话重命名/归档/删除后，通知云端会话列表刷新。 */
export const CLOUD_HISTORY_REFRESH_EVENT = "myagent:cloud-history-refresh";

interface CloudStatusView {
  linked: boolean;
  cloudUrl: string;
  userId?: string;
  email?: string;
}

interface CloudTokenResult {
  accessToken?: string | null;
  status?: CloudStatusView;
}

export interface CloudConversationPage {
  conversations: CloudConversationSummary[];
  hasMore: boolean;
  nextCursor: string | null;
}

export interface CloudMessagePage {
  conversationId: string;
  messages: CloudHistoryMessage[];
  hasMore: boolean;
  nextCursor: string | null;
}

export class CloudHistoryError extends Error {
  constructor(message: string, public readonly status?: number) {
    super(message);
    this.name = "CloudHistoryError";
  }
}

/** 引擎里的云账号尚未切换到界面当前账号：本次结果必须丢弃，不能跨号展示。 */
export class CloudAccountPendingError extends CloudHistoryError {
  constructor() {
    super("云账号切换中，请稍后刷新");
    this.name = "CloudAccountPendingError";
  }
}

async function httpFetch(url: string, init: RequestInit): Promise<Response> {
  if (typeof window !== "undefined" && "__TAURI_INTERNALS__" in window) {
    const { fetch: tauriFetch } = await import("@tauri-apps/plugin-http");
    return tauriFetch(url, init);
  }
  return window.fetch(url, init);
}

async function request<T>(
  path: string,
  options: { accountId?: string | null; signal?: AbortSignal } = {}
): Promise<T> {
  // UI 预览不请求 https://cloud.example.com 等占位地址，也不构造虚构历史。
  if (isMockPreview) {
    if (path.endsWith("/events") || path.includes("/events?")) {
      return { events: [], hasMore: false, nextBeforeSeq: null, lastSeq: null } as T;
    }
    if (path.includes("/messages")) {
      return { conversationId: "", messages: [], hasMore: false, nextCursor: null } as T;
    }
    return { conversations: [], hasMore: false, nextCursor: null } as T;
  }

  const token = await daemonRpc.request<CloudTokenResult>("cloud.token");
  const status = token.status;
  if (!token.accessToken || !status?.linked) {
    throw new CloudHistoryError("云账号未登录或会话已失效", 401);
  }
  if (options.accountId && status.userId && status.userId !== options.accountId) {
    throw new CloudAccountPendingError();
  }
  if (!status.cloudUrl) throw new CloudHistoryError("本机引擎未提供云端地址");

  const res = await httpFetch(status.cloudUrl.replace(/\/+$/, "") + path, {
    method: "GET",
    headers: { Authorization: `Bearer ${token.accessToken}` },
    signal: options.signal
  });
  const json = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok) {
    const error = json.error && typeof json.error === "object"
      ? (json.error as Record<string, unknown>)
      : undefined;
    const message = error?.message ?? json.message ?? `云端历史请求失败（HTTP ${res.status}）`;
    throw new CloudHistoryError(String(message), res.status);
  }
  return json as T;
}

export async function listCloudConversations(options: {
  cursor?: string | null;
  accountId?: string | null;
  signal?: AbortSignal;
} = {}): Promise<CloudConversationPage> {
  const query = new URLSearchParams({ limit: "30" });
  if (options.cursor) query.set("cursor", options.cursor);
  return request<CloudConversationPage>(`/v1/history/conversations?${query}`, options);
}

export async function listCloudMessages(options: {
  conversationId: string;
  before?: string | null;
  accountId?: string | null;
  signal?: AbortSignal;
}): Promise<CloudMessagePage> {
  const query = new URLSearchParams({ limit: "100" });
  if (options.before) query.set("before", options.before);
  const id = encodeURIComponent(options.conversationId);
  return request<CloudMessagePage>(`/v1/history/conversations/${id}/messages?${query}`, options);
}

/** 只读取事件序号与数量；事件正文不进入桌面状态，也不参与任务还原。 */
export async function listCloudTaskEvents(options: {
  deviceId: string;
  taskId: string;
  beforeSeq?: number | null;
  limit?: number;
  accountId?: string | null;
  signal?: AbortSignal;
}): Promise<CloudTaskEventPage> {
  const query = new URLSearchParams({ limit: String(options.limit ?? 200) });
  if (options.beforeSeq && options.beforeSeq > 0) query.set("beforeSeq", String(options.beforeSeq));
  const deviceId = encodeURIComponent(options.deviceId);
  const taskId = encodeURIComponent(options.taskId);
  return request<CloudTaskEventPage>(
    `/v1/history/tasks/${deviceId}/${taskId}/events?${query}`,
    options
  );
}

export function isCloudHistoryUnavailable(error: unknown): boolean {
  return error instanceof CloudHistoryError && (error.status === 404 || error.status === 501);
}
