import { timing } from "../../context/turn-timing.js";
import { generateObject, zodSchema } from "ai";
import type { z } from "zod";
import type { ContextSource } from "../../context/sources.js";
import { prepareContextStep } from "../../context/step-budget.js";
import type { GroupHandoff } from "../../context/handoff-budget.js";
import type { ModelCapability, ReasoningEffort, TaskModelOption } from "@myagent/protocol-sdk";
import { invalidResponse, InvalidStructure, structureIssue, type StructuredContract } from "./structured-contract.js";
import { collectLocalCliText } from "../local-cli-runner.js";
import { withModelRetries } from "../retrying-model.js";
import type { RetryListener } from "../model-retry.js";
import { isProviderRoute } from "./types.js";
import type { ModelPoolState } from "./state.js";
import { routeWindow, prepareCliContext } from "./route-context.js";
import { resolveCandidateEndpoints, forEffort } from "./routing.js";
import { createLanguageModel } from "./language-model.js";
import { localCliParams } from "./cli-params.js";
import { markSuccess, markFailure, recordUsage } from "./usage.js";
import { runProviderCandidate } from "./provider-run.js";
import { terminalBudgetFailure } from "./stream-fallback.js";

/** 从本机 CLI 的纯文本回复中提取 JSON 对象（容忍 Markdown 代码块与前后解释文字） */
function extractJsonFromText(text: string): unknown {
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/);
  const candidate = (fenced ? fenced[1] : text).trim();
  const start = candidate.indexOf("{");
  const end = candidate.lastIndexOf("}");
  if (start >= 0 && end > start) {
    return JSON.parse(candidate.slice(start, end + 1));
  }
  return JSON.parse(candidate);
}

