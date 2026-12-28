import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import type { PluginRecordView } from "@myagent/protocol-sdk/plugin-kernel";
import { taskExecutionKernelMode } from "../plugin-kernel/switch.js";
import { startIsolatedDaemon, type IsolatedDaemon } from "./isolated-daemon.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const triadProviderFixture = path.join(here, "fixtures/triad-provider.mjs");

const daemons: IsolatedDaemon[] = [];
const parents: string[] = [];

afterEach(async () => {
  await Promise.all(daemons.splice(0).map((daemon) => daemon.stop()));
  for (const dir of parents.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function processGone(pid: number | undefined): Promise<boolean> {
  if (!pid) return true;
  for (let attempt = 0; attempt < 40; attempt++) {
    try {
      process.kill(pid, 0);
      await delay(50);
    } catch {
      return true;
    }
  }
  return false;
}

async function waitForTask(daemon: IsolatedDaemon, taskId: string, timeoutMs = 60_000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    const tasks = await daemon.rpc<Array<{ id: string; status: string }>>("task.list", { limit: 50 });
    const task = tasks.find((candidate) => candidate.id === taskId);
    if (task && ["completed", "failed", "cancelled", "interrupted"].includes(task.status)) return task.status;
    await delay(100);
  }
  throw new Error(`任务 ${taskId} 未在时限内结束`);
}

async function runTaskMode(mode: "v2" | "legacy") {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), `myagent-kernel-switch-${mode}-`));
  parents.push(parent);
  const project = path.join(parent, "project");
  const providerDir = path.join(project, "provider");
  fs.mkdirSync(providerDir, { recursive: true });
  fs.copyFileSync(triadProviderFixture, path.join(providerDir, "provider.mjs"));
  fs.writeFileSync(path.join(providerDir, "package.json"), JSON.stringify({
    name: "switch-provider",
    version: "1.0.0",
    id: "switch-provider",
    description: "kernel switch fixture",
    kinds: ["model-provider"],
    provides: ["models"],
    runtime: "node-child",
    entry: "provider.mjs",
    permissions: []
  }));

  const daemon = await startIsolatedDaemon({
    workspace: project,
    env: mode === "legacy" ? { MYAGENT_TASK_KERNEL: "legacy" } : {}
  });
  daemons.push(daemon);
  try {
    const scan = await daemon.rpc<{ plugins: PluginRecordView[] }>("pluginV2.scan", {
      explicitPaths: [path.join(providerDir, "package.json")]
    });
    const provider = scan.plugins.find((plugin) => plugin.kinds.includes("model-provider"));
    expect(provider).toBeDefined();
    const enable = { pluginId: provider!.id, enabled: true };
    await expect(daemon.rpc("pluginV2.setEnabled", enable)).rejects.toThrow(/指纹/);
    const inactive = await daemon.rpc<PluginRecordView>("pluginV2.get", { pluginId: provider!.id });
    expect(inactive.enabled).toBe(false);
    expect(inactive.runtimeState?.pid).toBeUndefined();
    await daemon.rpc("pluginV2.setEnabled", { ...enable, fingerprint: provider!.fingerprint });
    const registered = await daemon.rpc<{ models: Array<{ logicalModelId: string }> }>("pluginV2.provider.register", {
      pluginId: provider!.id
    });
    const providerModelId = registered.models[0].logicalModelId;
    const providerPid = (await daemon.rpc<PluginRecordView>("pluginV2.get", { pluginId: provider!.id })).runtimeState?.pid;

    await daemon.rpc("experts.save", {
      expert: {
        id: "triad-expert",
        name: "Triad Expert",
        description: "kernel switch drill",
        systemPrompt: "你是内核切换演练专家。",
        allowedTools: [],
        verification: []
      }
    });

    const started = await daemon.rpc<{ taskId: string }>("task.start", {
      prompt: "执行内核切换演练",
      workspace: project,
      modelChoice: { mode: "manual", modelId: providerModelId }
    });
    const status = await waitForTask(daemon, started.taskId);
    const { events } = await daemon.rpc<{ events: Array<{ event: Record<string, unknown> }> }>("task.events", {
      taskId: started.taskId,
      limit: 500
    });
    const failure = events.filter(row => row.event.type === "task.finished" || row.event.status === "failed");
    expect(status, JSON.stringify(failure.slice(-2)).slice(-1800)).toBe("completed");
    const output = events
      .map((row) => row.event)
      .filter((event) => event.type === "dag.node_update")
      .map((event) => String(event.outputChunk ?? ""))
      .join("");
    expect(output).toContain("triad-ok skill=false mcp=missing");

    const diagnostics = await daemon.rpc<{
      kernel?: { taskExecution: string; effective: string; dagExtension: boolean; dispatchedTasks: number; dispatchedNodes: number; loopExtension: boolean };
    }>("pluginV2.diagnostics.export", {});
    expect(diagnostics.kernel).toMatchObject({ taskExecution: mode, effective: mode, dagExtension: true });
    // 只有 v2 真正经内核 dag 扩展分派；legacy 直接走旧链路，计数必须为 0。
    expect(diagnostics.kernel?.dispatchedTasks).toBe(mode === "v2" ? 1 : 0);
    expect(diagnostics.kernel?.loopExtension).toBe(true);
    expect(diagnostics.kernel?.dispatchedNodes).toBe(mode === "v2" ? 1 : 0);

    const health = await fetch(`http://127.0.0.1:${daemon.port}/health`);
    const healthBody = await health.json() as {
      taskKernel?: { mode: string; dagReady: boolean; dispatchedTasks: number; loopReady: boolean; dispatchedNodes: number };
    };
    expect(healthBody.taskKernel).toMatchObject({
      mode,
      dagReady: true,
      dispatchedTasks: mode === "v2" ? 1 : 0,
      loopReady: true,
      dispatchedNodes: mode === "v2" ? 1 : 0
    });

    const port = daemon.port;
    await daemon.stop();
    daemons.splice(daemons.indexOf(daemon), 1);
    await expect(fetch(`http://127.0.0.1:${port}/health`)).rejects.toThrow();
    expect(await processGone(providerPid)).toBe(true);
  } finally {
    if (daemons.includes(daemon)) await daemon.stop().catch(() => undefined);
    fs.rmSync(parent, { recursive: true, force: true });
  }
}

describe("任务执行链内核切换与回退", () => {
  it("显式配置决定默认 v2 或紧急回退 legacy，均无需数据迁移", () => {
    expect(taskExecutionKernelMode({})).toBe("v2");
    expect(taskExecutionKernelMode({ MYAGENT_TASK_KERNEL: "v2" })).toBe("v2");
    expect(taskExecutionKernelMode({ MYAGENT_TASK_KERNEL: " legacy " })).toBe("legacy");
  });

  it(
    "默认经内核 DAG 扩展执行；legacy 开关可立即回退，停止后无遗留端口/子进程",
    async () => {
      await runTaskMode("v2");
      await runTaskMode("legacy");
    },
    180_000
  );
});
