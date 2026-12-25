import fs from "node:fs";
import { daemonConfig } from "../../config.js";
import { daemonDb } from "../../db/sqlite.js";
import { importLocalPlugin } from "../../plugin-registry/install.js";
import { installNpmPlugin } from "../../plugin-registry/npm.js";
import { installGitHubPlugin, resolvePluginSource } from "../../plugin-registry/source-resolver.js";
import { isLexicalPathWithinRoot } from "@myagent/protocol-sdk/plugin-kernel";
import type { DaemonRuntime } from "../runtime/daemon-runtime.js";
import type { RpcRoutes } from "./context.js";

export class PluginInstallRpc {
  constructor(private readonly services: Pick<DaemonRuntime, "events" | "plugins">) {}

  readonly routes: RpcRoutes = {
    "pluginV2.resolve": async ({ params, reply }) => {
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
      const installed = sourceType === "npm"
        ? await installNpmPlugin({
            myagentHome: daemonConfig.homeDir,
            packageName: String(params.packageName ?? ""),
            version: params.version ? String(params.version) : undefined,
            registry: params.registry ? String(params.registry) : undefined,
            expectedIntegrity: params.expectedIntegrity ? String(params.expectedIntegrity) : undefined
          })
        : sourceType === "github"
          ? await installGitHubPlugin({
              myagentHome: daemonConfig.homeDir,
              owner: String(params.owner ?? ""),
              repo: String(params.repo ?? ""),
              ref: params.ref ? String(params.ref) : undefined,
              subpath: params.subpath ? String(params.subpath) : undefined
            })
          : importLocalPlugin({
              myagentHome: daemonConfig.homeDir,
              sourcePath: String(params.sourcePath ?? params.path ?? ""),
              sourceType
            });
      daemonDb.pluginRegistry.audit({
        action: "installed",
        decision: "allowed",
        summary: `安装 ${installed.packageName}@${installed.version}，未执行安装脚本`,
        metadata: { integrity: installed.integrity, directory: installed.directory, sourceType }
      });
      // 安装只登记不执行；返回扫描结果供 UI 再次展示清单与权限确认。
      if (!installed.manifestPath) throw new Error("安装包缺少可识别的 plugin.json/package.json/dsh-plugin.json，已保留文件但未登记");
      const scan = await this.services.plugins.pluginScanner.scan({ explicitPaths: [installed.manifestPath] });
      const ingested = this.services.plugins.pluginCenter.ingestScan(scan);
      const installedRoot = fs.realpathSync(installed.directory);
      const records = ingested.plugins.filter((record) => {
        const root = record.source.root ? fs.realpathSync(record.source.root) : "";
        const manifest = record.source.manifestPath ? fs.realpathSync(record.source.manifestPath) : "";
        return root === installedRoot
          || (installed.manifestPath && manifest === fs.realpathSync(installed.manifestPath))
          || (installed.managed && Boolean(root) && isLexicalPathWithinRoot(installedRoot, root));
      });
      this.services.events.broadcast({ type: "pluginV2.changed", phase: "installed" });
      reply({ ...installed, scanned: records, diagnostics: scan.diagnostics });
    }
  };
}
