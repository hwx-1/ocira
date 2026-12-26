import { generateText, streamText, type LanguageModelV1 } from "ai";
import type { EndpointExtraConfig } from "@myagent/protocol-sdk";
import { collectLocalCliText } from "../local-cli-runner.js";
import type { ModelPoolState } from "./state.js";
import { createLanguageModel } from "./language-model.js";
import { localCliParams } from "./cli-params.js";
import { markSuccess, markFailure } from "./usage.js";

// Probe the same stream parser as chat, with a single short request and no tools or retries.
async function probePlatform(model: LanguageModelV1, useMessagesStream: boolean) {
  const options = { model, prompt: "Reply only with OK.", maxTokens: 32, maxRetries: 0, abortSignal: AbortSignal.timeout(45_000) };
  if (!useMessagesStream) return generateText(options);
  const result = streamText(options);
  let text = "";
  for await (const part of result.fullStream) {
    if (part.type === "error") throw part.error;
    if (part.type === "text-delta") text += part.textDelta;
  }
  const reason = await result.finishReason;
  if (reason === "unknown" || reason === "error") throw new Error("模型流式响应未正常结束");
  return { text, usage: await result.usage };
}

export async function probeEndpoint(pool: ModelPoolState, endpointId: string): Promise<{ ok: boolean; latencyMs: number; message: string }> {
  const ep = pool.endpoints.find((e) => e.endpointId === endpointId);
  if (!ep) return { ok: false, latencyMs: 0, message: "通道不存在" };

  const start = Date.now();
  try {
    if (ep.platformFetch) {
      const result = await probePlatform(createLanguageModel(pool, ep), ep.providerType === "anthropic");
      const latencyMs = Date.now() - start;
      const reply = result.text.trim();
      if (!reply) return { ok: false, latencyMs, message: "模型未返回文本，请检查用量和模型输出限制" };
      markSuccess(ep);
      const { promptTokens, completionTokens } = result.usage;
      const tokens = Number.isFinite(promptTokens + completionTokens)
        ? ` · 输入 ${promptTokens} / 输出 ${completionTokens} tokens` : "";
      return { ok: true, latencyMs, message: `${reply.slice(0, 40)} · ${latencyMs}ms${tokens}` };
    }
    if (ep.providerType === "local-cli") {
      await collectLocalCliText(localCliParams(ep, { system: "", prompt: "Reply with OK", ephemeral: true }));
    } else {
      const model = createLanguageModel(pool, ep);
      await generateText({
        model,
        prompt: "Reply with OK",
        maxTokens: 5
      });
    }
    const latencyMs = Date.now() - start;
    markSuccess(ep);
    return { ok: true, latencyMs, message: `连通正常 (${latencyMs}ms)` };
  } catch (err) {
    const latencyMs = Date.now() - start;
    markFailure(ep);
    return { ok: false, latencyMs, message: String(err) };
  }
}

/** 拉取三方厂商可用模型列表（填 Key 后免手填模型名）；不支持的协议返回友好提示 */
export async function fetchRemoteModels(rawInput: {
  providerType: string;
  baseUrl?: string;
  apiKey?: string;
  extraConfig?: EndpointExtraConfig;
}): Promise<{ ok: boolean; models: string[]; message: string }> {
  const { providerType, extraConfig } = rawInput;
  const apiKey = rawInput.apiKey?.trim();
  const baseUrl = rawInput.baseUrl?.trim().replace(/\/+$/, "");
  const timeout = AbortSignal.timeout(10_000);

  try {
    if (providerType === "local-cli") {
      return { ok: false, models: [], message: "本机 CLI 不提供模型列表接口，模型名留 default 即沿用该 CLI 自身配置的默认模型" };
    }
    if (providerType === "bedrock") {
      return { ok: false, models: [], message: "Bedrock 暂不支持自动拉取，请手动填写模型 ID（如 anthropic.claude-sonnet-4-5-20250929-v1:0）" };
    }
    let url: string;
    let headers: Record<string, string>;
    let extract: (data: any) => unknown[];

    if (providerType === "anthropic") {
      url = `${(baseUrl || "https://api.anthropic.com").replace(/\/v1$/, "")}/v1/models`;
      headers = { "x-api-key": apiKey || "", "anthropic-version": "2023-06-01" };
      extract = (d) => (d.data ?? []).map((m: any) => m?.id);
    } else if (providerType === "google") {
      url = `${baseUrl || "https://generativelanguage.googleapis.com/v1beta"}/models?key=${encodeURIComponent(apiKey || "")}`;
      headers = {};
      extract = (d) => (d.models ?? []).map((m: any) => typeof m?.name === "string" ? m.name.replace(/^models\//, "") : undefined);
    } else if (providerType === "azure") {
      const root = baseUrl || (extraConfig?.azureResourceName ? `https://${extraConfig.azureResourceName}.openai.azure.com` : "");
      if (!root) return { ok: false, models: [], message: "请先填写 Azure resourceName 或 baseUrl" };
      url = `${root}/openai/deployments?api-version=${extraConfig?.azureApiVersion || "2023-05-15"}`;
      headers = { "api-key": apiKey || "" };
      extract = (d) => (d.data ?? []).map((m: any) => m?.id);
    } else {
      if (!baseUrl) return { ok: false, models: [], message: "请先填写 Base URL" };
      url = `${baseUrl}/models`;
      headers = apiKey && apiKey !== "ollama" ? { Authorization: `Bearer ${apiKey}` } : {};
      extract = (d) => (d.data ?? []).map((m: any) => m?.id);
    }

    const res = await fetch(url, { headers, signal: timeout });
    if (!res.ok) {
      return { ok: false, models: [], message: `厂商接口返回 HTTP ${res.status}，请检查 Key / Base URL` };
    }
    const ids = extract(await res.json()).filter((id): id is string => typeof id === "string" && Boolean(id.trim()));
    const models = [...new Set(ids)].sort();
    return { ok: true, models, message: `拉取成功，共 ${models.length} 个模型` };
  } catch {
    return { ok: false, models: [], message: "读取模型列表失败，请检查 API 地址和网络连接" };
  }
}
