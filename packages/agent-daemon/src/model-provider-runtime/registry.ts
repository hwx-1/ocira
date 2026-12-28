import { timing } from "../context/turn-timing.js";
import {
  providerLogicalModelId,
  redactProviderText,
  type ProviderModel,
  type ProviderStreamEvent,
  type ProviderUsage,
  PROVIDER_MODEL_PREFIX
} from "./protocol.js";
import type { ProviderChild, ProviderChildConfig } from "./runtime.js";
import { ModelRetryBudget, ReplayText, type RetryListener } from "../model-pool/model-retry.js";

export interface RegisteredProvider {
  providerId: string;
  child: ProviderChild;
  config: ProviderChildConfig;
  models: ProviderModel[];
  enabled: boolean;
  lastError?: string;
  consecutiveFailures: number;
  circuitOpenUntil: number;
}

export interface ProviderTaskModel {
  id: string;
  logicalModelId: string;
  displayName: string;
  source: "byok";
  actualModelName: string;
  capabilities: ProviderModel["capabilities"];
  enabled: boolean;
  available: boolean;
  unavailableReason?: string;
  providerId: string;
  contextWindow?: number;
}

/** 子进程工厂可注入，测试无需真实 Node 进程；生产使用 ProviderChild。 */
export type ProviderChildFactory = (config: ProviderChildConfig) => ProviderChild;

export class ProviderRegistry {
  private providers = new Map<string, RegisteredProvider>();

  constructor(private readonly factory: ProviderChildFactory) {}

  public async register(config: ProviderChildConfig): Promise<ProviderTaskModel[]> {
    const existing = this.providers.get(config.providerId);
    if (existing) await this.unregister(config.providerId);
    const child = this.factory(config);
    const entry: RegisteredProvider = {
      providerId: config.providerId, child, config, models: [], enabled: false,
      consecutiveFailures: 0, circuitOpenUntil: 0
    };
    this.providers.set(config.providerId, entry);
    try {
      await child.start();
      entry.models = await child.listModels();
      entry.enabled = true;
      entry.lastError = undefined;
      entry.consecutiveFailures = 0;
      entry.circuitOpenUntil = 0;
      return this.modelsFor(config.providerId);
    } catch (error) {
      entry.enabled = false;
      entry.lastError = error instanceof Error ? error.message : String(error);
      try { await child.stop(); } catch { /* best effort */ }
      throw error;
    }
  }

  public async unregister(providerId: string): Promise<void> {
    const entry = this.providers.get(providerId);
    if (!entry) return;
    entry.enabled = false;
    await entry.child.stop().catch(() => undefined);
    this.providers.delete(providerId);
  }

  public async setEnabled(providerId: string, enabled: boolean): Promise<void> {
    const entry = this.providers.get(providerId);
    if (!entry) throw new Error(`Provider 未注册: ${providerId}`);
    if (!enabled) {
      entry.enabled = false;
      entry.circuitOpenUntil = 0;
      await entry.child.stop().catch(() => undefined);
      return;
    }
    if (!entry.child.healthy) {
      try {
        await entry.child.start();
        entry.models = await entry.child.listModels();
        entry.lastError = undefined;
      } catch (error) {
        entry.lastError = error instanceof Error ? error.message : String(error);
        throw new Error(`Provider 重启失败: ${entry.lastError}`);
      }
    }
    entry.enabled = true;
    entry.consecutiveFailures = 0;
    entry.circuitOpenUntil = 0;
  }

  /** 路由层只选择启用、进程健康且未熔断的 Provider 模型。 */
  public routableModels(now = Date.now()): ProviderTaskModel[] {
    return this.taskModels(now).filter((model) => model.available);
  }

  public recordSuccess(providerId: string): void {
    const entry = this.providers.get(providerId);
    if (!entry) return;
    entry.consecutiveFailures = 0;
    entry.circuitOpenUntil = 0;
    entry.lastError = undefined;
  }

  /** 与内置通道一致：连续 3 次失败后熔断 60s；用户取消不应调用本方法。 */
  public recordFailure(providerId: string, error: unknown, now = Date.now()): void {
    const entry = this.providers.get(providerId);
    if (!entry) return;
    entry.lastError = redactProviderText(
      error instanceof Error ? error.message : String(error),
      (entry.config.secrets ?? []).concat(
        typeof (entry.config.providerConfig as { apiKey?: unknown } | undefined)?.apiKey === "string"
          ? [(entry.config.providerConfig as { apiKey: string }).apiKey]
          : []
      )
    );
    entry.consecutiveFailures += 1;
    if (entry.consecutiveFailures >= 3) entry.circuitOpenUntil = now + 60_000;
  }

  public list(): RegisteredProvider[] {
    return [...this.providers.values()];
  }

  public getByLogicalModel(logicalModelId: string): RegisteredProvider | undefined {
    if (!logicalModelId.startsWith(PROVIDER_MODEL_PREFIX)) return undefined;
    for (const entry of this.providers.values()) {
      if (!entry.enabled) continue;
      if (entry.models.some((model) => providerLogicalModelId(entry.providerId, model.id) === logicalModelId)) return entry;
    }
    return undefined;
  }

