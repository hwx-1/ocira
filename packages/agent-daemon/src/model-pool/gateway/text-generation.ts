import { sanitizeModelToolNames } from "../tool-names.js";
import { timing } from "../../context/turn-timing.js";
import { generateText, type CoreTool } from "ai";
import type { ModelCapability, TaskModelOption } from "@myagent/protocol-sdk";
import { daemonDb } from "../../db/sqlite.js";
import { collectLocalCliText } from "../local-cli-runner.js";
import { withModelRetries } from "../retrying-model.js";
import type { RetryListener } from "../model-retry.js";
import { isProviderRoute } from "./types.js";
import type { ModelPoolState } from "./state.js";
import { resolveCandidateEndpoints } from "./routing.js";
import { createLanguageModel } from "./language-model.js";
import { localCliParams } from "./cli-params.js";
import { markSuccess, markFailure } from "./usage.js";
import { runProviderCandidate } from "./provider-run.js";
import { terminalBudgetFailure } from "./stream-fallback.js";

export async function generateWithFallback(pool: ModelPoolState, params: {
  abortSignal?: AbortSignal;
  onRetry?: RetryListener;
  traceId: string;
  expertId: string;
  tier?: ModelCapability;
  preferredModelId?: string;
  logicalModelId?: string;
  strict?: boolean;
  /** A plugin may only use the task's selected API route, never a local CLI or another plugin. */
  pluginRoute?: { endpointId?: string; actualModelName?: string; source?: TaskModelOption["source"] };
  system: string;
  prompt: string;
  temperature?: number;
  tools?: Record<string, CoreTool>;
  maxSteps?: number;
}) {
  params = { ...params, tools: sanitizeModelToolNames(params.tools) };
  const hasTools = Boolean(params.tools && Object.keys(params.tools).length > 0);
  const candidates = resolveCandidateEndpoints(pool, {
    ...params.pluginRoute,
    tier: params.tier,
    preferredModelId: params.preferredModelId,
    logicalModelId: params.logicalModelId,
    strict: params.strict,
    requiredCapability: hasTools ? "tool_use" : undefined
  }).filter(ep => !params.pluginRoute || (!isProviderRoute(ep) && ep.providerType !== "local-cli" &&
    (!params.pluginRoute.endpointId || ep.endpointId === params.pluginRoute.endpointId) &&
    (!(params.preferredModelId ?? params.logicalModelId) || ep.logicalModelId === (params.preferredModelId ?? params.logicalModelId))))
    .filter((ep) => !hasTools || isProviderRoute(ep) || ep.providerType !== "local-cli");

  if (candidates.length === 0) {
    throw new Error(
      hasTools && params.strict && params.preferredModelId?.startsWith("local-")
        ? "[ModelPool] 本机 CLI 通道不支持平台工具调用（沙箱执行），请选择平台模型池模型执行该任务"
        : "[ModelPool] 无可用健康模型通道"
    );
  }

  let lastError: unknown;
  for (const [index, ep] of candidates.entries()) {
    if (index) timing()?.fallback();
    const startTime = Date.now();
    try {
      if (isProviderRoute(ep)) {
        const providerResult = await runProviderCandidate(pool, ep, {
          system: params.system,
          prompt: params.prompt,
          temperature: params.temperature,
          tools: params.tools,
          maxSteps: params.maxSteps,
          abortSignal: params.abortSignal,
          onRetry: params.onRetry,
          traceId: params.traceId,
          expertId: params.expertId,
          startedAt: startTime
        });
        return { text: providerResult.text, steps: [], usedEndpoint: ep.endpointId };
      }
      if (ep.providerType === "local-cli") {
        const res = await collectLocalCliText(localCliParams(ep, { system: params.system, prompt: params.prompt, ephemeral: true, abortSignal: params.abortSignal }));
        markSuccess(ep);
        daemonDb.recordUsage({
          traceId: params.traceId,
          expertId: params.expertId,
          logicalModelId: ep.logicalModelId,
          endpointId: ep.endpointId,
          inputTokens: res.usage.promptTokens,
          outputTokens: res.usage.completionTokens,
          latencyMs: Date.now() - startTime,
          isSuccess: true
        });
        return { text: res.text, steps: [], usedEndpoint: ep.endpointId };
      }
      const model = createLanguageModel(pool, ep);
      const res = await generateText({
        model: withModelRetries(model, params.onRetry),
        maxRetries: 0,
        abortSignal: params.abortSignal,
        system: params.system,
        prompt: params.prompt,
        temperature: params.temperature ?? 0.2,
        tools: params.tools,
        ...(params.pluginRoute ? { maxTokens: 2048 } : {}),
        maxSteps: params.maxSteps ?? 8
      });

      markSuccess(ep);
      daemonDb.recordUsage({
        traceId: params.traceId,
        expertId: params.expertId,
        logicalModelId: ep.logicalModelId,
        endpointId: ep.endpointId,
        inputTokens: res.usage?.promptTokens ?? 0,
        outputTokens: res.usage?.completionTokens ?? 0,
        latencyMs: Date.now() - startTime,
        isSuccess: true
      });
      return { text: res.text, steps: res.steps, usedEndpoint: ep.endpointId };
    } catch (err) {
      if (params.abortSignal?.aborted || terminalBudgetFailure(err)) throw err;
      lastError = err;
      markFailure(ep, err);
      if (hasTools) throw err;
    }
  }
  throw lastError;
}
