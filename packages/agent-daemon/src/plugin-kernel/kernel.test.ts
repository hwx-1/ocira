import { describe, expect, it, vi } from "vitest";
import {
  PLUGIN_MANIFEST_SCHEMA_VERSION,
  PluginManifestSchema,
  type PluginManifest
} from "@myagent/protocol-sdk/plugin-kernel";
import { PluginKernel } from "./kernel.js";
import type { PluginContext, PluginDefinition } from "./types.js";
import { isApiCompatible, satisfiesVersion } from "./semver.js";

function manifest(id: string, overrides: Partial<PluginManifest> = {}): PluginManifest {
  return PluginManifestSchema.parse({
    schemaVersion: PLUGIN_MANIFEST_SCHEMA_VERSION,
    id,
    name: id,
    version: "1.0.0",
    description: "",
    kinds: ["tool"],
    provides: ["tools"],
    apiVersion: "1.0.0",
    ...overrides
  });
}

function plugin(id: string, apply: (ctx: PluginContext) => void | Promise<void>, overrides: Partial<PluginManifest> = {}): PluginDefinition {
  return { manifest: manifest(id, overrides), apply };
}

describe("PluginKernel 依赖与版本", () => {
  it("按 providesServices/inject 拓扑排序并启动", async () => {
    const kernel = new PluginKernel();
    const started: string[] = [];
    kernel.register({
      manifest: manifest("provider"),
      providesServices: ["models"],
      apply: (ctx) => {
        started.push("provider");
        ctx.provide("models", { id: "mock" });
      }
    });
    kernel.register(plugin("consumer", (ctx) => {
      started.push("consumer");
      expect(ctx.requireService<{ id: string }>("models").id).toBe("mock");
    }, { inject: ["models"] }));

    expect(kernel.resolveStartupOrder()).toEqual(["provider", "consumer"]);
    await kernel.startAll();
    expect(started).toEqual(["provider", "consumer"]);
    expect(kernel.snapshot("consumer")?.status).toBe("running");
  });

  it("拒绝缺失服务、循环插件依赖和不兼容 API", () => {
    const missing = new PluginKernel();
    missing.register(plugin("a", () => undefined, { inject: ["not-there"] }));
    expect(() => missing.resolveStartupOrder()).toThrow(/缺少服务 not-there/);

    const cycle = new PluginKernel();
    cycle.register(plugin("a", () => undefined, { depends: [{ id: "b" }] }));
    cycle.register(plugin("b", () => undefined, { depends: [{ id: "a" }] }));
    expect(() => cycle.resolveStartupOrder()).toThrow(/循环/);

    const incompatible = new PluginKernel();
    expect(() => incompatible.register(plugin("old", () => undefined, { apiVersion: "2.0.0" }))).toThrow(/API/);
  });

  it("版本范围与扩展点 major 兼容判断符合 fail-closed", () => {
    expect(satisfiesVersion("1.4.2", "^1.2.0")).toBe(true);
    expect(satisfiesVersion("2.0.0", "^1.2.0")).toBe(false);
    expect(satisfiesVersion("1.2.9", "~1.2.0")).toBe(true);
    expect(satisfiesVersion("1.3.0", "~1.2.0")).toBe(false);
    expect(satisfiesVersion("1.9.0", "1.x")).toBe(true);
    expect(satisfiesVersion("1.9.0", ">=1.2.0")).toBe(true);
    expect(satisfiesVersion("not-version", "*")).toBe(false);
    expect(isApiCompatible("1.8.0", "1.2.0")).toBe(true);
    expect(isApiCompatible("1.0.0", "1.2.0")).toBe(false);
    expect(isApiCompatible("2.0.0", "1.0.0")).toBe(false);
  });
});

describe("PluginKernel 生命周期与故障隔离", () => {
  it("stop 清理扩展、服务、事件和 effect，重启不重复注册", async () => {
    const kernel = new PluginKernel();
    const dispose = vi.fn();
    let received = 0;
    let ctxRef: PluginContext | undefined;
    kernel.register({
      manifest: manifest("tool"),
      providesServices: ["greeter"],
      apply: (ctx) => {
        ctxRef = ctx;
        ctx.provide("greeter", { hello: true });
        ctx.registerExtension("tools", { name: "demo" });
        ctx.on("demo.event", () => { received += 1; });
        ctx.effect(dispose);
      }
    });

    await kernel.start("tool");
    ctxRef!.emit("demo.event", {});
    expect(received).toBe(1);
    expect(kernel.getExtensions("tools")).toHaveLength(1);

    await kernel.stop("tool");
    expect(dispose).toHaveBeenCalledTimes(1);
    expect(kernel.getService("greeter")).toBeUndefined();
    expect(kernel.getExtensions("tools")).toHaveLength(0);
    ctxRef!.emit("demo.event", {});
    expect(received).toBe(1);

    await kernel.restart("tool");
    expect(kernel.getExtensions("tools")).toHaveLength(1);
    expect(kernel.getService("greeter")).toBeDefined();
    expect(dispose).toHaveBeenCalledTimes(1);
    await kernel.shutdown();
    expect(dispose).toHaveBeenCalledTimes(2);
    expect(kernel.getExtensions("tools")).toHaveLength(0);
  });

  it("apply 抛错只将自身标记 error，其他插件仍运行且已注册资源被回收", async () => {
    const kernel = new PluginKernel();
    const dispose = vi.fn();
    kernel.register(plugin("bad", (ctx) => {
      ctx.provide("partial", true);
      ctx.effect(dispose);
      throw new Error("boom");
    }));
    kernel.register(plugin("good", () => undefined));
    await kernel.startAll();

    expect(kernel.snapshot("bad")?.status).toBe("error");
    expect(kernel.snapshot("bad")?.lastError).toContain("boom");
    expect(kernel.snapshot("good")?.status).toBe("running");
    expect(kernel.getService("partial")).toBeUndefined();
    expect(dispose).toHaveBeenCalledTimes(1);
    expect(kernel.snapshot("bad")?.diagnostics[0].code).toBe("PLUGIN_APPLY_FAILED");
  });
});
