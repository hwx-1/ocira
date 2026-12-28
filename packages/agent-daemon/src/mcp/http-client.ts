import { hostFetch } from "../system/host-http.js";
import { answerMcpRequest, initializeMcp, listAllTools, negotiateMcp, parseMcpMessage, parseMcpToolResult } from "./protocol.js";
import type { McpClient, McpServerConfig, McpToolResult } from "./types.js";

export function mcpEndpoint(raw: string) {
  const url = new URL(raw);
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.hash ||
      [...url.searchParams.keys()].some(key => /token|key|secret|auth|password|signature/i.test(key))) {
    throw new Error("MCP 仅接受无内嵌凭据的 HTTP(S) 地址");
  }
  return url;
}

type Answer = (reply: ReturnType<typeof answerMcpRequest>) => Promise<void>;

async function parseReply(data: string, id: number, answer: Answer) {
  let message;
  try { message = JSON.parse(data); } catch { throw new Error("MCP HTTP 响应不是有效 JSON"); }
  const reply = parseMcpMessage(message);
  if (reply.kind === "request") {
    await answer(answerMcpRequest(reply));
    return;
  }
  if (reply.kind !== "reply" || reply.id !== id) return;
  if (reply.error) throw new Error("MCP 服务返回 RPC 错误");
  return reply.result;
}

/** A Streamable HTTP POST can have notifications before its response and
 * need not close the stream after that response. Never wait for EOF on SSE. */
async function readReply(response: Response, id: number, answer: Answer) {
  const type = response.headers.get("content-type")?.split(";")[0].trim().toLowerCase();
  const sse = type === "text/event-stream";
  if (!response.body || (!sse && type !== "application/json")) throw new Error("需要 Streamable HTTP MCP 端点");
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "", size = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      size += value?.length ?? 0;
      if (size > 8 * 1024 * 1024) throw new Error("MCP HTTP 响应超出大小限制");
      buffer += decoder.decode(value, { stream: !done });
      if (sse) {
        const frames = buffer.split(/\r?\n\r?\n/);
        buffer = frames.pop()!;
        for (const frame of frames) {
          const data = frame.split(/\r?\n/).filter(line => line.startsWith("data:"))
            .map(line => line.slice(5).trimStart()).join("\n");
          if (!data) continue;
          const reply = await parseReply(data, id, answer);
          if (reply) return reply;
        }
      }
      if (done) break;
    }
    const result = !sse && await parseReply(buffer, id, answer);
    if (!result) throw new Error("未收到对应的 MCP HTTP 响应");
    return result;
  } finally {
    void reader.cancel().catch(() => {});
  }
}

export class McpHttpClient implements McpClient {
  private readonly url: URL;
  private readonly lifetime = new AbortController();
  private sessionId?: string;
  private version?: string;
  private nextId = 1;
  constructor(private readonly config: McpServerConfig) {
    this.url = mcpEndpoint(config.url!);
  }
  private headers() {
    return {
      "Content-Type": "application/json", Accept: "application/json, text/event-stream",
      ...(this.sessionId && { "Mcp-Session-Id": this.sessionId }),
      ...(this.version && { "MCP-Protocol-Version": this.version })
    };
  }

  private async post(message: object, signal: AbortSignal) {
    signal.throwIfAborted();
    if (this.config.current?.() === false) throw new Error("MCP 服务授权已失效");
    const response = await hostFetch(this.url.href, {
      method: "POST", signal, headers: this.headers(), redirect: "error", credentials: "omit",
      body: JSON.stringify(message)
    });
    if (!response.ok) {
      void response.body?.cancel().catch(() => {});
      if ([401, 403].includes(response.status)) throw new Error("MCP 需要授权，请使用已授权的服务或通过 OAuth 桥接登录");
      if (response.status === 404 && this.sessionId) {
        // A tool may have run before the server lost the session. Never replay it.
        this.sessionId = undefined;
        this.stop();
        throw new Error("MCP 会话已失效，请重新连接并确认调用");
      }
      throw new Error("MCP HTTP 请求失败 (" + response.status + ")");
    }
    return response;
  }

  private async send(method: string, params: unknown, timeout: number, abort?: AbortSignal) {
    const id = method === "notifications/initialized" ? undefined : this.nextId++;
    const signal = AbortSignal.any([this.lifetime.signal, AbortSignal.timeout(timeout), ...(abort ? [abort] : [])]);
    const response = await this.post({ jsonrpc: "2.0", id, method, params }, signal);
    if (id === undefined) {
      void response.body?.cancel().catch(() => {});
      return;
    }
    if (method === "initialize") {
      const session = response.headers.get("mcp-session-id");
      if (session !== null && !/^[!-~]{1,1024}$/.test(session)) {
        void response.body?.cancel().catch(() => {});
        throw new Error("无效的 MCP 会话标识");
      }
      this.sessionId = session ?? undefined;
    }
    let requests = 0;
    const result = await readReply(response, id, async reply => {
      if (++requests > 32) throw new Error("MCP 单次响应包含过多回调请求");
      const ack = await this.post(reply, signal);
      void ack.body?.cancel().catch(() => {});
    });
    signal.throwIfAborted();
    return result;
  }

  async start() {
    const timeout = this.config.timeoutMs ?? 15_000;
    const info = await this.send("initialize", initializeMcp(), timeout);
    this.version = negotiateMcp(info, "http");
    await this.send("notifications/initialized", {}, timeout);
  }

  listTools() {
    return listAllTools((cursor, remaining) => this.send("tools/list", { cursor }, remaining), this.config.timeoutMs ?? 15_000);
  }

  async callTool(name: string, args: unknown, timeout: number, signal?: AbortSignal): Promise<McpToolResult> {
    const result = await this.send("tools/call", { name, arguments: args }, timeout, signal);
    return parseMcpToolResult(result);
  }

  isRunning() { return !!this.version && !this.lifetime.signal.aborted; }
  pid() { return undefined; }
  stop() {
    if (this.lifetime.signal.aborted) return;
    this.lifetime.abort();
    if (this.sessionId && this.config.current?.() !== false) void hostFetch(this.url.href, {
      method: "DELETE", headers: this.headers(), redirect: "error", credentials: "omit", signal: AbortSignal.timeout(3000)
    }).then(res => res.body?.cancel()).catch(() => {});
  }
}
