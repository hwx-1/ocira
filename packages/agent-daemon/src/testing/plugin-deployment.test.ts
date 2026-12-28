import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";
import AdmZip from "adm-zip";
import { describe, expect, it } from "vitest";
import type { PluginRecordView } from "@myagent/protocol-sdk/plugin-kernel";
import { startIsolatedDaemon } from "./isolated-daemon.js";

const fixture = (name: string) => fs.readFileSync(fileURLToPath(new URL("../" + name, import.meta.url)), "utf8");
const executable = process.env.OCIRA_TEST_SIDECAR;
const standard = fixture("plugin-runtime/fixtures/general-plugin.mjs");
const dsh = fixture("dsh/fixtures/supported.mjs");
const confirm = { confirmSource: true, confirmPermissions: true };

describe("插件部署事务", () => {
  it("独立技能按声明式内容安装，启用前、文件变化后和禁用后均不向模型提供", async () => {
    const parent = fs.mkdtempSync(path.join(os.tmpdir(), "ocira-skill-"));
    const daemon = await startIsolatedDaemon({ executable, transport: "stdio" });
    const sourcePath = path.join(parent, "skill.zip");
    const archive = new AdmZip();
    const name = "ocira-verification-skill";
    const skill = `---\nname: ${name}\ndescription: test only\n---\nQA skill body`;
    const list = () => daemon.rpc<{ id: string; name: string }[]>("skills.list", {});
    try {
      archive.addFile("SKILL.md", Buffer.from(skill));
      archive.addFile("package.json", Buffer.from('{"name":"unrelated","scripts":{"prepare":"unused"}}'));
      archive.writeZip(sourcePath);
      const result = await daemon.rpc<{ directory: string; scanned: PluginRecordView[] }>("pluginV2.install",
        { ...confirm, sourceType: "zip", sourcePath });
      const [record] = result.scanned;
      const manifest = path.join(result.directory, "SKILL.md");
      expect(record).toMatchObject({ enabled: false, permissions: [], name, runtime: "declarative",
        manifestId: name, manifest: { permissions: [], metadata: { skillFile: manifest } } });
      const identity = { pluginId: record.id, fingerprint: record.fingerprint };
      const enable = (enabled: boolean) => daemon.rpc("pluginV2.setEnabled", { ...identity, enabled });
      const read = () => daemon.rpc<{ content: string }>("skills.read", { id: record.id });
      expect((await list()).some(s => s.id === record.id)).toBe(false);
      await expect(read()).rejects.toThrow(/未找到/);
      await enable(true);
      expect((await list()).find(s => s.id === record.id)?.name).toBe(name);
      expect((await read()).content).toBe(skill);
      fs.appendFileSync(manifest, "\nchanged");
      await expect(read()).rejects.toThrow(/未找到/);
      await enable(false);
      await expect(enable(true)).rejects.toThrow(/变化/);
      fs.writeFileSync(manifest, skill);
      await expect(read()).rejects.toThrow(/未找到/);
      await daemon.rpc("pluginV2.uninstall", { ...identity, deleteFiles: true });
      expect(fs.existsSync(result.directory)).toBe(false);
      expect(fs.existsSync(sourcePath)).toBe(true);
    } finally {
      await daemon.stop();
      fs.rmSync(parent, { recursive: true, force: true });
    }
  }, 40_000);

  it("清单拒绝不覆盖、同版代码变更停机、冷启动恢复、受管卸载", async () => {
    const parent = fs.mkdtempSync(path.join(os.tmpdir(), "ocira-deployment-"));
    const home = path.join(parent, "data");
    const env = { MYAGENT_HOME: home, DAEMON_DB_PATH: path.join(home, "agent-daemon.db"), EXPERTS_DIR: path.join(home, "experts") };
    fs.mkdirSync(home);
    let daemon = await startIsolatedDaemon({ executable, env });
    const sourcePath = path.join(parent, "示例.zip");
    const install = (code: string, entry = "main.mjs", id = "@scope/example") => {
      const archive = new AdmZip();
      archive.addFile("plugin.json", Buffer.from(JSON.stringify({
        schemaVersion: 1, id, name: "Echo", entry, version: "1.0.0",
        kinds: ["tool"], provides: ["tools"], runtime: "node-child", permissions: []
      })));
      archive.addFile("main.mjs", Buffer.from(code));
      archive.writeZip(sourcePath);
      return daemon.rpc<{ directory: string; scanned: PluginRecordView[] }>("pluginV2.install", { sourceType: "zip", sourcePath, ...confirm });
    };
    try {
      const first = await install(standard);
      expect(first.scanned).toHaveLength(1);
      expect(first.scanned[0].source.origin).toMatchObject({ kind: "zip", packageName: "@scope/example" });
      await expect(install(standard, "main.mjs", "scope__example")).rejects.toThrow(/来源不同/);
      const pluginId = first.scanned[0].id;
      const get = () => daemon.rpc<PluginRecordView>("pluginV2.get", { pluginId });
      const enable = (fingerprint: string) => daemon.rpc<PluginRecordView>("pluginV2.setEnabled", { pluginId, fingerprint, enabled: true });
      const running = (await enable(first.scanned[0].fingerprint)).runtimeState;
      expect(running, JSON.stringify(running)).toMatchObject({ status: "running", toolCount: 1 });
      expect(running?.toolIds?.[0]).toMatch(/^plugin:[^:]+:echo$/);
      await expect(install("invalid", "missing.js")).rejects.toThrow(/入口/);
      expect((await get()).runtimeState?.pid).toEqual(running?.pid);
      expect(fs.readFileSync(path.join(first.directory, "main.mjs"), "utf8")).toEqual(standard);
      expect((await install(standard)).scanned[0].runtimeState?.pid).toEqual(running?.pid);
      const updated = (await install(standard + "\n// changed")).scanned[0];
      expect(updated.id).toBe(pluginId);
      expect(updated.fingerprint).not.toBe(first.scanned[0].fingerprint);
      expect((await get()).runtimeState).toMatchObject({ status: "disabled", toolCount: 0 });
      await expect(daemon.rpc("pluginV2.setEnabled", { pluginId, enabled: true, fingerprint: first.scanned[0].fingerprint })).rejects.toThrow(/更新/);
      await enable(updated.fingerprint);
      await daemon.rpc("pluginV2.scan", { explicitPaths: [path.join(first.directory, "plugin.json")] });
      expect((await get()).fingerprint).toBe(updated.fingerprint);
      for (const committed of [false, true]) {
        await daemon.stop();
        // Model a process lost after rename, on either side of SQLite commit.
        const stage = fs.mkdtempSync(path.join(home, "plugins-v2", ".deployment-"));
        const backup = path.join(stage, "previous");
        const journal = { id: pluginId, key: path.basename(first.directory), before: true, operation: "install",
          transaction: committed ? updated.manifest.metadata.deploymentId : "interrupted" };
        fs.writeFileSync(path.join(stage, "pending.json"), JSON.stringify(journal));
        if (committed) {
          fs.mkdirSync(backup);
          fs.writeFileSync(path.join(backup, "main.mjs"), "old");
        } else {
          fs.renameSync(first.directory, backup);
          fs.mkdirSync(first.directory);
          fs.writeFileSync(path.join(first.directory, "main.mjs"), "not-published");
        }
        daemon = await startIsolatedDaemon({ executable, env });
        expect((await get()).runtimeState).toMatchObject({ status: "running", toolCount: 1 });
        expect(fs.readFileSync(path.join(first.directory, "main.mjs"), "utf8")).toEqual(standard + "\n// changed");
        expect(fs.existsSync(stage)).toBe(false);
      }
      expect(await daemon.rpc("pluginV2.uninstall", { pluginId, fingerprint: updated.fingerprint, deleteFiles: true })).toMatchObject({ filesDeleted: true });
      expect(fs.existsSync(first.directory)).toBe(false);
      await expect(get()).rejects.toThrow(/未登记/);
    } finally {
      await daemon.stop();
      fs.rmSync(parent, { recursive: true, force: true });
    }
  }, 60_000);

  it("普通 npm 包不伪装为插件，DSH 按实际工具登记并复用进程", async () => {
    const daemon = await startIsolatedDaemon({ executable });
    try {
      const sourcePath = path.join(daemon.workspace, "pkg");
      fs.mkdirSync(sourcePath);
      fs.writeFileSync(path.join(sourcePath, "package.json"), JSON.stringify({ name: "@scope/demo", main: "main.mjs" }));
      fs.writeFileSync(path.join(sourcePath, "main.mjs"), dsh);
      const install = () => daemon.rpc<{ scanned: PluginRecordView[] }>("pluginV2.install", { ...confirm, sourcePath, sourceType: "folder" });
      await expect(install()).rejects.toThrow(/普通 npm/);
      fs.writeFileSync(path.join(sourcePath, "dsh-plugin.json"), JSON.stringify({
        name: "@scope/demo", entry: "main.mjs", kinds: ["dsh-plugin"], inject: ["tools", "config", "events", "effect"]
      }));
      const { id: pluginId, fingerprint } = (await install()).scanned[0];
      const enable = () => daemon.rpc<PluginRecordView>("pluginV2.setEnabled", { pluginId, fingerprint, enabled: true });
      const running = (await enable()).runtimeState;
      expect(running, JSON.stringify(running)).toMatchObject({ status: "running", toolCount: 1 });
      expect(running?.toolIds?.[0]).toMatch(/^plugin:[^:]+:dsh_echo$/);
      expect((await enable()).runtimeState?.pid).toEqual(running?.pid);
    } finally { await daemon.stop(); }
  }, 40_000);

  it("同一 Claude 配置中的全局和项目同名服务分别登记，启动时只读取受信项目段", async () => {
    const daemon = await startIsolatedDaemon({ executable });
    try {
      const config = path.join(path.dirname(daemon.home), ".claude.json");
      const selected = { command: process.execPath, args: [fileURLToPath(new URL("../mcp/fixtures/server.mjs", import.meta.url))],
        env: { FIXTURE_SECRET: "never-persist-this-value" } };
      fs.writeFileSync(config, JSON.stringify({ mcpServers: { mirror: { command: "unrelated" } },
        projects: { [daemon.workspace]: { mcpServers: { mirror: selected } } } }));
      const scan = await daemon.rpc<{ plugins: PluginRecordView[] }>("pluginV2.scan", { projectPaths: [daemon.workspace] });
      const matches = scan.plugins.filter(p => p.name === "mirror");
      expect(matches).toHaveLength(2);
      expect(JSON.stringify(matches)).not.toContain("never-persist-this-value");
      const { id: pluginId, fingerprint } = matches.find(p => p.projectPath === daemon.workspace)!;
      await daemon.rpc("pluginV2.trustProject", { projectPath: daemon.workspace, pluginIds: [pluginId], fingerprint, confirmed: true, trusted: true });
      const result = await daemon.rpc<PluginRecordView>("pluginV2.setEnabled", { pluginId, fingerprint, enabled: true, approvePermissions: true });
      expect(result.runtimeState, JSON.stringify(result.runtimeState)).toMatchObject({ status: "running", toolCount: 2 });
      selected.env.FIXTURE_SECRET = "updated";
      fs.writeFileSync(config, JSON.stringify({ projects: { [daemon.workspace]: { mcpServers: { mirror: selected } } } }));
      await expect(daemon.rpc("pluginV2.restart", { pluginId })).rejects.toThrow(/变化/);
    } finally { await daemon.stop(); }
  }, 40_000);

  it("相邻 MCP 更新不撤销授权，项目配置删除后自动回收", async () => {
    const daemon = await startIsolatedDaemon({ executable });
    try {
      const config = path.join(daemon.workspace, ".mcp.json");
      const update = (args: string[]) => fs.writeFileSync(config, JSON.stringify({ mcpServers: {
        stable: { command: process.execPath, args: [fileURLToPath(new URL("../mcp/fixtures/server.mjs", import.meta.url))] },
        neighbor: { command: process.execPath, args }
      } }));
      const scan = () => daemon.rpc<{ plugins: PluginRecordView[] }>("pluginV2.scan", { projectPaths: [daemon.workspace] });
      update(["a"]);
      const { id: pluginId, fingerprint } = (await scan()).plugins.find(p => p.name === "stable")!;
      await daemon.rpc("pluginV2.trustProject", { projectPath: daemon.workspace, pluginIds: [pluginId], fingerprint, confirmed: true, trusted: true });
      await daemon.rpc("pluginV2.setEnabled", { pluginId, fingerprint, enabled: true, approvePermissions: true });
      update(["b"]);
      const stable = (await scan()).plugins.find(p => p.id === pluginId);
      expect(stable?.runtimeState, JSON.stringify(stable?.runtimeState)).toMatchObject({ status: "running" });
      const decide = (decision: string, fingerprint = stable!.fingerprint) => daemon.rpc("pluginV2.setPermissions",
        { pluginId, fingerprint, permission: "process.spawn", decision });
      await expect(decide("deny", "stale")).rejects.toThrow(/更新/);
      await decide("deny");
      const revoked = await daemon.rpc<PluginRecordView>("pluginV2.get", { pluginId });
      expect(revoked.runtimeState).toMatchObject({ status: "disabled", toolCount: 0 });
      await expect(daemon.rpc("pluginV2.setEnabled", { pluginId, fingerprint, enabled: true, approvePermissions: true })).rejects.toThrow(/process.spawn/);
      await decide("allow");
      expect((await daemon.rpc<PluginRecordView>("pluginV2.get", { pluginId })).enabled).toBe(false);
      await daemon.rpc("pluginV2.setEnabled", { pluginId, fingerprint, enabled: true, approvePermissions: true });
      fs.unlinkSync(config);
      expect((await scan()).plugins.some(p => p.id === pluginId)).toBe(false);
      await expect(daemon.rpc("pluginV2.get", { pluginId })).rejects.toThrow(/未登记/);
    } finally { await daemon.stop(); }
  }, 40_000);
});
