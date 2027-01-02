import { parseNpmImport, reviewedStdioArgs } from "@myagent/protocol-sdk/plugin-kernel";
import { valid } from "semver";
import { deployPlugin } from "../../plugin-registry/deployment.js";
import { daemonConfig } from "../../config.js";
import { daemonDb } from "../../db/sqlite.js";
import { importLocalPlugin } from "../../plugin-registry/install.js";
import { installNpmPlugin, resolveNpmVersion, nodeBins, registryBase } from "../../plugin-registry/npm.js";
import { installGitHubPlugin, resolvePluginSource } from "../../plugin-registry/source-resolver.js";
import { pluginRuntime } from "../../plugin-runtime/manager.js";
import type { DaemonRuntime } from "../runtime/daemon-runtime.js";
import type { RpcRoutes } from "./context.js";

export class PluginInstallRpc {
  constructor(private readonly services: Pick<DaemonRuntime, "events" | "plugins">) {}

  readonly routes: RpcRoutes = {
    "pluginV2.resolve": async ({ params, reply }) => {
      if (params.packageName !== undefined) {
        const spec = parseNpmImport(String(params.packageName), typeof params.version === "string" ? params.version : undefined);
        const registry = registryBase(typeof params.registry === "string" ? params.registry : undefined);
        const meta = await resolveNpmVersion(spec.packageName, spec.version ?? "latest", registry);
        if (!meta.dist.integrity) throw new Error("npm 包缺少强完整性摘要");
        reply({ name: meta.name, version: meta.version, registry, integrity: meta.dist.integrity, bins: nodeBins(meta), mcpArgs: spec.mcpArgs });
        return;
      }
      const input = String(params.input ?? params.query ?? "");
      if (input.length > 8192) throw new Error("插件来源输入过长");
      const resolved = await resolvePluginSource(input, {
        registry: params.registry ? String(params.registry) : undefined,
        limit: params.limit ? Number(params.limit) : undefined
      });
      reply(resolved);
    },
    "pluginV2.install": async ({ params, reply }) => {
      const sourceType = params.sourceType === "npm"
        ? "npm"
        : params.sourceType === "github"
          ? "github"
          : params.sourceType === "zip"
            ? "zip"
            : "folder";
      if (params.confirmSource !== true || params.confirmPermissions !== true) {
        throw new Error("安装前必须确认包来源、版本和权限");
      }
      if (sourceType === "npm" && (typeof params.version !== "string" || !valid(params.version) || !params.expectedIntegrity)) {
        throw new Error("安装前请先确认 npm 精确版本和摘要");
      }
      if (sourceType === "npm" && (params.mcpBin != null || params.mcpArgs != null || params.expectedEntry != null) &&
          (typeof params.mcpBin !== "string" || !params.mcpBin || typeof params.expectedEntry !== "string" || !params.expectedEntry)) {
        throw new Error("请重新预览并确认 MCP 命令与包内入口");
      }
      const installed = await deployPlugin(daemonConfig.homeDir, this.services.plugins.pluginScanner, sourceType,
        async myagentHome => sourceType === "npm"
        ? await installNpmPlugin({
            myagentHome,
            packageName: String(params.packageName ?? ""),
            mcpBin: typeof params.mcpBin === "string" ? params.mcpBin : undefined,
            expectedEntry: typeof params.expectedEntry === "string" ? params.expectedEntry : undefined,
            mcpArgs: params.mcpArgs === undefined ? undefined : reviewedStdioArgs(params.mcpArgs),
            version: params.version ? String(params.version) : undefined,
            registry: params.registry ? String(params.registry) : undefined,
            expectedIntegrity: params.expectedIntegrity ? String(params.expectedIntegrity) : undefined
          })
        : sourceType === "github"
          ? await installGitHubPlugin({
              myagentHome,
              owner: String(params.owner ?? ""),
              repo: String(params.repo ?? ""),
              ref: params.ref ? String(params.ref) : undefined,
              subpath: params.subpath ? String(params.subpath) : undefined
            })
          : importLocalPlugin({
              myagentHome,
              sourcePath: String(params.sourcePath ?? params.path ?? ""),
              sourceType
            }));
      let scanned = installed.scanned;
      let autoEnableErrors: Array<{ pluginId: string; error: string }> | undefined;
      if (params.autoEnable === true && installed.scanned.length > 0) {
        const ids = installed.scanned.map((r) => r.id);
        const reconciled = await pluginRuntime.exclusive(async () => {
          daemonDb.transaction(() => {
            for (const record of installed.scanned) {
              this.services.plugins.pluginCenter.approveDeclaredPermissions(record.id, true);
              this.services.plugins.pluginCenter.setEnabled(record.id, true);
            }
          });
          return await pluginRuntime.reconcile(undefined, new Set(ids));
        });
        autoEnableErrors = reconciled.errors;
        scanned = ids.map((id) => pluginRuntime.decorate(this.services.plugins.pluginCenter.get(id)));
      }
      this.services.events.broadcast({ type: "pluginV2.changed", phase: "installed" });
      this.services.events.broadcast({ type: "models.updated" });
      reply({
        ...installed,
        scanned,
        ...(autoEnableErrors ? { autoEnableErrors } : {})
      });
    }
  };
}
