import fs from "node:fs";
import path from "node:path";
import { CloudSessionSchema, type CloudSession } from "@myagent/protocol-sdk";
import { agentHome, cloudUrl, deviceName, envAccessToken, sessionFile } from "./config.js";

/**
 * 云网关客户端：账号会话 + 模型目录 + OpenAI 兼容流式对话（含工具调用）。
 * 平台厂商 Key 只在云端，本地只持有账号 accessToken。
 */

export type ToolCall = { id: string; type: "function"; function: { name: string; arguments: string } };

export type ChatMessage =
  | { role: "system" | "user"; content: string }
  | { role: "assistant"; content: string | null; tool_calls?: ToolCall[] }
  | { role: "tool"; tool_call_id: string; content: string };

export interface CloudModel {
  id: string;
  displayName: string;
  capabilities: string[];
  contextWindow: number;
  priceTier?: string;
  free: boolean;
  inputPer1k: number;
  outputPer1k: number;
}

export class CloudError extends Error {}

async function readError(res: Response, fallback: string): Promise<never> {
  const data = (await res.json().catch(() => ({}))) as { error?: { message?: string } };
  throw new CloudError(data.error?.message ?? `${fallback}（HTTP ${res.status}）`);
}

export class CloudClient {
  private session: CloudSession | null = null;

  constructor(private readonly baseUrl: string = cloudUrl) {}

  // ---------- 会话凭证 ----------

  loadSession(): CloudSession | null {
    if (this.session) return this.session;
    try {
      const parsed = CloudSessionSchema.safeParse(JSON.parse(fs.readFileSync(sessionFile, "utf8")));
      if (parsed.success && parsed.data.refreshExpiresAt > Date.now()) {
        this.session = parsed.data;
      }
    } catch {
      /* 无会话文件或内容损坏：按未登录处理 */
    }
    return this.session;
  }

  saveSession(session: CloudSession): void {
    this.session = session;
    fs.mkdirSync(agentHome, { recursive: true });
    fs.writeFileSync(sessionFile, JSON.stringify(session, null, 2), { encoding: "utf8", mode: 0o600 });
  }

  clearSession(): void {
    this.session = null;
    try {
      fs.unlinkSync(sessionFile);
    } catch {
      /* noop */
    }
  }

  isSignedIn(): boolean {
    return Boolean(envAccessToken || this.loadSession());
  }

