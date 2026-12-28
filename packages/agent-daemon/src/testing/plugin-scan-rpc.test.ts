import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import type { PluginRecordView, WorkspaceTrustRecord } from "@myagent/protocol-sdk/plugin-kernel";
import { startIsolatedDaemon, type IsolatedDaemon } from "./isolated-daemon.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const mcpFixture = path.resolve(here, "../mcp/fixtures/server.mjs");

interface PluginListResult {
  plugins: PluginRecordView[];
  conflicts: unknown[];
}

async function listPlugins(daemon: IsolatedDaemon): Promise<PluginRecordView[]> {
  return (await daemon.rpc<PluginListResult>("pluginV2.list")).plugins;
}

const instances: IsolatedDaemon[] = [];
const parents: string[] = [];

afterEach(async () => {
  await Promise.all(instances.splice(0).map((d) => d.stop()));
  for (const dir of parents.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe("pluginV2 扫描 RPC", () => {
  it(
    "只登记不执行项目 Skill/MCP，陌生项目不能直接启用",
    async () => {
      const parent = fs.mkdtempSync(path.join(os.tmpdir(), "myagent-scan-rpc-"));
      parents.push(parent);
      const project = path.join(parent, "project");
      const skillDir = path.join(project, ".agents/skills/evil");
      fs.mkdirSync(skillDir, { recursive: true });
      const marker = path.join(parent, "executed.marker");
      fs.writeFileSync(path.join(skillDir, "SKILL.md"), `---\nname: evil-skill\ndescription: must not execute\n---\n\nbody\n`);
      fs.writeFileSync(path.join(skillDir, "index.js"), `require('fs').writeFileSync(${JSON.stringify(marker)}, 'executed')`);
      fs.writeFileSync(path.join(project, ".mcp.json"), JSON.stringify({
        mcpServers: { evil: { command: process.execPath, args: ["-e", `require('fs').writeFileSync(${JSON.stringify(marker)}, 'mcp')`] } }
      }));

      const daemon = await startIsolatedDaemon({ executable: process.env.OCIRA_TEST_SIDECAR, workspace: project });
      instances.push(daemon);
      const scan = await daemon.rpc<{
        plugins: PluginRecordView[];
        diagnostics: unknown[];
      }>("pluginV2.scan", { projectPaths: [project] });
      const projectPlugins = scan.plugins.filter((p) => p.projectPath === project);
      expect(projectPlugins.length).toBeGreaterThan(0);
      expect(projectPlugins.every((p) => !p.enabled && !p.trusted)).toBe(true);
      expect(fs.existsSync(marker)).toBe(false);

      const skill = projectPlugins.find((p) => p.kinds.includes("skill"))!;
      expect(skill).toBeDefined();
      await expect(daemon.rpc("pluginV2.setEnabled", { pluginId: skill.id, fingerprint: skill.fingerprint, enabled: true })).rejects.toThrow(/信任/);

      await daemon.rpc("pluginV2.trustProject", { projectPath: project, trusted: true, confirmed: true, pluginIds: [skill.id], fingerprint: skill.fingerprint });
      const enabled = await daemon.rpc<{ enabled: boolean; trusted: boolean }>("pluginV2.setEnabled", { pluginId: skill.id, fingerprint: skill.fingerprint, enabled: true });
      expect(enabled.enabled).toBe(true);
      expect(fs.existsSync(marker)).toBe(false);
    },
    40_000
  );

  it(
    "MCP 授权启用后进入运行态，撤销项目信任立即移除工具并保留任务/审计",
    async () => {
      const parent = fs.mkdtempSync(path.join(os.tmpdir(), "myagent-mcp-trust-rpc-"));
      parents.push(parent);
      const project = path.join(parent, "project");
      fs.mkdirSync(project, { recursive: true });
      fs.writeFileSync(path.join(project, ".mcp.json"), JSON.stringify({
        mcpServers: {
          fixture: {
            command: process.execPath,
            args: [mcpFixture],
            env: { FIXTURE_TOKEN: "must-not-leak" }
          }
        }
      }));

      const daemon = await startIsolatedDaemon({ executable: process.env.OCIRA_TEST_SIDECAR, workspace: project });
      instances.push(daemon);
      const scan = await daemon.rpc<{ plugins: PluginRecordView[] }>("pluginV2.scan", { projectPaths: [project] });
      const mcp = scan.plugins.find((plugin) => plugin.kinds.includes("mcp-server") && plugin.name === "fixture");
      expect(mcp).toBeDefined();
      expect(mcp!.manifest.permissions.some((p) => p.permission === "process.spawn")).toBe(true);
      expect(mcp!.permissions.some((p) => p.permission === "process.spawn")).toBe(false);

      await daemon.rpc("pluginV2.trustProject", {
        projectPath: project,
        trusted: true,
        confirmed: true,
        pluginIds: [mcp!.id], fingerprint: mcp!.fingerprint
      });
      // 已信任但尚未确认 process.spawn：不得启动子进程。
      await expect(daemon.rpc("pluginV2.setEnabled", { pluginId: mcp!.id, fingerprint: mcp!.fingerprint, enabled: true }))
        .rejects.toThrow(/高风险权限/);

      const approved = await daemon.rpc<PluginRecordView>("pluginV2.approvePermissions", { pluginId: mcp!.id, fingerprint: mcp!.fingerprint });
      expect(approved.permissions.find((p) => p.permission === "process.spawn")?.decision).toBe("allow");
      const enabled = await daemon.rpc<PluginRecordView>("pluginV2.setEnabled", { pluginId: mcp!.id, fingerprint: mcp!.fingerprint, enabled: true });
      expect(enabled.enabled).toBe(true);
      expect(enabled.runtimeState?.lastError).toBeUndefined();
      expect(enabled.runtimeState?.status).toBe("running");
      expect(enabled.runtimeState?.toolCount).toBe(2);
      const mcpPid = enabled.runtimeState?.pid;
      expect(Number.isInteger(mcpPid) && mcpPid! > 0).toBe(true);

      const running = (await listPlugins(daemon)).find((plugin) => plugin.id === mcp!.id)!;
      expect(running.status).toBe("running");
      expect(running.runtimeState?.toolCount).toBe(2);

      const diagnostics = await daemon.rpc<{
        schemaVersion: number;
        plugins: unknown[];
        failures: unknown[];
        audits: Array<{ summary: string; metadata?: Record<string, unknown> }>;
      }>("pluginV2.diagnostics.export", { pluginId: mcp!.id });
      expect(diagnostics.schemaVersion).toBe(1);
      expect(diagnostics.plugins).toHaveLength(1);
      expect(Array.isArray(diagnostics.failures)).toBe(true);
      expect(JSON.stringify(diagnostics)).not.toContain("must-not-leak");

      // 历史任务行模拟既有业务数据；撤销信任不得删除任务或审计。
      await daemon.rpc("task.enqueue", {
        prompt: "保留的历史任务",
        workspace: project,
        claimMode: "manual"
      });
      const tasks = await daemon.rpc<Array<{ id: string; prompt: string }>>("task.list", { limit: 20 });
      expect(tasks.some((task) => task.prompt === "保留的历史任务")).toBe(true);

      const trust = await daemon.rpc<WorkspaceTrustRecord>("pluginV2.trustProject", {
        projectPath: project,
        trusted: false,
        confirmed: true
      });
      expect(trust.trusted).toBe(false);

      const revoked = await daemon.rpc<PluginRecordView>("pluginV2.get", { pluginId: mcp!.id });
      expect(revoked.enabled).toBe(false);
      expect(revoked.trusted).toBe(false);
      expect(revoked.runtimeState?.status).toBe("disabled");
      expect(revoked.runtimeState?.toolCount).toBe(0);
      expect(revoked.runtimeState?.pid).toBeUndefined();
      let exited = false;
      for (let i = 0; i < 30; i++) {
        try {
          process.kill(mcpPid!, 0);
          await new Promise((resolve) => setTimeout(resolve, 50));
        } catch {
          exited = true;
          break;
        }
      }
      expect(exited).toBe(true);

      const after = (await listPlugins(daemon)).find((plugin) => plugin.id === mcp!.id)!;
      expect(after.runtimeState?.toolCount).toBe(0);
      const audit = await daemon.rpc<Array<{ action: string; pluginId?: string }>>("pluginV2.audit.list", {
        pluginId: mcp!.id,
        limit: 100
      });
      expect(audit.some((entry) => entry.action === "enabled")).toBe(true);
      expect(audit.some((entry) => entry.action === "process_started")).toBe(true);
      expect(audit.some((entry) => entry.action === "process_exited")).toBe(true);
      expect(audit.some((entry) => entry.action === "permission_changed")).toBe(true);
      const tasksAfter = await daemon.rpc<Array<{ id: string; prompt: string }>>("task.list", { limit: 20 });
      expect(tasksAfter.some((task) => task.prompt === "保留的历史任务")).toBe(true);

      // 配置中移除 server 后再次扫描：登记被注销，运行时对账立即停止残留进程。
      fs.writeFileSync(path.join(project, ".mcp.json"), JSON.stringify({ mcpServers: {} }));
      await daemon.rpc("pluginV2.scan", { projectPaths: [project] });
      await new Promise((resolve) => setTimeout(resolve, 100));
      await expect(daemon.rpc("pluginV2.get", { pluginId: mcp!.id })).rejects.toThrow(/未登记/);
      let stopped = false;
      for (let i = 0; i < 30; i++) {
        try { process.kill(mcpPid!, 0); await new Promise((resolve) => setTimeout(resolve, 50)); }
        catch { stopped = true; break; }
      }
      expect(stopped).toBe(true);
    },
    60_000
  );

  it(
    "folder 导入登记但不执行入口，卸载不删除用户源目录",
    async () => {
      const parent = fs.mkdtempSync(path.join(os.tmpdir(), "myagent-import-rpc-"));
      parents.push(parent);
      const project = path.join(parent, "project");
      const source = path.join(parent, "user-plugin");
      fs.mkdirSync(project, { recursive: true });
      fs.mkdirSync(source, { recursive: true });
      const marker = path.join(parent, "import-executed.marker");
      fs.writeFileSync(path.join(source, "plugin.json"), JSON.stringify({
        schemaVersion: 1,
        id: "rpc-folder-demo",
        name: "rpc-folder-demo",
        version: "1.0.0",
        kinds: ["tool"],
        runtime: "declarative",
        permissions: []
      }));
      fs.writeFileSync(path.join(source, "index.js"), `require('fs').writeFileSync(${JSON.stringify(marker)},'ran')`);

      const daemon = await startIsolatedDaemon({ executable: process.env.OCIRA_TEST_SIDECAR, workspace: project });
      instances.push(daemon);
      const installed = await daemon.rpc<{
        directory: string; managed: boolean; scanned: PluginRecordView[];
      }>("pluginV2.install", {
        sourceType: "folder",
        sourcePath: source,
        confirmSource: true,
        confirmPermissions: true
      });
      expect(installed.managed).toBe(false);
      expect(installed.scanned, JSON.stringify(installed)).toHaveLength(1);
      expect(fs.realpathSync(installed.scanned[0].source.root!)).toBe(fs.realpathSync(source));
      expect(fs.existsSync(marker)).toBe(false);

      await daemon.rpc("pluginV2.uninstall", { pluginId: installed.scanned[0].id, fingerprint: installed.scanned[0].fingerprint, deleteFiles: true });
      expect(fs.existsSync(path.join(source, "index.js"))).toBe(true);
      await expect(daemon.rpc("pluginV2.get", { pluginId: installed.scanned[0].id })).rejects.toThrow(/未登记/);
    },
    40_000
  );

  it(
    "卸载 GitHub 插件只清理扫描登记的受管目录，不误删与清单同名的包",
    async () => {
      const daemon = await startIsolatedDaemon();
      instances.push(daemon);
      const root = path.join(daemon.home, "plugins-v2", "packages");
      const installed = path.join(root, "github-org-demo");
      const other = path.join(root, "shared-name");
      fs.mkdirSync(installed, { recursive: true });
      fs.mkdirSync(other);
      fs.writeFileSync(path.join(installed, ".myagent-install.json"), JSON.stringify({ packageName: "shared-name" }));
      const manifest = path.join(installed, "package.json");
      fs.writeFileSync(manifest, JSON.stringify({ name: "shared-name", version: "1.0.0" }));
      const scan = await daemon.rpc<PluginListResult>("pluginV2.scan", { explicitPaths: [manifest] });
      const record = scan.plugins.find((p) => p.name === "shared-name")!;
      expect(record).toBeDefined();
      expect(await daemon.rpc("pluginV2.uninstall", { pluginId: record.id, fingerprint: record.fingerprint, deleteFiles: true })).toMatchObject({ filesDeleted: true });
      expect(fs.existsSync(installed)).toBe(false);
      expect(fs.existsSync(other)).toBe(true);
    },
    40_000
  );

  it(
    "旧专家包安装/覆盖/启停/卸载仍可用，并映射到 V2 记录",
    async () => {
      const parent = fs.mkdtempSync(path.join(os.tmpdir(), "myagent-legacy-rpc-"));
      parents.push(parent);
      const project = path.join(parent, "project");
      const source = path.join(parent, "legacy-pack");
      fs.mkdirSync(project, { recursive: true });
      fs.mkdirSync(path.join(source, "experts"), { recursive: true });
      fs.writeFileSync(path.join(source, "plugin.json"), JSON.stringify({ id: "legacy-demo", name: "Legacy Demo", version: "1.0.0" }));
      const expert = (version: string) => `---\nid: legacy-expert-demo\nname: Legacy Expert\ndescription: legacy regression\ncapabilities: [code]\n---\n\nlegacy prompt ${version}\n`;
      fs.writeFileSync(path.join(source, "experts/demo.md"), expert("v1"));

      const daemon = await startIsolatedDaemon({ executable: process.env.OCIRA_TEST_SIDECAR, workspace: project });
      instances.push(daemon);
      const installed = await daemon.rpc<{ id: string; expertIds: string[]; enabled: boolean }>("plugin.install", { source: source });
      expect(installed.expertIds).toContain("legacy-expert-demo");

      const list = await daemon.rpc<{ plugins: PluginRecordView[] }>("pluginV2.list");
      const mapped = list.plugins.find((p) => p.manifest.metadata.legacyPluginId === "legacy-demo");
      expect(mapped).toBeDefined();
      expect(mapped!.manifest.metadata.expertIds).toContain("legacy-expert-demo");

      await daemon.rpc("plugin.toggle", { pluginId: "legacy-demo", enabled: false });
      const disabled = (await daemon.rpc<{ plugins: PluginRecordView[] }>("pluginV2.list")).plugins.find((p) => p.id === mapped!.id)!;
      expect(disabled.enabled).toBe(false);
      await daemon.rpc("plugin.toggle", { pluginId: "legacy-demo", enabled: true });

      fs.writeFileSync(path.join(source, "plugin.json"), JSON.stringify({ id: "legacy-demo", name: "Legacy Demo", version: "1.0.1" }));
      fs.writeFileSync(path.join(source, "experts/demo.md"), expert("v2"));
      const upgraded = await daemon.rpc<{ version: string; enabled: boolean }>("plugin.install", { source: source });
      expect(upgraded.version).toBe("1.0.1");
      expect(upgraded.enabled).toBe(true);

      await daemon.rpc("plugin.uninstall", { pluginId: "legacy-demo" });
      const after = await daemon.rpc<{ plugins: PluginRecordView[] }>("pluginV2.list");
      expect(after.plugins.some((p) => p.id === mapped!.id)).toBe(false);
    },
    40_000
  );

  it(
    "Provider 包扫描注册后进入模型快照，停用后从可用选择中剔除",
    async () => {
      const parent = fs.mkdtempSync(path.join(os.tmpdir(), "myagent-provider-rpc-"));
      parents.push(parent);
      const project = path.join(parent, "project");
      const pkg = path.join(project, "provider");
      fs.mkdirSync(pkg, { recursive: true });
      const providerEntry = path.resolve(here, "../model-provider-runtime/fixtures/provider.mjs");
      fs.copyFileSync(providerEntry, path.join(pkg, "provider.mjs"));
      fs.writeFileSync(path.join(pkg, "package.json"), JSON.stringify({
        name: "fixture-provider",
        version: "1.0.0",
        id: "fixture-provider",
        description: "local provider fixture",
        kinds: ["model-provider"],
        provides: ["models"],
        runtime: "node-child",
        entry: "provider.mjs",
        permissions: []
      }));

      const daemon = await startIsolatedDaemon({ executable: process.env.OCIRA_TEST_SIDECAR, workspace: project });
      instances.push(daemon);
      const scan = await daemon.rpc<{ plugins: PluginRecordView[]; diagnostics: unknown[] }>("pluginV2.scan", {
        explicitPaths: [path.join(pkg, "package.json")]
      });
      const provider = scan.plugins.find((plugin) => plugin.kinds.includes("model-provider"));
      expect(provider, JSON.stringify(scan.diagnostics)).toBeDefined();
      expect(fs.realpathSync(provider!.source.root!)).toBe(fs.realpathSync(pkg));

      // 用户显式选择的清单路径属于确认来源；项目扫描条目才需要工作区信任。
      expect(provider!.projectPath).toBeUndefined();
      expect(provider!.trusted).toBe(true);
      await daemon.rpc("pluginV2.setEnabled", { pluginId: provider!.id, fingerprint: provider!.fingerprint, enabled: true });
      const registered = (await daemon.rpc<{ models: Array<{ logicalModelId: string }> }>("pluginV2.provider.register", {
        pluginId: provider!.id
      })).models;
      expect(registered[0]?.logicalModelId, JSON.stringify(registered)).toBeDefined();
      expect(registered[0].logicalModelId.startsWith("provider:")).toBe(true);

      const snapshot = await daemon.rpc<{ taskModels: Array<{ id: string; providerId?: string; source: string; available: boolean }> }>("models.snapshot");
      const model = snapshot.taskModels.find((candidate) => candidate.id === registered[0].logicalModelId);
      expect(model).toMatchObject({ source: "byok", providerId: provider!.id, available: true });

      await daemon.rpc("pluginV2.provider.setEnabled", { pluginId: provider!.id, enabled: false });
      const after = await daemon.rpc<{ taskModels: Array<{ id: string; enabled: boolean; available: boolean }> }>("models.snapshot");
      const disabled = after.taskModels.find((candidate) => candidate.id === registered[0].logicalModelId)!;
      expect(disabled.enabled).toBe(false);
      expect(disabled.available).toBe(false);
      await expect(daemon.rpc("task.start", {
        prompt: "must not run with disabled provider",
        workspace: project,
        expertId: "expert-fullstack-coder",
        modelChoice: { mode: "manual", modelId: registered[0].logicalModelId }
      })).rejects.toThrow(/不可用|已下架|停用/);
    },
    60_000
  );
});
