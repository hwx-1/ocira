import type {
  McpPromptDefinition,
  McpPromptGetResult,
  McpPromptMessage,
  McpResourceContent,
  McpResourceDefinition,
  McpResourceReadResult,
  McpResourceTemplateDefinition,
  McpRoot,
  McpServerCapabilities,
  McpToolDefinition,
  McpToolResult
} from "./types.js";

/** Explicit MCP wire contracts (Streamable HTTP + Legacy SSE + stdio). */
export const MCP_SUPPORTED_PROTOCOL = "2025-11-25";
const httpVersions = [MCP_SUPPORTED_PROTOCOL, "2025-06-18", "2025-03-26"];
const MAX_RESOURCE_BYTES = 2 * 1024 * 1024;
const MAX_PROMPT_BYTES = 1 * 1024 * 1024;

export function initializeMcp(options?: { hasRoots?: boolean }) {
  return {
    protocolVersion: MCP_SUPPORTED_PROTOCOL,
    capabilities: options?.hasRoots ? { roots: { listChanged: false } } : {},
    clientInfo: { name: "ocira", version: "2.0.0" }
  };
}

export function negotiateMcp(info: unknown, transport: "stdio" | "http" | "sse"): string {
  const version = (info as { protocolVersion?: unknown })?.protocolVersion;
  if (typeof version !== "string" || !(httpVersions.includes(version) || (transport === "stdio" || transport === "sse") && version === "2024-11-05")) {
    throw new Error("不支持该 MCP 协议版本");
  }
  return version;
}

export function extractServerCapabilities(info: unknown): McpServerCapabilities {
  const caps = (info as { capabilities?: unknown })?.capabilities;
  if (!caps || typeof caps !== "object" || Array.isArray(caps)) return {};
  const obj = caps as Record<string, unknown>;
  const pickObj = (key: string) =>
    obj[key] && typeof obj[key] === "object" && !Array.isArray(obj[key])
      ? (obj[key] as Record<string, unknown>)
      : undefined;
  const tools = pickObj("tools");
  const resources = pickObj("resources");
  const prompts = pickObj("prompts");
  return {
    ...(tools ? { tools: { listChanged: tools.listChanged === true } } : {}),
    ...(resources ? { resources: { subscribe: resources.subscribe === true, listChanged: resources.listChanged === true } } : {}),
    ...(prompts ? { prompts: { listChanged: prompts.listChanged === true } } : {})
  };
}

type MessageId = string | number;
type Incoming =
  | { kind: "notification"; method: string; params?: Record<string, unknown> }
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
    if (id === undefined) {
      const params = msg.params && typeof msg.params === "object" && !Array.isArray(msg.params)
        ? (msg.params as Record<string, unknown>)
        : undefined;
      return { kind: "notification", method: msg.method, ...(params ? { params } : {}) };
    }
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

export function answerMcpRequest(
  message: Extract<Incoming, { kind: "request" }>,
  options?: { roots?: readonly McpRoot[] }
) {
  const { id, method } = message;
  if (method === "ping") return { jsonrpc: "2.0", id, result: {} };
  if (method === "roots/list" && options?.roots?.length) {
    return {
      jsonrpc: "2.0",
      id,
      result: {
        roots: options.roots.map((root) => ({
          uri: root.uri,
          ...(root.name ? { name: root.name } : {})
        }))
      }
    };
  }
  return { jsonrpc: "2.0", id, error: { code: -32601, message: "Unsupported client method" } };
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

async function paginateMcpList<T>(
  request: (cursor: string | undefined, remaining: number) => Promise<unknown>,
  timeoutMs: number,
  field: string,
  validate: (item: unknown) => item is T,
  label: string
): Promise<T[]> {
  const items: T[] = [];
  const cursors = new Set<string>();
  const deadline = Date.now() + timeoutMs;
  let cursor: string | undefined;
  for (;;) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new Error(`MCP ${label}发现超时`);
    const page = (await request(cursor, remaining)) as Record<string, unknown> | null;
    const list = page?.[field];
    if (!Array.isArray(list) || list.some((item) => !validate(item))) {
      throw new Error(`MCP ${label}列表格式无效`);
    }
    if (items.length + list.length > 4096) throw new Error(`MCP ${label}数量超出上限`);
    items.push(...list);
    const nextCursor = page?.nextCursor;
    if (nextCursor == null || nextCursor === "") return items;
    if (typeof nextCursor !== "string" || nextCursor.length > 8192 || cursors.has(nextCursor) || cursors.size >= 127) {
      throw new Error(`MCP ${label}列表分页异常`);
    }
    cursors.add(nextCursor);
    cursor = nextCursor;
  }
}

