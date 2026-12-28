import { timing } from "../context/turn-timing.js";
import { wrapLanguageModel, type LanguageModelV1 } from "ai";
import { ModelRetryBudget, ReplayText, type RetryListener } from "./model-retry.js";

type ResponseStream = Awaited<ReturnType<LanguageModelV1["doStream"]>>;
type Part = ResponseStream["stream"] extends ReadableStream<infer T> ? T : never;
const IDLE_MS = 300_000;

export type SystemAdmission = { system: string; refreshSystem?: () => string };
type WirePrompt = Parameters<LanguageModelV1["doStream"]>[0]["prompt"];

/** Revalidate after backoff, just before each physical call. Replace only
 * the exact host prefix supplied to the SDK, never user/history messages. */
export function currentWirePrompt(prompt: WirePrompt, admission?: SystemAdmission): WirePrompt {
  if (!admission?.refreshSystem) return prompt;
  const fresh = admission.refreshSystem();
  if (fresh === admission.system) return prompt;
  const first = prompt[0];
  if (!admission.system || first?.role !== "system" || !first.content.startsWith(admission.system)) {
    throw new Error("记忆授权或内容已变化，无法安全更新当前请求");
  }
  const content = fresh + first.content.slice(admission.system.length);
  return content ? [{ ...first, content }, ...prompt.slice(1)] : prompt.slice(1);
}

/**
 * Retry below the AI SDK's tool executor. Some adapters yield a complete tool call
 * as soon as its JSON parses, well before the HTTP body has finished. Only release
 * those calls once this response is complete. A failed attempt owns no side effects.
 */
export function withModelRetries(model: LanguageModelV1, onRetry?: RetryListener,
  onReplacement?: (text: string) => void, onBufferedReplay?: () => void, admission?: () => SystemAdmission | undefined): LanguageModelV1 {
  return wrapLanguageModel({
    model,
    middleware: {
      wrapGenerate: ({ params, model }) => {
        const trace = timing();
        trace?.call();
        return new ModelRetryBudget(params.abortSignal, onRetry).run(async () => {
          trace?.attempt();
          const timeout = AbortSignal.timeout(IDLE_MS);
          try {
            return await model.doGenerate({ ...params, prompt: currentWirePrompt(params.prompt, admission?.()), abortSignal: params.abortSignal ? AbortSignal.any([params.abortSignal, timeout]) : timeout });
          } catch (error) { throw timeout.aborted ? timeout.reason : error; }
        });
      },
      async wrapStream({ params, model }) {
        const trace = timing();
        trace?.call();
        const cancelled = new AbortController();
        const signal = params.abortSignal ? AbortSignal.any([params.abortSignal, cancelled.signal]) : cancelled.signal;
        const budget = new ModelRetryBudget(signal, onRetry);
        const replay = new ReplayText(onReplacement && onBufferedReplay);
        const connect = () => budget.run(async () => {
          trace?.attempt();
          const idle = new AbortController();
          const expire = () => idle.abort(new DOMException("模型连接超时", "TimeoutError"));
          const timer = setTimeout(expire, IDLE_MS);
          try {
            const response = await model.doStream({ ...params, prompt: currentWirePrompt(params.prompt, admission?.()), abortSignal: AbortSignal.any([signal, idle.signal]) });
            trace?.relay(response.rawResponse?.headers?.["server-timing"]);
            return { response, idle };
          } catch (error) {
            throw idle.signal.aborted ? idle.signal.reason : error;
          } finally { clearTimeout(timer); }
        });
        const first = await connect();
        let reader: ReadableStreamDefaultReader<Part> | undefined;
        const stream = new ReadableStream<Part>({
          async start(controller) {
            let attempt = first;
            for (;;) {
              const pending: Part[] = [];
              let finish: Extract<Part, { type: "finish" }> | undefined;
              reader = attempt.response.stream.getReader();
              const idle = attempt.idle;
              const stopReading = () => { void reader?.cancel().catch(() => undefined); };
              signal.addEventListener("abort", stopReading, { once: true });
              const timer = setTimeout(() => {
                idle.abort(new DOMException("模型响应超时", "TimeoutError"));
                stopReading();
              }, IDLE_MS);
              try {
                signal.throwIfAborted();
                for (;;) {
                  const { done, value } = await reader.read();
                  signal.throwIfAborted();
                  idle.signal.throwIfAborted();
                  if (done) break;
                  timer.refresh();
                  if (value.type === "error") throw value.error;
                  if (value.type === "text-delta" || value.type === "reasoning" || value.type === "tool-call" || value.type === "tool-call-delta") {
                    trace?.mark("firstSignalMs");
                  }
                  if (value.type === "finish") finish = value;
                  else if (value.type === "tool-call" || value.type === "tool-call-delta") pending.push(value);
                  else if (value.type === "text-delta") {
                    const textDelta = replay.push(value.textDelta);
                    if (textDelta) controller.enqueue({ ...value, textDelta });
                  } else controller.enqueue(value);
                }
                if (!finish || finish.finishReason === "unknown") {
                  throw Object.assign(new Error("模型响应缺少完成信号"), { code: "STREAM_INTERRUPTED" });
                }
                if (finish.finishReason === "error") throw new Error("模型返回了错误结束信号");
              } catch (error) {
                clearTimeout(timer);
                void reader.cancel().catch(() => undefined);
                await budget.wait(idle.signal.aborted ? idle.signal.reason : error, "stream");
                replay.restart();
                attempt = await connect();
                continue;
              } finally {
                signal.removeEventListener("abort", stopReading);
                clearTimeout(timer);
                reader.releaseLock();
                reader = undefined;
              }
              // No retry around delivery to the SDK or around actual tool execution.
              if (replay.replacement !== undefined) onReplacement?.(replay.replacement);
              if (finish.finishReason === "tool-calls" || finish.finishReason === "stop") {
                for (const call of pending) controller.enqueue(call);
              }
              controller.enqueue(finish);
              controller.close();
              return;
            }
          },
          cancel(reason) {
            cancelled.abort(reason);
          }
        });
        return { ...first.response, stream };
      }
    }
  });
}