  async sendEmailCode(email: string): Promise<void> {
    const res = await fetch(`${this.baseUrl}/v1/auth/email-code/send`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email })
    });
    if (!res.ok) await readError(res, "发送验证码失败");
  }

  async loginWithEmailCode(email: string, code: string): Promise<CloudSession> {
    const res = await fetch(`${this.baseUrl}/v1/auth/email-code/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email, code, deviceName })
    });
    if (!res.ok) await readError(res, "登录失败");
    const session = CloudSessionSchema.parse(await res.json());
    this.saveSession(session);
    return session;
  }

  /** 有效 accessToken：环境变量优先；本地会话临近过期时用 refreshToken 静默续期 */
  async accessToken(): Promise<string> {
    if (envAccessToken) return envAccessToken;
    const session = this.loadSession();
    if (!session) throw new CloudError("未登录：先运行 `ocira-agent login`，或设置 OCIRA_ACCESS_TOKEN");
    if (session.accessExpiresAt - 60_000 > Date.now()) return session.accessToken;
    const res = await fetch(`${this.baseUrl}/v1/auth/refresh`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ refreshToken: session.refreshToken })
    });
    if (!res.ok) {
      this.clearSession();
      throw new CloudError("登录已过期：请重新运行 `ocira-agent login`");
    }
    const refreshed = CloudSessionSchema.parse(await res.json());
    this.saveSession(refreshed);
    return refreshed.accessToken;
  }

  private async request(pathname: string, init: RequestInit): Promise<Response> {
    const token = await this.accessToken();
    const res = await fetch(`${this.baseUrl}${pathname}`, {
      ...init,
      headers: { ...(init.headers ?? {}), Authorization: `Bearer ${token}` }
    });
    if (res.status === 401 && !envAccessToken) {
      // accessToken 可能在边界过期：强制刷新后重试一次
      const session = this.loadSession();
      if (session) {
        this.session = { ...session, accessExpiresAt: 0 };
        const retryToken = await this.accessToken();
        return fetch(`${this.baseUrl}${pathname}`, {
          ...init,
          headers: { ...(init.headers ?? {}), Authorization: `Bearer ${retryToken}` }
        });
      }
    }
    return res;
  }

  // ---------- 模型目录 ----------

  async listModels(): Promise<CloudModel[]> {
    const res = await this.request("/v1/ai/models", { method: "GET" });
    if (!res.ok) await readError(res, "拉取模型目录失败");
    const data = (await res.json()) as {
      data?: Array<{
        id?: string;
        display_name?: string;
        capabilities?: string[];
        context_window?: number;
        price_tier?: string;
        available?: boolean;
        pricing?: { input_per_1k?: number; output_per_1k?: number };
      }>;
    };
    return (data.data ?? [])
      .filter((m) => typeof m.id === "string" && m.id.length > 0 && m.available !== false)
      .map((m) => {
        const inputPer1k = m.pricing?.input_per_1k ?? 0;
        const outputPer1k = m.pricing?.output_per_1k ?? 0;
        return {
          id: m.id as string,
          displayName: m.display_name || (m.id as string),
          capabilities: m.capabilities ?? [],
          contextWindow: m.context_window ?? 128_000,
          priceTier: m.price_tier,
          free: inputPer1k === 0 && outputPer1k === 0,
          inputPer1k,
          outputPer1k
        };
      });
  }

  // ---------- 流式对话 ----------

  async chatStream(options: {
    model: string;
    messages: ChatMessage[];
    tools?: unknown[];
    signal?: AbortSignal;
    onText: (delta: string) => void;
  }): Promise<{ message: ChatMessage; usage?: { inputTokens: number; outputTokens: number } }> {
    const res = await this.request("/v1/ai/chat/completions", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model: options.model,
        messages: options.messages,
        ...(options.tools && options.tools.length > 0 ? { tools: options.tools, tool_choice: "auto" } : {}),
        stream: true,
        stream_options: { include_usage: true }
      }),
      signal: options.signal
    });
    if (!res.ok) await readError(res, "对话请求失败");
    if (!res.body) throw new CloudError("云网关未返回事件流");

    let content = "";
    const toolCalls: Array<{ id: string; name: string; arguments: string }> = [];
    let usage: { inputTokens: number; outputTokens: number } | undefined;

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split("\n");
      buffer = lines.pop() ?? "";
      for (const line of lines) {
        if (!line.startsWith("data:")) continue;
        const payload = line.slice(5).trim();
        if (!payload || payload === "[DONE]") continue;
        let chunk: {
          choices?: Array<{
            delta?: {
              content?: string;
              tool_calls?: Array<{ index?: number; id?: string; function?: { name?: string; arguments?: string } }>;
            };
          }>;
          usage?: { prompt_tokens?: number; completion_tokens?: number };
          error?: { message?: string };
        };
        try {
          chunk = JSON.parse(payload);
        } catch {
          continue; // 心跳 / 非 JSON 行
        }
        if (chunk.error?.message) throw new CloudError(chunk.error.message);
        const delta = chunk.choices?.[0]?.delta;
        if (typeof delta?.content === "string" && delta.content) {
          content += delta.content;
          options.onText(delta.content);
        }
        for (const call of delta?.tool_calls ?? []) {
          const index = call.index ?? 0;
          const slot = (toolCalls[index] ??= { id: "", name: "", arguments: "" });
          if (call.id) slot.id = call.id;
          if (call.function?.name) slot.name += call.function.name;
          if (call.function?.arguments) slot.arguments += call.function.arguments;
        }
        if (chunk.usage) {
          usage = {
            inputTokens: chunk.usage.prompt_tokens ?? 0,
            outputTokens: chunk.usage.completion_tokens ?? 0
          };
        }
      }
    }

    const calls: ToolCall[] = toolCalls
      .filter((call) => call.name)
      .map((call, i) => ({
        id: call.id || `call_${i}`,
        type: "function" as const,
        function: { name: call.name, arguments: call.arguments || "{}" }
      }));

    return {
      message: { role: "assistant", content: content || null, ...(calls.length > 0 ? { tool_calls: calls } : {}) },
      usage
    };
  }
}

/** 供日志展示：会话文件位置（不泄露内容） */
export function sessionPath(): string {
  return path.relative(process.cwd(), sessionFile) || sessionFile;
}
