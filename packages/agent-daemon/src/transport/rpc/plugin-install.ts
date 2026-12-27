import { deployPlugin } from "../../plugin-registry/deployment.js";
import { daemonConfig } from "../../config.js";
import { importLocalPlugin } from "../../plugin-registry/install.js";
import { installNpmPlugin, resolveNpmVersion, nodeBins } from "../../plugin-registry/npm.js";
import { installGitHubPlugin, resolvePluginSource } from "../../plugin-registry/source-resolver.js";
import type { DaemonRuntime } from "../runtime/daemon-runtime.js";
import type { RpcRoutes } from "./context.js";

export class PluginInstallRpc {
  constructor(private readonly services: Pick<DaemonRuntime, "events" | "plugins">) {}

  readonly routes: RpcRoutes = {
    "pluginV2.resolve": async ({ params, reply }) => {
      if (params.packageName !== undefined) {
        const meta = await resolveNpmVersion(String(params.packageName), String(params.version || "latest"),
          typeof params.registry === "string" ? params.registry : undefined);
        if (!meta.dist.integrity) throw new Error("npm 包缺少强完整性摘要");
        reply({ name: meta.name, version: meta.version, integrity: meta.dist.integrity, bins: nodeBins(meta) });
        return;
      }
      const input = String(params.input ?? params.query ?? "").slice(0, 500);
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
      if (sourceType === "npm" && (!params.version || params.version === "latest" || !params.expectedIntegrity)) {
        throw new Error("安装前请先确认 npm 精确版本和摘要");
      }
      const installed = await deployPlugin(daemonConfig.homeDir, this.services.plugins.pluginScanner, sourceType,
        async myagentHome => sourceType === "npm"
        ? await installNpmPlugin({
            myagentHome,
            packageName: String(params.packageName ?? ""),
            mcpBin: typeof params.mcpBin === "string" ? params.mcpBin : undefined,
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
      this.services.events.broadcast({ type: "pluginV2.changed", phase: "installed" });
      this.services.events.broadcast({ type: "models.updated" });
      reply(installed);
    }
  };
}
