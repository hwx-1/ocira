import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { PluginRecordView } from "@myagent/protocol-sdk/plugin-kernel";
import { startIsolatedDaemon, type IsolatedDaemon } from "./isolated-daemon.js";

interface DiagnosticsExport {
  kernel?: { taskExecution: string; dagExtension: boolean };
  failures: Array<{
    pluginId: string;
    stage: string;
    code: string;
    summary: string;
    suggestion: string;
    canRestart: boolean;
    canDisable: boolean;
  }>;
}

const daemons: IsolatedDaemon[] = [];
const parents: string[] = [];

afterEach(async () => {
  await Promise.all(daemons.splice(0).map((daemon) => daemon.stop()));
  for (const dir of parents.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe("插件故障 RPC 诊断", () => {
  it(
    "坏 MCP 与坏扫描配置返回阶段/建议，可单独停用重启且不泄露环境秘密",
    async () => {
      const parent = fs.mkdtempSync(path.join(os.tmpdir(), "myagent-fault-rpc-"));
      parents.push(parent);
      const project = path.join(parent, "project");
      const skillDir = path.join(project, ".agents/skills/ok-skill");
      const brokenProject = path.join(parent, "broken-project");
      fs.mkdirSync(skillDir, { recursive: true });
      fs.mkdirSync(brokenProject, { recursive: true });
      fs.writeFileSync(path.join(skillDir, "SKILL.md"), "---\nname: ok-skill\ndescription: healthy skill\n---\n\nbody\n");
      fs.writeFileSync(path.join(project, ".mcp.json"), JSON.stringify({
        mcpServers: {
          broken: {
            command: "/nonexistent/myagent-mcp-missing",
            args: [],
            env: { FIXTURE_TOKEN: "secret-that-must-not-leak" }
          }
        }
      }));
      fs.writeFileSync(path.join(brokenProject, ".mcp.json"), "{ this is not valid json");

      const daemon = await startIsolatedDaemon({ workspace: project });
      daemons.push(daemon);

      const scan = await daemon.rpc<{ plugins: PluginRecordView[] }>("pluginV2.scan", { projectPaths: [project] });
      const mcp = scan.plugins.find((plugin) => plugin.kinds.includes("mcp-server") && plugin.name === "broken");
      const skill = scan.plugins.find((plugin) => plugin.kinds.includes("skill") && plugin.name === "ok-skill");
      expect(mcp).toBeDefined();
      expect(skill).toBeDefined();
      expect(mcp!.trusted).toBe(false);

      const untrusted = await daemon.rpc<DiagnosticsExport>("pluginV2.diagnostics.export", { pluginId: mcp!.id });
      const untrustedFailure = untrusted.failures.find((failure) => failure.pluginId === mcp!.id)!;
      expect(untrustedFailure.stage).toBe("trust");
      expect(untrustedFailure.suggestion).toContain("信任");
      expect(untrustedFailure.canRestart).toBe(false);

      await daemon.rpc("pluginV2.trustProject", {
        projectPath: project,
        trusted: true,
        confirmed: true,
        pluginIds: [mcp!.id, skill!.id],
        fingerprints: { [mcp!.id]: mcp!.fingerprint, [skill!.id]: skill!.fingerprint }
      });
      await daemon.rpc("pluginV2.approvePermissions", { pluginId: mcp!.id, fingerprint: mcp!.fingerprint });
      const enabled = await daemon.rpc<PluginRecordView>("pluginV2.setEnabled", { pluginId: mcp!.id, fingerprint: mcp!.fingerprint, enabled: true });
      expect(enabled.runtimeState?.status).toBe("error");
      expect(enabled.runtimeState?.lastError?.length).toBeGreaterThan(0);

      const exported = await daemon.rpc<DiagnosticsExport>("pluginV2.diagnostics.export", { pluginId: mcp!.id });
      const mcpFailure = exported.failures.find((failure) => failure.pluginId === mcp!.id)!;
      expect(mcpFailure.stage).toBe("mcp");
      expect(mcpFailure.suggestion).toContain("command/args/cwd");
      expect(mcpFailure.canRestart).toBe(true);
      expect(mcpFailure.canDisable).toBe(true);
      expect(JSON.stringify(exported)).not.toContain("secret-that-must-not-leak");

      // 健康 Skill 不受坏 MCP 影响；坏 MCP 可单独停用并重试重启。
      await daemon.rpc("pluginV2.setEnabled", { pluginId: skill!.id, fingerprint: skill!.fingerprint, enabled: true });
      expect((await daemon.rpc<PluginRecordView>("pluginV2.get", { pluginId: skill!.id })).enabled).toBe(true);
      const disabled = await daemon.rpc<PluginRecordView>("pluginV2.setEnabled", { pluginId: mcp!.id, enabled: false });
      expect(disabled.enabled).toBe(false);
      expect(disabled.runtimeState?.status).toBe("disabled");

      await daemon.rpc("pluginV2.setEnabled", { pluginId: mcp!.id, fingerprint: mcp!.fingerprint, enabled: true });
      try {
        const restarted = await daemon.rpc<PluginRecordView>("pluginV2.restart", { pluginId: mcp!.id });
        expect(restarted.runtimeState?.status).toBe("error");
      } catch (error) {
        expect(String(error)).toMatch(/ENOENT|失败|error|不存在/i);
      }
      expect((await daemon.rpc<PluginRecordView>("pluginV2.get", { pluginId: mcp!.id })).runtimeState?.status).toBe("error");

      // 坏扫描配置不阻断其他来源，并给出带路径与原因的扫描诊断。
      const brokenScan = await daemon.rpc<{
        diagnostics: Array<{ severity: string; code: string; message: string; path?: string; hint?: string }>;
      }>("pluginV2.scan", { projectPaths: [brokenProject] });
      const scanFailure = brokenScan.diagnostics.find((diagnostic) => diagnostic.severity === "error");
      expect(scanFailure).toBeDefined();
      expect(scanFailure!.path).toContain(".mcp.json");
      expect(scanFailure!.message.length).toBeGreaterThan(0);
      expect((await daemon.rpc<PluginRecordView>("pluginV2.get", { pluginId: skill!.id })).enabled).toBe(true);

      const health = await fetch(`http://127.0.0.1:${daemon.port}/health`);
      expect(health.ok).toBe(true);
    },
    90_000
  );
});
