import { z } from "zod";
import {
  BillingOverviewSchema, BillingRedeemInputSchema, BillingRedeemResultSchema,
  type DesktopCloudReply, type DesktopCloudScope, type DesktopHistoryQuery
} from "@myagent/protocol-sdk";
import { CloudRelay } from "./cloud-relay.js";
import { normalizeRelay } from "./cloud-session.js";

// IPC accepts operations, never an arbitrary URL, HTTP method, header or body.
const scope = { accountId: z.string().min(1), sessionId: z.string().min(1) };
const segment = z.string().min(1).max(512).refine(v => v !== "." && v !== ".." && !/[/\\\u0000-\u001f]/.test(v));
const cursor = z.string().min(1).max(4096).nullish();
const history = z.discriminatedUnion("kind", [
  z.object({ ...scope, kind: z.literal("conversations"), cursor }).strict(),
  z.object({ ...scope, kind: z.literal("messages"), conversationId: segment, before: cursor }).strict(),
  z.object({ ...scope, kind: z.literal("events"), deviceId: segment, taskId: segment,
    beforeSeq: z.number().int().positive().nullish(), limit: z.number().int().min(1).max(200).optional() }).strict()
]);
const billingScope = { ...scope, cloudUrl: z.string().min(1) };
const billing = z.discriminatedUnion("kind", [
  z.object({ ...billingScope, kind: z.literal("overview") }).strict(),
  z.object({ ...billingScope, kind: z.literal("redeem"), code: BillingRedeemInputSchema.shape.code }).strict()
]);

const page = { hasMore: z.boolean(), nextCursor: z.string().nullable() };
const conversations = z.object({ ...page, conversations: z.array(z.object({
  id: segment, title: z.string(), preview: z.string(), messageCount: z.number(),
  createdAt: z.number(), updatedAt: z.number(), archivedAt: z.number().nullish(),
  deviceId: z.string().optional(), deviceName: z.string().optional(), source: z.string().optional()
})).max(30) });
const messages = z.object({ ...page, historyRevision: z.number().optional(), conversationId: segment.optional(),
  messages: z.array(z.object({
    id: z.string(), role: z.enum(["user", "assistant", "system"]), content: z.string(),
    modelId: z.string().nullable(), createdAt: z.number(), messageKey: z.string().nullish(),
    attachments: z.array(z.object({ id: z.string(), name: z.string(), mimeType: z.string(),
      size: z.number(), createdAt: z.number(), url: z.string().optional() })).optional()
  })).max(100)
});
const events = z.object({ events: z.array(z.object({ seq: z.number().int() })).max(200), lastSeq: z.number().nullable() });

function historyPath(query: DesktopHistoryQuery) {
  switch (query.kind) {
    case "conversations": {
      const params = new URLSearchParams({ limit: "30" });
      if (query.cursor) params.set("cursor", query.cursor);
      return "/v1/history/conversations?" + params;
    }
    case "messages": {
      const params = new URLSearchParams({ limit: "100" });
      if (query.before) params.set("before", query.before);
      return `/v1/history/conversations/${encodeURIComponent(query.conversationId)}/messages?${params}`;
    }
    case "events": {
      const params = new URLSearchParams({ limit: String(query.limit ?? 200) });
      if (query.beforeSeq) params.set("beforeSeq", String(query.beforeSeq));
      return `/v1/history/tasks/${encodeURIComponent(query.deviceId)}/${encodeURIComponent(query.taskId)}/events?${params}`;
    }
  }
}

type Result = DesktopCloudReply<unknown>;
const switched = (): Result => ({ ok: false, status: 409, error: "云账号或中继已切换", accountChanged: true });

async function run(relay: CloudRelay, query: DesktopCloudScope, path: string,
  validate: (value: unknown) => unknown, body?: string): Promise<Result> {
  if (!relay.current() || relay.owner.userId !== query.accountId || relay.owner.sessionId !== query.sessionId) return switched();
  try {
    const response = await relay.request(path, {
      signal: AbortSignal.timeout(20_000),
      ...(body ? { method: "POST", headers: { "Content-Type": "application/json" }, body } : {})
    });
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      if (!relay.current()) return switched();
      // Do not forward opaque gateway errors or sensitive upstream headers.
      const error = response.status === 401 ? "云账号会话已失效，请重新登录" :
        body && response.status === 400 ? "兑换码无效或已使用" : `云端请求失败（HTTP ${response.status}）`;
      return { ok: false, status: response.status, error };
    }
    const data = validate(await relay.json(response));
    return { ok: true, data };
  } catch (err) {
    if (!relay.current()) return switched();
    const invalid = err instanceof z.ZodError || err instanceof SyntaxError;
    return { ok: false, status: invalid ? 502 : 503, error: invalid
      ? "云端响应格式与客户端不匹配" : "暂时无法访问云中继，请检查网络或代理" };
  }
}

export function readDesktopHistory(relay: CloudRelay, params: unknown) {
  const query = history.parse(params);
  return run(relay, query, historyPath(query), data => {
    if (query.kind === "events") {
      const { events: rows, lastSeq } = events.parse(data);
      return { count: rows.length, lastSeq };
    }
    if (query.kind === "conversations") return conversations.parse(data);
    // Older relays omit the ID and bind it only in the resource path.
    const page = messages.refine(v => !v.conversationId || v.conversationId === query.conversationId).parse(data);
    return { ...page, conversationId: query.conversationId };
  });
}

export async function desktopBilling(relay: CloudRelay, params: unknown): Promise<Result> {
  const query = billing.parse(params);
  if (normalizeRelay(query.cloudUrl) !== relay.owner.cloudUrl) return switched();
  return query.kind === "overview"
    ? run(relay, query, "/v1/billing/overview", data => BillingOverviewSchema.parse(data))
    : run(relay, query, "/v1/billing/redeem", data => BillingRedeemResultSchema.parse(data),
      JSON.stringify({ code: query.code }));
}
