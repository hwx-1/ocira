import type {
  CloudConversationSummary, CloudMessagePage, DesktopCloudReply, DesktopCloudScope, DesktopHistoryQuery
} from "@myagent/protocol-sdk";
export type { CloudMessagePage } from "@myagent/protocol-sdk";
import { daemonRpc } from "./daemon-rpc";
import { isMockPreview } from "./cloud-client";

/** 本地会话重命名/归档/删除后，通知云端会话列表刷新。 */
export const CLOUD_HISTORY_REFRESH_EVENT = "myagent:cloud-history-refresh";

export interface CloudConversationPage {
  conversations: CloudConversationSummary[];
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

async function request<T>(query: DesktopHistoryQuery, signal?: AbortSignal): Promise<T> {
  signal?.throwIfAborted();
  if (isMockPreview) {
    if (query.kind === "events") return { count: 0, lastSeq: null } as T;
    if (query.kind === "messages") {
      return { conversationId: query.conversationId, messages: [], hasMore: false, nextCursor: null } as T;
    }
    return { conversations: [], hasMore: false, nextCursor: null } as T;
  }
  const result = await daemonRpc.request<DesktopCloudReply<T>>("cloud.history", query);
  signal?.throwIfAborted();
  if (!result.ok) {
    if (result.accountChanged) throw new CloudAccountPendingError();
    throw new CloudHistoryError(result.error, result.status);
  }
  return result.data;
}

type ReadOptions = DesktopCloudScope & { signal?: AbortSignal };

export function listCloudConversations({ signal, ...scope }: ReadOptions & { cursor?: string | null }) {
  return request<CloudConversationPage>({ kind: "conversations", ...scope }, signal);
}

export function listCloudMessages({ signal, ...scope }: ReadOptions & { conversationId: string; before?: string | null }) {
  return request<CloudMessagePage>({ kind: "messages", ...scope }, signal);
}

export function listCloudTaskEvents({ signal, ...scope }: ReadOptions & {
  deviceId: string; taskId: string; beforeSeq?: number | null; limit?: number;
}) {
  return request<{ count: number; lastSeq: number | null }>({ kind: "events", ...scope }, signal);
}

export function isCloudHistoryUnavailable(error: unknown): boolean {
  return error instanceof CloudHistoryError && (error.status === 404 || error.status === 501);
}
