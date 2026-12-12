import { describe, expect, it, vi } from "vitest";
import { Harness, HarnessService, type HarnessContext } from "./harness.js";

describe("DeepSeek Harness 响应式依赖注入与作用域生命周期", () => {
  it("支持先挂载消费方（pending），提供方挂载后自动激活，卸载级联回退并在热替换后自动重激活", async () => {
    const harness = new Harness();
    const events: string[] = [];

    const consumerScope = harness.plugin({
      name: "consumer",
      inject: ["greeter"],
      apply(ctx) {
        const greeter = ctx.greeter as { greet: (name: string) => string };
        events.push(`active:${greeter.greet("world")}`);
        ctx.effect(() => {
          events.push("consumer:cleanup");
        });
      }
    });

    await harness.flush();
    expect(consumerScope.status).toBe("pending");
    expect(events).toEqual([]);

    const providerV1 = harness.plugin({
      name: "greeter-provider",
      apply(ctx) {
        ctx.provide("greeter", { greet: (n: string) => `v1:${n}` });
      }
    });
    await harness.flush();
    expect(providerV1.status).toBe("active");
    expect(consumerScope.status).toBe("active");
    expect(events).toEqual(["active:v1:world"]);

    // 热替换提供方：消费方应先清理旧副作用并回退 pending，再自动重新激活到 v2
    await harness.replace("greeter-provider", {
      name: "greeter-provider",
      apply(ctx) {
        ctx.provide("greeter", { greet: (n: string) => `v2:${n}` });
      }
    });

    expect(consumerScope.status).toBe("active");
    expect(events).toEqual(["active:v1:world", "consumer:cleanup", "active:v2:world"]);

    await harness.shutdown();
    expect(events).toEqual(["active:v1:world", "consumer:cleanup", "active:v2:world", "consumer:cleanup"]);
  });

  it("支持 HarnessService 类插件、ctx.plugin 嵌套挂载与 scope.update 配置热更新", async () => {
    const harness = new Harness();
    const stopSpy = vi.fn();
    const observedConfigs: number[] = [];

    class CounterService extends HarnessService<{ step: number }> {
      public value = 0;

      constructor(ctx: HarnessContext, config: { step: number }) {
        super(ctx, "counter", true, config);
      }

      public override start(): void {
        observedConfigs.push(this.config.step);
      }

      public inc(): number {
        this.value += this.config.step;
        return this.value;
      }

      public override stop(): void {
        stopSpy();
      }
    }

    const scope = harness.plugin(CounterService, { step: 2 });
    await harness.flush();

    expect(scope.status).toBe("active");
    const counter = harness.ctx.counter as CounterService;
    expect(counter.inc()).toBe(2);
    expect(counter.inc()).toBe(4);

    // 热更新配置
    await scope.update({ step: 10 });
    expect(stopSpy).toHaveBeenCalledTimes(1);
    const updated = harness.ctx.counter as CounterService;
    expect(updated.inc()).toBe(10);
    expect(observedConfigs).toEqual([2, 10]);

    await scope.dispose();
    expect(stopSpy).toHaveBeenCalledTimes(2);
    expect(harness.getService("counter")).toBeUndefined();
  });

  it("支持 ctx.extend 与 ctx.isolate 子树隔离，不污染根上下文", async () => {
    const harness = new Harness();
    harness.provide("sandbox", { mode: "root" });

    let seenInIsolated: unknown;
    let seenExtra: unknown;

    harness.plugin({
      name: "subagent-host",
      apply(ctx) {
        const isolated = ctx.isolate(["sandbox"]).extend({ taskId: "task-42" });
        isolated.plugin({
          name: "subagent-worker",
          apply(workerCtx) {
            workerCtx.provide("sandbox", { mode: "isolated-worker" });
            seenInIsolated = workerCtx.sandbox;
            seenExtra = workerCtx.taskId;
          }
        });
      }
    });
    await harness.flush();

    expect(seenInIsolated).toEqual({ mode: "isolated-worker" });
    expect(seenExtra).toBe("task-42");
    expect(harness.getService("sandbox")).toEqual({ mode: "root" });
    expect(harness.ctx.taskId).toBeUndefined();
  });

  it("支持 parallel / serial / bail / waterfall 事件管道与故障隔离", async () => {
    const harness = new Harness();

    harness.plugin({
      name: "p1",
      apply(ctx) {
        ctx.on("pipe", (v: string) => `${v}->p1`);
        ctx.on("route", (x: number) => (x > 10 ? "p1-handled" : undefined));
      }
    });
    harness.plugin({
      name: "p2",
      apply(ctx) {
        ctx.on("pipe", async (v: string) => `${v}->p2`);
        ctx.on("route", () => "p2-fallback");
      }
    });
    const broken = harness.plugin({
      name: "broken",
      apply(ctx) {
        ctx.provide("partial", true);
        throw new Error("init failed");
      }
    });

    await harness.flush();
    expect(broken.status).toBe("error");
    expect(broken.lastError).toContain("init failed");
    expect(harness.getService("partial")).toBeUndefined();

    expect(await harness.ctx.waterfall("pipe", "start")).toBe("start->p1->p2");
    expect(await harness.ctx.bail("route", 20)).toBe("p1-handled");
    expect(await harness.ctx.bail("route", 5)).toBe("p2-fallback");
    expect(await harness.ctx.serial("route", 5)).toEqual([undefined, "p2-fallback"]);
  });
});
