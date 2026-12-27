import { AsyncLocalStorage } from "node:async_hooks";
import type { ProviderEndpointConfig, ProviderGenerateParams } from "./protocol.js";

/** The child can request its current operation once. It never supplies a URL,
 * body, headers, credentials, model selection or a second task. */
export const upstreamRequest = new AsyncLocalStorage<() => Promise<Response>>();

export interface UpstreamPolicy {
  hosts: string[];
  current?: () => boolean;
}

export function bindUpstream(config: ProviderEndpointConfig, policy?: UpstreamPolicy) {
  const { apiKey, headers, ...publicConfig } = config;
  if (!config.baseUrl) return { publicConfig };
  const url = new URL(config.baseUrl);
  const local = ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname);
  if (!policy?.hosts.includes(url.host) || url.username || url.password || url.search || url.hash ||
    (url.protocol !== "https:" && !(local && config.allowInsecureLocalhost && url.protocol === "http:"))) {
    throw new Error("UNAUTHORIZED: Provider 端点没有精确的主机和端口授权");
  }
  const base = url.href.replace(/\/+$/, "");
  const auth = new Headers(headers);
  for (const name of ["host", "connection", "transfer-encoding", "content-length", "cookie", "proxy-authorization"]) auth.delete(name);
  auth.set("content-type", "application/json");
  if (apiKey) auth.set("authorization", `Bearer ${apiKey}`);
  return {
    publicConfig,
    async send(method: string, input: unknown, signal: AbortSignal) {
      if (policy.current && !policy.current()) throw new Error("Provider 授权已撤销");
      const generate = method === "generate.stream";
      if (!generate && method !== "models.list" && method !== "provider.probe") throw new Error("未授权操作");
      return fetch(base + (generate ? "/chat/completions" : "/models"), {
        method: generate ? "POST" : "GET", redirect: "error", headers: auth, signal,
        body: generate ? generationBody(input as ProviderGenerateParams) : undefined
      });
    }
  };
}

export function generationBody(params: Pick<ProviderGenerateParams, "model" | "system" | "messages" | "tools" | "temperature" | "maxOutputTokens">) {
  const messages = [
    ...(params.system ? [{ role: "system", content: params.system }] : []),
    ...params.messages.map((message) => ({
      role: message.role,
      content: message.content,
      ...(message.toolCallId ? { tool_call_id: message.toolCallId } : {}),
      ...(message.toolCalls ? {
        tool_calls: message.toolCalls.map((call) => ({
          id: call.id,
          type: "function",
          function: { name: call.name, arguments: call.arguments }
        }))
      } : {})
    }))
  ];
  return JSON.stringify({
      model: params.model,
      messages,
      stream: true,
      stream_options: { include_usage: true },
      ...(params.tools?.length ? {
        tools: params.tools.map((tool) => ({
          type: "function",
          function: { name: tool.name, description: tool.description, parameters: tool.parameters }
        }))
      } : {}),
      ...(params.temperature !== undefined ? { temperature: params.temperature } : {}),
      ...(params.maxOutputTokens !== undefined ? { max_tokens: params.maxOutputTokens } : {})
    });
}
