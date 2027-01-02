import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import type { PluginRecordView } from "@myagent/protocol-sdk/plugin-kernel";
import { startIsolatedDaemon, type IsolatedDaemon } from "./isolated-daemon.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const mcpFixture = path.resolve(here, "../mcp/fixtures/server.mjs");
const triadProviderFixture = path.join(here, "fixtures/triad-provider.mjs");
const SKILL_MARKER = "TRIAD_SKILL_SECRET_31415";
const SKILL_NAME = "triad-skill";

interface TaskEventRow {
  seq: number;
  taskId: string;
  event: Record<string, unknown>;
}

const instances: IsolatedDaemon[] = [];
const parents: string[] = [];

afterEach(async () => {
  await Promise.all(instances.splice(0).map((instance) => instance.stop()));
  for (const dir of parents.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function mcpQualifiedId(pluginId: string): string {
  return `mcp:${createHash("sha256").update(pluginId).digest("hex").slice(0, 12)}:echo`;
}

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

/** 边轮询任务状态边批准 MCP 审批；任务结束返回状态与批准记录。 */
async function driveTask(daemon: IsolatedDaemon, taskId: string, timeoutMs = 60_000) {
  const approvals: string[] = [];
  const started = Date.now();
  let lastStatus = "unknown";
  while (Date.now() - started < timeoutMs) {
    const pending = await daemon.rpc<Array<{ approvalId: string; taskId: string; actionType: string }>>("approval.list");
    for (const approval of pending) {
      if (approval.taskId !== taskId) continue;
      const resolved = await daemon.rpc<{ resolved: boolean }>("approval.resolve", {
        approvalId: approval.approvalId,
        approved: true
      });
      if (resolved.resolved) approvals.push(approval.actionType);
    }
    const tasks = await daemon.rpc<Array<{ id: string; status: string }>>("task.list", { limit: 50 });
    const task = tasks.find((candidate) => candidate.id === taskId);
    if (task) lastStatus = task.status;
    if (task && ["completed", "failed", "cancelled", "interrupted"].includes(task.status)) {
      return { status: task.status, approvals };
    }
    await delay(100);
  }
  const events = await daemon.rpc<{ events: TaskEventRow[] }>("task.events", { taskId, limit: 500 });
  throw new Error(`任务 ${taskId} 未在时限内结束（最后状态 ${lastStatus}）: ${JSON.stringify(events.events.slice(-5))}`);
}

async function taskOutput(daemon: IsolatedDaemon, taskId: string): Promise<{ output: string; events: TaskEventRow[] }> {
  const { events } = await daemon.rpc<{ events: TaskEventRow[] }>("task.events", { taskId, limit: 2000 });
  const output = events
    .filter((row) => row.event.type === "dag.node_update")
    .map((row) => String(row.event.outputChunk ?? ""))
    .join("");
  return { output, events };
}

describe("三来源插件 smoke（Skill + MCP + Provider）", () => {
  it.each([
    { transport: "ws", mode: "read-only", allowNetwork: "1", canInvoke: false },
    { transport: "ws", mode: "workspace-write", allowNetwork: "1", canInvoke: false },
    { transport: "stdio", mode: "read-only", allowNetwork: "1", canInvoke: true },
    { transport: "stdio", mode: "workspace-write", allowNetwork: "0", canInvoke: false },
    { transport: "stdio", mode: "workspace-write", allowNetwork: "1", canInvoke: true }
  ] as const)(
    "预设的 MCP 工具仍须桌面归属、沙箱许可和人工审批 ($transport, $mode, net=$allowNetwork)",
    async ({ transport, mode, allowNetwork, canInvoke }) => {
      const parent = fs.mkdtempSync(path.join(os.tmpdir(), "myagent-triad-smoke-"));
      parents.push(parent);
      const project = path.join(parent, "project");
      const skillDir = path.join(project, ".agents/skills/triad");
      const providerDir = path.join(project, "provider");
      fs.mkdirSync(skillDir, { recursive: true });
      fs.mkdirSync(providerDir, { recursive: true });

      fs.writeFileSync(
        path.join(skillDir, "SKILL.md"),
        `---\nname: ${SKILL_NAME}\ndescription: triad smoke skill\n---\n\n${SKILL_MARKER}\n`
      );
      fs.writeFileSync(path.join(project, ".mcp.json"), JSON.stringify({
        mcpServers: { fixture: { command: process.execPath, args: [mcpFixture] } }
      }));
      fs.copyFileSync(triadProviderFixture, path.join(providerDir, "provider.mjs"));
      fs.writeFileSync(path.join(providerDir, "package.json"), JSON.stringify({
        name: "triad-provider",
        version: "1.0.0",
        id: "triad-provider",
        description: "triad smoke provider",
        kinds: ["model-provider"],
        provides: ["models"],
        runtime: "node-child",
        entry: "provider.mjs",
        permissions: []
      }));

      const daemon = await startIsolatedDaemon({
        workspace: project, transport, executable: process.env.OCIRA_TEST_SIDECAR,
        env: { SANDBOX_MODE: mode, SANDBOX_ALLOW_NETWORK: allowNetwork, BOT_WEBHOOK_ENABLED: "0" }
      });
      instances.push(daemon);

      // 1) 只读扫描：项目 Skill/MCP 未信任，Provider 走显式清单路径。
      const scan = await daemon.rpc<{ plugins: PluginRecordView[]; diagnostics: unknown[] }>("pluginV2.scan", {
        projectPaths: [project],
        explicitPaths: [path.join(providerDir, "package.json")]
      });
      const skill = scan.plugins.find((plugin) => plugin.kinds.includes("skill") && plugin.name === SKILL_NAME);
      const mcp = scan.plugins.find((plugin) => plugin.kinds.includes("mcp-server") && plugin.name === "fixture");
      const provider = scan.plugins.find((plugin) => plugin.kinds.includes("model-provider"));
      expect(skill, JSON.stringify(scan.diagnostics)).toBeDefined();
      expect(mcp).toBeDefined();
      expect(provider).toBeDefined();

      // 2) 信任项目、确认 MCP 高风险权限、逐个启用；Provider 显式来源直接启用。
      await daemon.rpc("pluginV2.trustProject", {
        projectPath: project,
        trusted: true,
        confirmed: true,
        pluginIds: [skill!.id, mcp!.id],
        fingerprints: { [mcp!.id]: mcp!.fingerprint, [skill!.id]: skill!.fingerprint }
      });
      expect((await daemon.rpc<PluginRecordView>("pluginV2.setEnabled", { pluginId: skill!.id, fingerprint: skill!.fingerprint, enabled: true })).enabled).toBe(true);
      await daemon.rpc("pluginV2.approvePermissions", { pluginId: mcp!.id, fingerprint: mcp!.fingerprint });
      const mcpEnabled = await daemon.rpc<PluginRecordView>("pluginV2.setEnabled", { pluginId: mcp!.id, fingerprint: mcp!.fingerprint, enabled: true });
      expect(mcpEnabled.runtimeState?.status).toBe("running");
      expect(mcpEnabled.runtimeState?.toolCount).toBe(2);
      const mcpPid = mcpEnabled.runtimeState?.pid;
      expect(Number.isInteger(mcpPid) && mcpPid! > 0).toBe(true);

      await daemon.rpc("pluginV2.setEnabled", { pluginId: provider!.id, fingerprint: provider!.fingerprint, enabled: true });
      const registered = await daemon.rpc<{ models: Array<{ logicalModelId: string }> }>("pluginV2.provider.register", {
        pluginId: provider!.id
      });
      const providerModelId = registered.models[0]?.logicalModelId;
      expect(providerModelId?.startsWith("provider:")).toBe(true);
      const providerView = await daemon.rpc<PluginRecordView>("pluginV2.get", { pluginId: provider!.id });
      const providerPid = providerView.runtimeState?.pid;
      expect(Number.isInteger(providerPid) && providerPid! > 0).toBe(true);

      // Provider 读取同目录配置获得 Skill 插件 ID（扫描后才能确定）。
      fs.writeFileSync(path.join(providerDir, "triad-config.json"), JSON.stringify({
        skillPluginId: skill!.id,
        skillName: SKILL_NAME,
        skillMarker: SKILL_MARKER
      }));

      await daemon.rpc("experts.save", {
        expert: {
          id: "triad-expert",
          name: "Triad Expert",
          description: "triad smoke expert",
          systemPrompt: "你是三来源 smoke 专家。",
          allowedTools: [mcpQualifiedId(mcp!.id)],
          // 新路由策略下，手动专家只能被显式选中；这里要验证主控自动派发，故设为 auto。
          invocationMode: "auto",
          verification: []
        }
      });

      // 3) 同一任务的三个来源：Provider 作为模型，主控规划后先 skill.read，再 MCP echo。
      const first = await daemon.rpc<{ taskId: string; status: string; modelSource?: string }>("task.start", {
        prompt: "读取 triad skill 并调用 MCP echo",
        workspace: project,
        modelChoice: { mode: "manual", modelId: providerModelId }
      });
      expect(first.modelSource).toBe("byok");
      const firstRun = await driveTask(daemon, first.taskId);
      expect(firstRun.status, JSON.stringify(await taskOutput(daemon, first.taskId))).toBe("completed");
      const firstOutput = await taskOutput(daemon, first.taskId);
      expect(firstOutput.output).toContain(canInvoke ? "triad-ok skill=true mcp=true" : "triad-ok skill=true mcp=missing");
      expect(firstRun.approvals.filter(type => type === "mcp.tool")).toHaveLength(canInvoke ? 1 : 0);
      const mcpToolEvents = firstOutput.events
        .map((row) => row.event)
        .filter((event) => event.type === "plugin.tool");
      expect(mcpToolEvents.filter(event => event.phase === "completed")).toHaveLength(canInvoke ? 1 : 0);

      // 4) 停用 Skill 与 MCP 后，同一真实任务中两者同时消失；拒绝写入审计可查。
      await daemon.rpc("pluginV2.setEnabled", { pluginId: skill!.id, enabled: false });
      await daemon.rpc("pluginV2.setEnabled", { pluginId: mcp!.id, enabled: false });
      expect(await processGone(mcpPid)).toBe(true);

      const second = await daemon.rpc<{ taskId: string }>("task.start", {
        prompt: "再次使用已停用的来源",
        workspace: project,
        modelChoice: { mode: "manual", modelId: providerModelId }
      });
      const secondRun = await driveTask(daemon, second.taskId);
      expect(secondRun.status, JSON.stringify(await taskOutput(daemon, second.taskId))).toBe("completed");
      const secondOutput = await taskOutput(daemon, second.taskId);
      expect(secondOutput.output).toContain("triad-ok skill=false mcp=missing");
      expect(secondOutput.output).toContain("skillSchema=false");
      expect(secondOutput.output).not.toContain(SKILL_MARKER);
      const skillAudit = await daemon.rpc<Array<{ action: string; decision?: string }>>("pluginV2.audit.list", {
        pluginId: skill!.id,
        limit: 100
      });
      expect(skillAudit.some((entry) => entry.action === "tool_called" && entry.decision === "denied")).toBe(true);

      // 5) 停用 Provider 后模型不再可用，任务启动被拒绝；三个子进程均退出。
      await daemon.rpc("pluginV2.provider.setEnabled", { pluginId: provider!.id, enabled: false });
      const snapshot = await daemon.rpc<{ taskModels: Array<{ id: string; enabled: boolean; available: boolean }> }>("models.snapshot");
      const disabledModel = snapshot.taskModels.find((candidate) => candidate.id === providerModelId)!;
      expect(disabledModel.enabled).toBe(false);
      expect(disabledModel.available).toBe(false);
      await expect(daemon.rpc("task.start", {
        prompt: "已停用 Provider 不得启动",
        workspace: project,
        expertId: "triad-expert",
        modelChoice: { mode: "manual", modelId: providerModelId }
      })).rejects.toThrow(/不可用|已下架|停用|没有可用/);
      expect(await processGone(providerPid)).toBe(true);
      expect(await processGone(mcpPid)).toBe(true);
    },
    180_000
  );
});
