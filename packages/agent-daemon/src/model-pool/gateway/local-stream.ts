import { timing } from "../../context/turn-timing.js";
import { createHash } from "node:crypto";
import { isContextBudgetError } from "../../context/compaction.js";
import { runLocalCliStream } from "../local-cli-runner.js";
import type {
  ProviderEndpoint,
  ModelUsage,
  ModelStreamPart,
  StreamWithFallbackParams,
  ModelStream
} from "./types.js";
import type { ModelPoolState } from "./state.js";
import { prepareCliContext } from "./route-context.js";
import { localCliParams } from "./cli-params.js";
import { markSuccess, markFailure, recordUsage } from "./usage.js";

export function localStream(pool: ModelPoolState, ep: ProviderEndpoint, params: StreamWithFallbackParams): ModelStream {
  if (params.groupHandoff || params.contextSources?.length) {
    try {
      const prepared = prepareCliContext(pool, ep, params.groupHandoff, params.system,
        params.messages ?? [{ role: "user", content: params.prompt ?? "" }], params.contextSources);
      const { getCliSessionId, onCliSessionId } = params;
      const resumeChat = !params.groupHandoff && params.contextOwner?.[0] === "chat"
        && !params.ephemeral && getCliSessionId && onCliSessionId;
      // Capacity may change even when the source list is identical. An old
      // CLI thread may keep data that did not fit this step. Compare the
      // actual fitted suffix too, using a single stored slot per CLI.
      const prefix = createHash("sha256").update(prepared.system.slice(params.system.length)).digest("hex") + ":";
      params = { ...params, system: prepared.system, ephemeral: !resumeChat,
        ...(resumeChat && {
          getCliSessionId: (key: string) => {
            const cached = getCliSessionId(key);
            return cached?.startsWith(prefix) ? cached.slice(prefix.length) : undefined;
          },
          onCliSessionId: (key: string, id: string) => onCliSessionId(key, prefix + id)
        }),
        messages: params.messages ? prepared.messages : undefined };
    } catch (error) {
      // The first route is constructed synchronously by the Auto wrapper.
      // Return the error as a stream event so it can consider another allowed
      // route before any model/tool/process starts, as on transport failures.
      if (!isContextBudgetError(error)) throw error;
      const usage = Promise.reject<ModelUsage>(error);
      usage.catch(() => undefined);
      return {
        usage,
        textStream: (async function* (): AsyncIterable<string> { throw error; })(),
        fullStream: (async function* (): AsyncIterable<ModelStreamPart> { yield { type: "error", error }; })()
      };
    }
  }
  params.onRoute?.({ endpointId: ep.endpointId, logicalModelId: ep.logicalModelId, toolEventsObservable: false });
  const startTime = Date.now();
  // A writable CLI can perform side effects before emitting text. Never
  // silently fall back to a different model after it has started.
  if (params.allowWrite && params.cwd) params.onCandidateCommit?.();
  const local = runLocalCliStream(localCliParams(ep, params));
  const record = (success: boolean, inputTokens = 0, outputTokens = 0) => {
    if (params.abortSignal?.aborted) return;
    if (success) markSuccess(ep);
    else markFailure(ep);
    recordUsage(ep, {
      traceId: params.traceId,
      expertId: params.expertId,
      inputTokens,
      outputTokens,
      latencyMs: Date.now() - startTime,
      success
    });
  };
  const usage = local.usage.then((u) => {
    record(true, u.promptTokens, u.completionTokens);
    return { ...u, totalTokens: u.promptTokens + u.completionTokens };
  }, (err) => {
    record(false);
    throw err;
  });
  usage.catch(() => undefined);
  // 与 ai SDK fullStream 对齐的最小子集：text-delta / error / finish（ws-server 消费）
  async function* fullStream(): AsyncIterable<
    | { type: "text-delta"; textDelta: string }
    | { type: "error"; error: unknown }
    | { type: "finish"; usage: { promptTokens: number; completionTokens: number; totalTokens: number } }
  > {
    try {
      for await (const chunk of local.textStream) {
        if (chunk) timing()?.mark("firstSignalMs");
        yield { type: "text-delta", textDelta: chunk };
      }
      yield { type: "finish", usage: await usage };
    } catch (err) {
      yield { type: "error", error: err };
    }
  }
  return { textStream: local.textStream, fullStream: fullStream(), usage };
}
