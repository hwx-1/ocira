import type { McpToolDefinition, McpToolResult } from "./types.js";

/** Tool-only protocol support. These are explicit wire contracts, not dates
 * to order or guess. Streamable HTTP did not exist in the 2024 contract. */
export const MCP_SUPPORTED_PROTOCOL = "2025-11-25";
const httpVersions = [MCP_SUPPORTED_PROTOCOL, "2025-06-18", "2025-03-26"];

export function initializeMcp() {
  return { protocolVersion: MCP_SUPPORTED_PROTOCOL, capabilities: {}, clientInfo: { name: "ocira", version: "2.0.0" } };
}

export function negotiateMcp(info: unknown, transport: "stdio" | "http"): string {
  const version = (info as { protocolVersion?: unknown })?.protocolVersion;
  if (typeof version !== "string" || !(httpVersions.includes(version) || transport === "stdio" && version === "2024-11-05")) {
    throw new Error("不支持该 MCP 协议版本");
  }
  return version;
}

type MessageId = string | number;
type Incoming =
  | { kind: "notification" }
  | { kind: "request"; id: MessageId; method: string }
  | { kind: "reply"; id: MessageId; result?: Record<string, unknown>; error?: string };

/** Server and client request IDs live in independent namespaces. A request
 * (including ping) must never satisfy a tool call with the same numeric ID. */
export function parseMcpMessage(raw: unknown): Incoming {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("MCP 消息格式无效");
  const msg = raw as Record<string, unknown>;
  if (msg.jsonrpc !== "2.0") throw new Error("MCP 响应协议无效");
  const id = msg.id;
  const request = Object.hasOwn(msg, "method");
  const hasResult = Object.hasOwn(msg, "result");
  const hasError = Object.hasOwn(msg, "error");
  if (request) {
    if (typeof msg.method !== "string" || !msg.method || hasResult || hasError) throw new Error("MCP 请求格式无效");
    if (id === undefined) return { kind: "notification" };
  }
  if (!(typeof id === "string" && id.length <= 1024 || typeof id === "number" && Number.isSafeInteger(id))) {
    throw new Error("MCP 消息标识无效");
  }
  if (request) return { kind: "request", id, method: msg.method as string };
  if (hasResult === hasError) throw new Error("MCP 响应需包含唯一的结果或错误");
  if (hasError) {
    const error = msg.error as { code?: unknown; message?: unknown } | null;
    if (!error || typeof error.message !== "string") throw new Error("MCP 错误响应格式无效");
    return { kind: "reply", id, error: error.message.slice(0, 500) || "MCP 服务返回错误" };
  }
  if (!msg.result || typeof msg.result !== "object" || Array.isArray(msg.result)) throw new Error("MCP 响应缺少结果");
  return { kind: "reply", id, result: msg.result as Record<string, unknown> };
}

export function answerMcpRequest(message: Extract<Incoming, { kind: "request" }>) {
  const { id, method } = message;
  return method === "ping" ? { jsonrpc: "2.0", id, result: {} }
    : { jsonrpc: "2.0", id, error: { code: -32601, message: "Unsupported client method" } };
}

/** Some servers provide just the structured payload. Only permit missing
 * content in that case, never reinterpret an empty response as a success. */
export function parseMcpToolResult(raw: unknown): McpToolResult {
  const result = raw as Partial<McpToolResult> | null;
  if (!result || (result.isError !== undefined && typeof result.isError !== "boolean")) {
    throw new Error("MCP 工具响应格式无效");
  }
  const { structuredContent, isError } = result;
  const structured = structuredContent !== null && typeof structuredContent === "object" && !Array.isArray(structuredContent);
  const content = result.content === undefined && structured ? [] : result.content;
  if (!Array.isArray(content) || content.some(item => !item || typeof item.type !== "string" ||
      item.type === "text" && typeof item.text !== "string")) throw new Error("MCP 工具内容格式无效");
  return { content, ...(isError !== undefined && { isError }), ...(structuredContent !== undefined && { structuredContent }) };
}

export async function listAllTools(request: (cursor: string | undefined, remaining: number) => Promise<unknown>,
  timeoutMs: number): Promise<{ tools: McpToolDefinition[] }> {
  const tools: McpToolDefinition[] = [];
  const cursors = new Set<string>();
  const deadline = Date.now() + timeoutMs;
  let cursor: string | undefined;
  for (;;) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new Error("MCP 工具发现超时");
    const page = await request(cursor, remaining) as {
      tools: McpToolDefinition[]; nextCursor?: string;
    };
    if (!Array.isArray(page?.tools) || page.tools.some(t => !t || typeof t.name !== "string" || !t.name)) {
      throw new Error("MCP 工具列表格式无效");
    }
    if (tools.length + page.tools.length > 4096) throw new Error("MCP 工具数量超出上限");
    tools.push(...page.tools);
    cursor = page.nextCursor;
    if (cursor == null || cursor === "") return { tools };
    if (typeof cursor !== "string" || cursor.length > 8192 || cursors.has(cursor) || cursors.size >= 127) {
      throw new Error("MCP 工具列表分页异常");
    }
    cursors.add(cursor);
  }
}
