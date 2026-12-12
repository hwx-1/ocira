import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { DshRuntime } from "./runtime.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const composed = path.join(here, "fixtures/harness-composed.mjs");
const runtimes: DshRuntime[] = [];

afterEach(async () => {
  await Promise.all(runtimes.splice(0).map((runtime) => runtime.shutdown()));
});

describe("DSH 子进程 Harness 完整插件组合能力", () => {
  it("支持子进程内嵌套 ctx.plugin / provide / 响应式 inject / waterfall / bail / skills 注册与 inspect", async () => {
    const runtime = new DshRuntime();
    runtimes.push(runtime);

    const entry = await runtime.start("dsh-composed", {
      entry: composed,
      inject: ["tools", "skills", "config"],
      config: { prefix: "CORE" }
    });

    expect(entry.tools.map((t) => t.name)).toEqual(["harness_format"]);
    expect(entry.skills).toEqual([
      {
        name: "harness-guide",
        description: "DSH composed skill",
        content: "# Harness Guide\nUse harness_format tool.",
        tags: ["dsh", "harness"]
      }
    ]);

    const toolRes = await runtime.callTool("dsh-composed", "harness_format", { text: "hello" }) as {
      result: { formatted: string; prefix: string };
    };
    expect(toolRes.result).toEqual({ formatted: "[CORE] HELLO", prefix: "CORE" });

    const piped = await runtime.waterfall("dsh-composed", "prompt:transform", "world");
    expect(piped).toBe("[CORE] WORLD");

    expect(await runtime.bail("dsh-composed", "policy:check", "allow-me")).toEqual({ ok: true });
    expect(await runtime.bail("dsh-composed", "policy:check", "unknown")).toBeUndefined();

    const inspected = await runtime.inspect("dsh-composed");
    expect(inspected.harness?.activeCount).toBeGreaterThanOrEqual(3);
    expect(inspected.harness?.pendingCount).toBe(0);
    expect(inspected.harness?.services).toContain("formatter");
    expect(inspected.tools).toEqual(["harness_format"]);
    expect(inspected.skills).toHaveLength(1);

    await runtime.cleanup("dsh-composed");
    expect(await runtime.status("dsh-composed")).toEqual({ cleanups: 0, listeners: 0, tools: 0 });
  }, 30_000);
});
