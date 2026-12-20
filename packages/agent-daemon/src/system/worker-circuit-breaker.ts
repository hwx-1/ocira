/**
 * Worker 派发连续失败熔断器（对标 Orca 3-failure Dispatch circuit breaker）。
 *
 * 规则与 Orca 保持一致：
 * - 同一目标（如群内某 Bot / 任务板条目 / Run Task）连续启动/派发失败达到 3 次时自动触发 `circuit_broken`；
 * - 熔断后自动派发/自动重试立即停止，避免死循环耗尽额度或反复污染工作树；
 * - 仅当用户显式发起新一轮人工指令或显式 reopen 时，开启新的计数序列（保留历史熔断次数以便审计）。
 */

export const MAX_CONSECUTIVE_DISPATCH_FAILURES = 3;

export interface CircuitBreakerState {
  key: string;
  consecutiveFailures: number;
  totalFailures: number;
  broken: boolean;
  lastError: string | null;
  trippedAt: number | null;
  reopenedCount: number;
}

export class WorkerCircuitBreaker {
  private readonly states = new Map<string, CircuitBreakerState>();

  constructor(private readonly threshold = MAX_CONSECUTIVE_DISPATCH_FAILURES) {}

  public inspect(key: string): CircuitBreakerState {
    const existing = this.states.get(key);
    if (existing) return { ...existing };
    return {
      key,
      consecutiveFailures: 0,
      totalFailures: 0,
      broken: false,
      lastError: null,
      trippedAt: null,
      reopenedCount: 0
    };
  }

  public isBroken(key: string): boolean {
    return this.states.get(key)?.broken === true;
  }

  public recordFailure(key: string, reason: string, now = Date.now()): CircuitBreakerState {
    const current = this.states.get(key) ?? {
      key,
      consecutiveFailures: 0,
      totalFailures: 0,
      broken: false,
      lastError: null,
      trippedAt: null,
      reopenedCount: 0
    };
    current.consecutiveFailures += 1;
    current.totalFailures += 1;
    current.lastError = reason.slice(0, 240);
    if (!current.broken && current.consecutiveFailures >= this.threshold) {
      current.broken = true;
      current.trippedAt = now;
    }
    this.states.set(key, current);
    return { ...current };
  }

  public recordSuccess(key: string): CircuitBreakerState {
    const current = this.states.get(key);
    if (!current) return this.inspect(key);
    current.consecutiveFailures = 0;
    current.broken = false;
    current.lastError = null;
    current.trippedAt = null;
    this.states.set(key, current);
    return { ...current };
  }

  /** 用户显式重新派发或人工恢复：清零当前连续失败计数并解除熔断，保留总失败与重开审计计数。 */
  public reopen(key: string): CircuitBreakerState {
    const current = this.states.get(key);
    if (!current) return this.inspect(key);
    if (current.broken || current.consecutiveFailures > 0) {
      current.reopenedCount += 1;
    }
    current.consecutiveFailures = 0;
    current.broken = false;
    current.trippedAt = null;
    this.states.set(key, current);
    return { ...current };
  }

  public clear(key: string): void {
    this.states.delete(key);
  }
}