export async function listAllTools(
  request: (cursor: string | undefined, remaining: number) => Promise<unknown>,
  timeoutMs: number
): Promise<{ tools: McpToolDefinition[] }> {
  const tools = await paginateMcpList<McpToolDefinition>(
    request,
    timeoutMs,
    "tools",
    (t): t is McpToolDefinition => Boolean(t && typeof t === "object" && typeof (t as McpToolDefinition).name === "string" && (t as McpToolDefinition).name),
    "工具"
  );
  return { tools };
}

export async function listAllResources(
  request: (cursor: string | undefined, remaining: number) => Promise<unknown>,
  timeoutMs: number
): Promise<{ resources: McpResourceDefinition[] }> {
  const resources = await paginateMcpList<McpResourceDefinition>(
    request,
    timeoutMs,
    "resources",
    (r): r is McpResourceDefinition => Boolean(
      r && typeof r === "object" &&
      typeof (r as McpResourceDefinition).uri === "string" && (r as McpResourceDefinition).uri &&
      typeof (r as McpResourceDefinition).name === "string" && (r as McpResourceDefinition).name
    ),
    "资源"
  );
  return { resources };
}

export async function listAllResourceTemplates(
  request: (cursor: string | undefined, remaining: number) => Promise<unknown>,
  timeoutMs: number
): Promise<{ resourceTemplates: McpResourceTemplateDefinition[] }> {
  const resourceTemplates = await paginateMcpList<McpResourceTemplateDefinition>(
    request,
    timeoutMs,
    "resourceTemplates",
    (r): r is McpResourceTemplateDefinition => Boolean(
      r && typeof r === "object" &&
      typeof (r as McpResourceTemplateDefinition).uriTemplate === "string" && (r as McpResourceTemplateDefinition).uriTemplate &&
      typeof (r as McpResourceTemplateDefinition).name === "string" && (r as McpResourceTemplateDefinition).name
    ),
    "资源模板"
  );
  return { resourceTemplates };
}

export function parseMcpResourceReadResult(raw: unknown): McpResourceReadResult {
  const result = raw as { contents?: unknown } | null;
  if (!result || !Array.isArray(result.contents)) throw new Error("MCP 资源读取响应格式无效");
  let bytes = 0;
  const contents: McpResourceContent[] = [];
  for (const item of result.contents) {
    if (!item || typeof item !== "object" || typeof (item as McpResourceContent).uri !== "string") {
      throw new Error("MCP 资源内容条目无效");
    }
    const entry = item as McpResourceContent;
    if (entry.text !== undefined && typeof entry.text !== "string") throw new Error("MCP 资源文本格式无效");
    if (entry.blob !== undefined && typeof entry.blob !== "string") throw new Error("MCP 资源二进制格式无效");
    bytes += (entry.text?.length ?? 0) + (entry.blob?.length ?? 0);
    if (bytes > MAX_RESOURCE_BYTES) throw new Error("MCP 资源内容超过 2 MB 安全读取上限");
    contents.push({
      uri: entry.uri,
      ...(typeof entry.mimeType === "string" ? { mimeType: entry.mimeType } : {}),
      ...(entry.text !== undefined ? { text: entry.text } : {}),
      ...(entry.blob !== undefined ? { blob: entry.blob } : {})
    });
  }
  return { contents };
}

export async function listAllPrompts(
  request: (cursor: string | undefined, remaining: number) => Promise<unknown>,
  timeoutMs: number
): Promise<{ prompts: McpPromptDefinition[] }> {
  const prompts = await paginateMcpList<McpPromptDefinition>(
    request,
    timeoutMs,
    "prompts",
    (p): p is McpPromptDefinition => Boolean(p && typeof p === "object" && typeof (p as McpPromptDefinition).name === "string" && (p as McpPromptDefinition).name),
    "提示词"
  );
  return { prompts };
}

export function parseMcpPromptGetResult(raw: unknown): McpPromptGetResult {
  const result = raw as { description?: unknown; messages?: unknown } | null;
  if (!result || !Array.isArray(result.messages)) throw new Error("MCP Prompt 响应格式无效");
  let bytes = 0;
  const messages: McpPromptMessage[] = [];
  for (const item of result.messages) {
    if (!item || typeof item !== "object") throw new Error("MCP Prompt 消息格式无效");
    const msg = item as { role?: unknown; content?: unknown };
    if (msg.role !== "user" && msg.role !== "assistant") throw new Error("MCP Prompt 消息角色无效");
    if (!msg.content || typeof msg.content !== "object" || typeof (msg.content as { type?: unknown }).type !== "string") {
      throw new Error("MCP Prompt 消息内容无效");
    }
    const serialized = JSON.stringify(msg.content);
    bytes += serialized.length;
    if (bytes > MAX_PROMPT_BYTES) throw new Error("MCP Prompt 内容超过 1 MB 安全上限");
    messages.push({ role: msg.role, content: msg.content as McpPromptMessage["content"] });
  }
  return {
    ...(typeof result.description === "string" ? { description: result.description } : {}),
    messages
  };
}