  public upstreamModelId(logicalModelId: string, providerId: string): string | undefined {
    return this.providers.get(providerId)?.models.find((model) => providerLogicalModelId(providerId, model.id) === logicalModelId)?.id;
  }

  public taskModels(now = Date.now()): ProviderTaskModel[] {
    return [...this.providers.values()].flatMap((entry) => this.modelsFor(entry.providerId, now));
  }

  public async generate(
    logicalModelId: string,
    params: {
      system?: string;
      /** Host only. Never sent to the child provider. */
      refreshSystem?: () => string;
      messages: Array<{
        role: "system" | "user" | "assistant" | "tool";
        content: string;
        toolCallId?: string;
        toolCalls?: Array<{ id: string; name: string; arguments: string }>;
      }>;
      temperature?: number;
      maxOutputTokens?: number;
      requestId?: string;
      signal?: AbortSignal;
      onRetry?: RetryListener;
      onBufferedReplay?: () => void;
      tools?: Array<{ name: string; description?: string; parameters: Record<string, unknown> }>;
    },
    onEvent?: (event: ProviderStreamEvent) => void
  ): Promise<{ events: ProviderStreamEvent[]; usage?: ProviderUsage; providerId: string; upstreamModelId: string; replacement?: string }> {
    const entry = this.getByLogicalModel(logicalModelId);
    if (!entry || entry.circuitOpenUntil > Date.now()) throw new Error("Provider 模型未启用、已停用或暂时熔断");
    const upstream = this.upstreamModelId(logicalModelId, entry.providerId);
    if (!upstream) throw new Error("Provider 模型目录已变化，请重新扫描");
    try {
      const trace = timing();
      trace?.call();
      const budget = new ModelRetryBudget(params.signal, params.onRetry);
      const text = new ReplayText(params.onBufferedReplay);
      for (let attempt = 0; ; attempt++) {
        params.signal?.throwIfAborted();
        if (!entry.enabled || !entry.child.healthy) throw new Error("Provider 已停用或进程已停止");
        const pending: ProviderStreamEvent[] = [];
        let streaming = false;
        let result;
        try {
          trace?.attempt();
          result = await entry.child.generate({
            model: upstream,
            system: params.refreshSystem?.() ?? params.system,
            messages: params.messages,
            temperature: params.temperature,
            maxOutputTokens: params.maxOutputTokens,
            // Retries use a fresh IPC id so a late cancellation cannot target the new attempt.
            requestId: attempt === 0 ? params.requestId : undefined,
            tools: params.tools
          }, {
            signal: params.signal,
            onEvent: (event) => {
              streaming = true;
              if (event.type === "text-delta" || event.type === "tool-call") trace?.mark("firstSignalMs");
              if (event.type !== "text-delta") { pending.push(event); return; }
              const delta = text.push(event.text);
              if (delta) onEvent?.({ type: "text-delta", text: delta });
            }
          });
          if (!pending.some((event) => event.type === "finish")) {
            throw Object.assign(new Error("Provider 响应缺少完成信号"), { code: "STREAM_INTERRUPTED" });
          }
        } catch (error) {
          await budget.wait(error, streaming ? "stream" : "request");
          text.restart();
          continue;
        }
        params.signal?.throwIfAborted();
        for (const event of pending) onEvent?.(event);
        this.recordSuccess(entry.providerId);
        return { ...result, providerId: entry.providerId, upstreamModelId: upstream, replacement: text.replacement };
      }
    } catch (error) {
      if (!params.signal?.aborted) this.recordFailure(entry.providerId, error);
      throw error;
    }
  }

  public async shutdown(): Promise<void> {
    await Promise.all([...this.providers.keys()].map((id) => this.unregister(id)));
  }

  private modelsFor(providerId: string, now = Date.now()): ProviderTaskModel[] {
    const entry = this.providers.get(providerId)!;
    const circuitOpen = entry.circuitOpenUntil > now;
    return entry.models.map((model) => {
      const logicalModelId = providerLogicalModelId(providerId, model.id);
      const healthy = entry.enabled && entry.child.healthy && !circuitOpen;
      return {
        id: logicalModelId,
        logicalModelId,
        displayName: model.displayName ?? model.id,
        source: "byok" as const,
        actualModelName: model.id,
        capabilities: model.capabilities,
        enabled: entry.enabled,
        available: healthy,
        unavailableReason: !entry.enabled
          ? "Provider 已停用"
          : circuitOpen
            ? `Provider 连续失败，已暂时熔断 ${Math.ceil((entry.circuitOpenUntil - now) / 1000)}s`
            : !entry.child.healthy
              ? entry.lastError ?? "Provider 不可用"
              : undefined,
        providerId,
        contextWindow: model.contextWindow
      };
    });
  }
}
