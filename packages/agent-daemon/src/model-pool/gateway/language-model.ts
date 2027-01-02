import { createOpenAI } from "@ai-sdk/openai";
import { createAnthropic } from "@ai-sdk/anthropic";
import { createGoogleGenerativeAI } from "@ai-sdk/google";
import { createAzure } from "@ai-sdk/azure";
import { createAmazonBedrock } from "@ai-sdk/amazon-bedrock";
import type { LanguageModelV1 } from "ai";
import type { ReasoningEffort } from "@myagent/protocol-sdk";
import { createGeminiFetch, createOfficialModelFetch, createResponsesFetch } from "../official-fetch.js";
import { usesNativeResponses, withReasoningEffort } from "../reasoning-effort.js";
import { createCompatibleReasoningFetch } from "../reasoning-fetch.js";
import type { ProviderEndpoint } from "./types.js";
import { platformWire } from "./platform-wire.js";
import type { ModelPoolState } from "./state.js";

export function createLanguageModel(pool: ModelPoolState, ep: ProviderEndpoint, effort?: ReasoningEffort): LanguageModelV1 {
  if (ep.providerType === "anthropic") {
    const anthropic = createAnthropic({
      apiKey: ep.platformFetch ? "platform-session" : ep.apiKey, baseURL: ep.baseUrl,
      fetch: platformWire(ep.platformFetch, ep.actualModelName)
    });
    return anthropic(ep.actualModelName);
  }
  if (ep.providerType === "google") {
    const google = createGoogleGenerativeAI({ apiKey: ep.apiKey, baseURL: ep.baseUrl, fetch: createGeminiFetch() });
    return google(ep.actualModelName);
  }
  if (ep.providerType === "azure") {
    const azure = createAzure({
      apiKey: ep.apiKey,
      resourceName: ep.extraConfig?.azureResourceName,
      baseURL: ep.baseUrl ? `${ep.baseUrl.replace(/\/+$/, "")}/openai` : undefined,
      apiVersion: ep.extraConfig?.azureApiVersion
    });
    return azure(ep.actualModelName);
  }
  if (ep.providerType === "bedrock") {
    const bedrock = createAmazonBedrock({
      region: ep.extraConfig?.bedrockRegion,
      accessKeyId: ep.extraConfig?.bedrockAccessKeyId,
      secretAccessKey: ep.extraConfig?.bedrockSecretAccessKey,
      sessionToken: ep.extraConfig?.bedrockSessionToken
    });
    return bedrock(ep.actualModelName);
  }
  if (ep.providerType === "local-cli") {
    // local-cli 通道由本机 Agent CLI 执行器处理（见 local-agents.ts），不经 LLM SDK
    throw new Error(`通道 ${ep.endpointId} 为 local-cli 类型，请使用本机 CLI 执行链路`);
  }
  if (ep.providerType === "official-cloud") {
    // 云网关通道：平台厂商 Key 不落本地，每次请求现取云账号 accessToken（临期自动续期）
    const protocol = pool.cloudModels.get(ep.logicalModelId)?.protocol ?? "chat-completions";
    const fetch = withReasoningEffort(createOfficialModelFetch(protocol, ep.actualModelName), protocol, effort);
    if (protocol === "gemini") {
      const google = createGoogleGenerativeAI({ apiKey: "cloud-session", baseURL: `${ep.baseUrl}/gemini`, fetch });
      return google(ep.actualModelName);
    }
    const openai = createOpenAI({
      apiKey: "cloud-session",
      baseURL: ep.baseUrl,
      compatibility: "compatible",
      fetch
    });
    return protocol === "responses" ? openai.responses(ep.actualModelName) : openai(ep.actualModelName);
  }
  if (ep.platformFetch) {
    // The connection injects its credential into a fixed destination, including for SDK retries.
    return createOpenAI({
      apiKey: "platform-session", baseURL: ep.baseUrl, compatibility: "compatible",
      fetch: withReasoningEffort(ep.platformFetch, "chat-completions", effort)
    }).chat(ep.actualModelName);
  }
  const nativeResponses = usesNativeResponses(ep);
  const openai = createOpenAI({
    apiKey: ep.apiKey,
    baseURL: ep.baseUrl,
    compatibility: "compatible",
    fetch: nativeResponses
      ? withReasoningEffort(createResponsesFetch(ep.actualModelName), "responses", effort)
      : withReasoningEffort(createCompatibleReasoningFetch(), "chat-completions", effort)
  });
  return nativeResponses ? openai.responses(ep.actualModelName) : openai(ep.actualModelName);
}