export async function generateStructuredWithFallback<T>(pool: ModelPoolState, params: {
  groupHandoff?: GroupHandoff;
  contextSources?: readonly ContextSource[];
  onRetry?: RetryListener;
  endpointId?: string;
  exactEndpoint?: boolean;
  actualModelName?: string;
  source?: TaskModelOption["source"];
  traceId: string;
  expertId: string;
  tier?: ModelCapability;
  preferredModelId?: string;
  logicalModelId?: string;
  strict?: boolean;
  reasoningEffort?: ReasoningEffort;
  schema: z.ZodType<T>;
  contract?: StructuredContract;
  system: string;
  prompt: string;
  abortSignal?: AbortSignal;
}): Promise<{ object: T; usedEndpoint: string }> {
  const candidates = forEffort(pool, resolveCandidateEndpoints(pool, {
    endpointId: params.endpointId,
    actualModelName: params.actualModelName,
    source: params.source,
    tier: params.tier ?? "reasoning",
    preferredModelId: params.preferredModelId,
    logicalModelId: params.logicalModelId,
    strict: params.strict
  }).filter(ep => !params.exactEndpoint || (ep.endpointId === params.endpointId && !isProviderRoute(ep) && ep.providerType !== "local-cli")), params.reasoningEffort);
  if (candidates.length === 0) {
    throw new Error(
      params.endpointId
        ? "本轮选定的模型不可用，请检查模型列表"
        : params.strict && params.preferredModelId
        ? `[ModelPool] 已锁定模型 "${params.preferredModelId}"，但其无可用健康通道（未配置 Key / 已禁用 / 熔断中）`
        : "[ModelPool] 无可用健康推理模型通道，请在模型池面板添加或启用 API Key"
    );
  }

  const { contract, schema: validator } = params;
  const fromText = (text: string) => {
    let raw: unknown;
    try {
      raw = extractJsonFromText(text);
      return validator.parse(raw);
    } catch (err) {
      if (!contract) throw err;
      throw structureIssue(contract, validator, JSON.stringify(raw));
    }
  };
  let lastError: unknown;
  let correctionUsed = false;
  for (const [index, ep] of candidates.entries()) {
    if (index) timing()?.fallback();
    const finishPlanning = params.expertId === "system-orchestrator" ? timing()?.plan() : undefined;
    const startTime = Date.now();
    try {
      const textSchema = isProviderRoute(ep) || ep.providerType === "local-cli";
      // Plain JSON prompts must preserve optional properties. OpenAI strict
      // mode would require nullable keys even when the parser forbids null.
      const schema = zodSchema(params.schema).jsonSchema;
      const prompt = textSchema
        ? `${params.prompt}\n\n请只输出一个符合以下 JSON Schema 的 JSON 对象，不要输出解释、Markdown 代码块或任何其他文本：\n${JSON.stringify(schema)}`
        : params.prompt;
      const prepared = !isProviderRoute(ep) && ep.providerType === "local-cli" && (params.groupHandoff || params.contextSources?.length)
        ? prepareCliContext(pool, ep, params.groupHandoff, params.system, [{ role: "user", content: prompt }], params.contextSources)
        : undefined;
      const system = prepared?.system ?? params.system;
      if (isProviderRoute(ep)) {
        const providerResult = await runProviderCandidate(pool, ep, {
          system, prompt, groupHandoff: params.groupHandoff, contextSources: params.contextSources,
          temperature: 0.1,
          tools: {},
          maxSteps: 1,
          abortSignal: params.abortSignal,
          onRetry: params.onRetry,
          traceId: params.traceId,
          expertId: params.expertId,
          startedAt: startTime
        });
        const object = fromText(providerResult.text);
        return { object, usedEndpoint: ep.endpointId };
      }
      if (ep.providerType === "local-cli") {
        // 本机 CLI 无原生结构化输出：以 JSON Schema 约束提示 + 文本提取 + zod 强校验兜底
        const res = await collectLocalCliText(
          localCliParams(ep, {
            system, prompt,
            abortSignal: params.abortSignal,
            ephemeral: true
          })
        );
        const object = fromText(res.text);
        markSuccess(ep);
        recordUsage(ep, {
          traceId: params.traceId, expertId: params.expertId,
          inputTokens: res.usage.promptTokens, outputTokens: res.usage.completionTokens,
          latencyMs: Date.now() - startTime, success: true
        });
        return { object, usedEndpoint: ep.endpointId };
      }

      // Only SDK object generation is tool-free and safe to re-plan. Never
      // replay a CLI process, provider tool, approval, or executed task step.
      const adapter = createLanguageModel(pool, ep, params.reasoningEffort);
      let correction = "";
      for (;;) {
        const admission = await prepareContextStep({
          system: system + correction, contextSources: params.contextSources,
          toolsDescription: contract ? { name: contract.name, description: contract.description, schema } : schema,
          messages: [{ role: "user", content: prompt }],
          contextWindow: routeWindow(pool, ep), groupHandoff: params.groupHandoff, signal: params.abortSignal,
          summarize: async () => { throw new Error("规划请求没有可摘要的历史"); }
        });
        params.abortSignal?.throwIfAborted();
        const started = Date.now();
        const usage = (actual: { promptTokens: number; completionTokens: number } | undefined, success: boolean) =>
          recordUsage(ep, {
            traceId: params.traceId, expertId: params.expertId,
            inputTokens: actual?.promptTokens ?? 0, outputTokens: actual?.completionTokens ?? 0,
            latencyMs: Date.now() - started, success
          });
        try {
          const res = await generateObject({
            model: withModelRetries(adapter, params.onRetry, undefined, undefined, () => admission), maxRetries: 0, schema: params.schema,
            ...(contract ? { schemaName: contract.name, schemaDescription: contract.description } : {}),
            system: admission.system, prompt, temperature: 0.1,
            abortSignal: params.abortSignal
          });
          params.abortSignal?.throwIfAborted();
          markSuccess(ep);
          usage(res.usage, true);
          return { object: res.object as T, usedEndpoint: ep.endpointId };
        } catch (err) {
          params.abortSignal?.throwIfAborted();
          if (!contract || !invalidResponse(err)) throw err;
          usage(err.usage, false);
          const failure = structureIssue(contract, validator, err.text);
          if (correctionUsed || err.finishReason === "content-filter" || err.finishReason === "error") throw failure;
          correctionUsed = true;
          correction = `\n\n前一份输出未通过结构校验（${failure.detail}）。${contract.correction}`;
          params.onRetry?.({ phase: "structure", reason: failure.detail, delayMs: 0, attempt: 1, limit: 1 });
        }
      }
    } catch (err) {
      // A rejected plan is not a sick endpoint. Never send a malformed plan
      // to a different model or silently change a user-selected route.
      if (err instanceof InvalidStructure) throw err;
      // 用户取消：立即上抛，不再降级尝试其他通道，也不计入通道故障
      if (params.abortSignal?.aborted || terminalBudgetFailure(err, params)) throw err;
      lastError = err;
      markFailure(ep, err);
    } finally { finishPlanning?.(); }
  }
  throw lastError;
}
