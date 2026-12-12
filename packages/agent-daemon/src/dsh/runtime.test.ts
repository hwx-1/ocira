import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { DshRuntime } from "./runtime.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const supported = path.join(here, "fixtures/supported.mjs");
const privateService = path.join(here, "fixtures/private-service.mjs");
const runtimes: DshRuntime[] = [];

afterEach(async () => {
  await Promise.all(runtimes.splice(0).map((runtime) => runtime.shutdown()));
});

describe("DSH apply(ctx) 受支持子集", () => {
  it("真实子进程 apply、注册、调用、事件与 stop 清理", async () => {
    const runtime = new DshRuntime();
    runtimes.push(runtime);
    const entry = await runtime.start("dsh-supported", {
      entry: supported,
      inject: ["tools", "config", "events", "effect"]
    });
    expect(entry.tools.map((tool) => tool.name)).toEqual(["dsh_echo"]);
    const result = await runtime.callTool("dsh-supported", "dsh_echo", { text: "hello" }) as {
      result: { echo: string; configured: { enabled: boolean }; disposed: boolean };
    };
    expect(result.result.echo).toBe("hello");
    expect(result.result.configured).toEqual({ enabled: true });
    await runtime.emitEvent("dsh-supported", "demo.event", { value: 1 });
    expect(await runtime.status("dsh-supported")).toMatchObject({ cleanups: 1, listeners: 1, tools: 1 });
    await runtime.cleanup("dsh-supported");
    expect(await runtime.status("dsh-supported")).toEqual({ cleanups: 0, listeners: 0, tools: 0 });
    await runtime.stop("dsh-supported");
    await expect(runtime.callTool("dsh-supported", "dsh_echo", {})).rejects.toThrow(/未运行|未登记/);
  }, 30_000);

  it("私有 inject 在启动前拒绝；模型 API 不返回空实现", async () => {
    const runtime = new DshRuntime();
    runtimes.push(runtime);
    await expect(runtime.start("dsh-private", {
      entry: privateService,
      inject: ["tools", "private.sessions"]
    })).rejects.toThrow(/DSH_INCOMPATIBLE.*private.sessions/);
    expect(runtime.get("dsh-private")).toBeUndefined();

    await expect(runtime.start("dsh-llm", {
      entry: supported,
      inject: ["llm"]
    })).rejects.toThrow(/DSH_INCOMPATIBLE.*模型/);
  }, 30_000);
});
