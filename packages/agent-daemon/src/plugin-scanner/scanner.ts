import os from "node:os";
import path from "node:path";
import {
  PluginScanResultSchema,
  type PluginRecordView,
  type PluginScanResult,
  type PluginSourceKind
} from "@myagent/protocol-sdk/plugin-kernel";
import { ScanDiagnostics } from "./diagnostics.js";
import { scanExperts, scanExpertFile } from "./experts.js";
import { scanMcpConfig } from "./mcp.js";
import {
  scanDshDirectory,
  scanNpmNodeModules,
  scanPackageRoot,
  scanPackageTree
} from "./packages.js";
import { scanSkills, scanSingleSkillFile } from "./skills.js";
import {
  ScanAbortedError,
  ScanIo,
  isMissingError,
  errorCode,
  type ScanRoot
} from "./safe-io.js";
import type { ArtifactContext, DirectoryLocation, FileLocation, ScanSource } from "./context.js";
import type { CapabilityIdentity, FoundPlugin } from "./records.js";
import type {
  PluginScannerOptions,
  PluginScanOptions,
  PluginDiagnostic
} from "./types.js";

interface DirectoryTarget {
  operation: "skills" | "experts" | "packages" | "npm" | "dsh";
  target: ScanSource & { path: string };
  required?: boolean;
}

interface FileTarget {
  operation: "mcp" | "markdown" | "package-manifest";
  target: ScanSource & { path: string };
  required?: boolean;
  projectMcpSelection?: string;
  reportUnsupported?: boolean;
}

type Target = DirectoryTarget | FileTarget;

let scanSequence = 0;

function unique(values: string[] | undefined): string[] {
  return [...new Set((values ?? []).map((value) => path.resolve(value)))];
}

export class PluginScanner {
  constructor(private readonly options: PluginScannerOptions = {}) {}

  async scan(options: PluginScanOptions = {}): Promise<PluginScanResult> {
    const startedAt = this.now();
    const signal = options.signal;
    const io = new ScanIo({
      maxFileBytes: this.options.maxFileBytes ?? 1024 * 1024,
      frontmatterBytes: this.options.frontmatterBytes ?? 64 * 1024,
      signal,
      ...(this.options.onFileRead ? { onFileRead: this.options.onFileRead } : {})
    });
    const diagnostics = new ScanDiagnostics(this.now, options.onDiagnostic);
    const plugins = new Map<string, FoundPlugin>();
    const emittedIds = new Set<string>();
    const scannedPathSet = new Set<string>();
    const capabilityGroups = new Map<string, { kind: CapabilityIdentity["kind"]; name: string; ids: Set<string> }>();
    let canceled = false;

    const emit = (found: FoundPlugin, artifactKey: string) => {
      if (plugins.has(artifactKey)) return;
      plugins.set(artifactKey, found);
      for (const capability of found.capabilities) {
        const key = `${capability.kind}:${capability.name.trim().toLowerCase()}`;
        let group = capabilityGroups.get(key);
        if (!group) {
          group = { kind: capability.kind, name: capability.name, ids: new Set() };
          capabilityGroups.set(key, group);
        }
        group.ids.add(found.record.id);
      }
      if (!emittedIds.has(found.record.id)) {
        emittedIds.add(found.record.id);
        try {
          options.onPlugin?.(found.record);
        } catch {
          // 增量回调异常不影响扫描。
        }
      }
    };

    const ctx: ArtifactContext = {
      io,
      diagnostics,
      now: this.now,
      yieldEvery: this.options.yieldEvery ?? 20,
      emit
    };

    const targets = this.buildTargets(options);
    const roots = new Map<string, ScanRoot>();
    const completedTargets = new Set<string>();

    try {
      for (const target of targets) {
        io.checkAborted();
        const dedupeKey = `${target.operation}:${target.target.kind}:${target.target.projectPath ?? ""}:${target.target.path}`;
        if (completedTargets.has(dedupeKey)) continue;
        completedTargets.add(dedupeKey);

        let root: ScanRoot;
        try {
          root = await io.root(target.target.path);
          roots.set(target.target.path, root);
          scannedPathSet.add(target.target.path);
        } catch (error) {
          if (error instanceof ScanAbortedError) throw error;
          if (isMissingError(error) && !target.required) {
            if (target.operation === "mcp") scannedPathSet.add(target.target.path);
            continue;
          }
          diagnostics.report({
            code: isMissingError(error) ? "PATH_NOT_FOUND" : "SCAN_ROOT_UNREADABLE",
            severity: target.required ? "error" : "warning",
            path: target.target.path,
            message: isMissingError(error)
              ? `扫描路径不存在: ${target.target.path}`
              : `无法访问扫描路径: ${error instanceof Error ? error.message.slice(0, 300) : String(error)}`,
            hint: "检查路径拼写和读取权限，或移除该显式扫描路径。"
          });
          continue;
        }

        try {
          if ("operation" in target && target.operation === "mcp") {
            await scanMcpConfig(ctx, { ...target.target, root, file: root.real }, root.real, {
              ...(target.projectMcpSelection ? { projectSelection: target.projectMcpSelection } : {}),
              reportUnsupported: target.reportUnsupported
            });
          } else if (target.operation === "markdown") {
            const lower = root.real.toLowerCase();
            if (lower.endsWith("skill.md")) {
              await scanSingleSkillFile(ctx, { ...target.target, root }, root.real);
            } else {
              await Promise.all([
                scanSingleSkillFile(ctx, { ...target.target, root }, root.real),
                scanExpertFile(ctx, { ...target.target, root }, root.real)
              ]);
            }
          } else if (target.operation === "package-manifest") {
            await scanPackageRoot(ctx, { ...target.target, root, directory: path.dirname(root.real) }, path.dirname(root.real), {
              explicitManifestFile: root.real
            });
          } else {
            const location: DirectoryLocation = { ...target.target, root, directory: root.real };
            switch (target.operation) {
              case "skills":
                await scanSkills(ctx, location);
                break;
              case "experts":
                await scanExperts(ctx, location);
                break;
              case "packages":
                await scanPackageTree(ctx, location);
                break;
              case "npm":
                await scanNpmNodeModules(ctx, location);
                break;
              case "dsh":
                await scanDshDirectory(ctx, location);
                break;
            }
          }
        } catch (error) {
          if (error instanceof ScanAbortedError) throw error;
          diagnostics.report({
            code: "SOURCE_SCAN_FAILED",
            path: target.target.path,
            message: `来源扫描中断: ${error instanceof Error ? error.message.slice(0, 400) : String(error)}`,
            hint: "该来源已隔离；其他扫描路径会继续。"
          });
        }
      }
      io.checkAborted();
    } catch (error) {
      if (error instanceof ScanAbortedError || signal?.aborted) canceled = true;
      else {
        diagnostics.report({
          code: "SCAN_FAILED",
          message: `扫描提前结束: ${error instanceof Error ? error.message.slice(0, 400) : String(error)}`,
          hint: "重新扫描；已完成的条目仍会返回。"
        });
      }
    }

    const allFound = [...plugins.values()];
    const byId = new Map<string, FoundPlugin>();
    for (const found of allFound) {
      if (!byId.has(found.record.id)) byId.set(found.record.id, found);
    }

    const conflicts = [...capabilityGroups.values()]
      .filter((group) => group.ids.size >= 2)
      .map((group) => {
        const pluginIds = [...group.ids].sort();
        return {
          key: `${group.kind}:${group.name.toLowerCase()}`,
          kind: group.kind,
          pluginIds,
          resolution: "source-qualified" as const,
          message: `同名 ${group.kind} "${group.name}" 来自 ${pluginIds.length} 个来源；保留独立来源限定 ID，未静默覆盖。`
        };
      })
      .sort((a, b) => a.key.localeCompare(b.key));

    const finishedAt = this.now();
    const records = [...byId.values()]
      .map((found) => found.record)
      .sort((a, b) => a.id.localeCompare(b.id) || (a.source.manifestPath ?? "").localeCompare(b.source.manifestPath ?? ""));
    const result: PluginScanResult = {
      scanId: options.scanId ?? `scan-${startedAt.toString(36)}-${(++scanSequence).toString(36)}`,
      startedAt,
      finishedAt: Math.max(startedAt, finishedAt),
      durationMs: Math.max(0, finishedAt - startedAt),
      canceled,
      plugins: records,
      diagnostics: diagnostics.all().sort((a, b) =>
        a.at - b.at || a.code.localeCompare(b.code) || (a.path ?? "").localeCompare(b.path ?? "")
      ),
      conflicts,
      scannedPaths: [...scannedPathSet].sort()
    };

    // 契约校验只发生在内存中；不会写数据库或改变信任状态。
    return PluginScanResultSchema.parse(result);
  }

  private now = (): number => {
    const value = this.options.now?.() ?? Date.now();
    return Number.isFinite(value) ? Math.max(0, Math.floor(value)) : Date.now();
  };

  private buildTargets(options: PluginScanOptions): Target[] {
    const home = path.resolve(this.options.home ?? os.homedir());
    const myagentHome = path.resolve(this.options.myagentHome ?? path.join(home, ".myagent"));
    const projectPaths = unique(options.projectPaths ?? this.options.projectPaths);
    const explicitPaths = unique(options.explicitPaths ?? this.options.explicitPaths);
    const targets: Target[] = [];
    const addDirectory = (
      operation: DirectoryTarget["operation"],
      targetPath: string,
      kind: PluginSourceKind,
      extra: Partial<ScanSource> = {},
      required = false
    ) => {
      targets.push({
        operation,
        target: { path: targetPath, displayRoot: targetPath, kind, ...extra },
        required
      });
    };
    const addFile = (
      targetPath: string,
      kind: PluginSourceKind,
      extra: Partial<ScanSource> = {},
      operation: FileTarget["operation"] = "mcp",
      required = false,
      reportUnsupported = false
    ) => {
      targets.push({
        operation,
        target: { path: targetPath, displayRoot: extra.projectPath ?? path.dirname(targetPath), kind, ...extra },
        required,
        reportUnsupported
      });
    };

    // 用户级已知目录；不存在时静默跳过，无权限仍产生诊断。
    addDirectory("skills", path.join(home, ".agents", "skills"), "user-agents");
    addDirectory("skills", path.join(home, ".claude", "skills"), "user-claude");
    addDirectory("skills", path.join(home, ".codex", "skills"), "user-codex");
    addDirectory("skills", path.join(home, ".cursor", "skills"), "other-agent", { agent: "cursor" });
    addDirectory("skills", path.join(home, ".trae", "skills"), "other-agent", { agent: "trae" });
    addDirectory("skills", path.join(home, ".trae-cn", "skills"), "other-agent", { agent: "trae-cn" });
    addDirectory("skills", path.join(home, ".gemini", "antigravity", "skills"), "other-agent", { agent: "antigravity" });
    addDirectory("skills", path.join(home, ".gemini", "antigravity", "global_skills"), "other-agent", { agent: "antigravity" });
    addDirectory("skills", path.join(home, ".gemini", "skills"), "other-agent", { agent: "gemini" });
    addDirectory("skills", path.join(home, ".windsurf", "skills"), "other-agent", { agent: "windsurf" });
    addDirectory("skills", path.join(home, ".openclaw", "skills"), "other-agent", { agent: "openclaw" });
    addDirectory("skills", path.join(home, ".opencode", "skills"), "other-agent", { agent: "opencode" });
    addDirectory("skills", path.join(home, ".config", "opencode", "skills"), "other-agent", { agent: "opencode" });
    addDirectory("skills", path.join(myagentHome, "skills"), "user-myagent");
    addDirectory("experts", path.join(myagentHome, "experts"), "user-myagent");
    addFile(path.join(home, ".claude.json"), "user-claude");
    addFile(path.join(home, ".claude", "mcp.json"), "user-claude");
    addFile(path.join(home, ".claude", "settings.json"), "user-claude");
    addFile(path.join(home, ".codex", "config.toml"), "user-codex");
    addFile(path.join(home, ".cursor", "mcp.json"), "other-agent", { agent: "cursor" });
    addFile(path.join(home, ".trae", "mcp.json"), "other-agent", { agent: "trae" });
    addFile(path.join(home, ".gemini", "antigravity", "mcp_config.json"), "other-agent", { agent: "antigravity" });
    addFile(path.join(home, ".codeium", "windsurf", "mcp_config.json"), "other-agent", { agent: "windsurf" });
    const claudeDesktopConfig =
      process.platform === "darwin"
        ? path.join(home, "Library", "Application Support", "Claude", "claude_desktop_config.json")
        : process.platform === "win32"
          ? path.join(home, "AppData", "Roaming", "Claude", "claude_desktop_config.json")
          : path.join(home, ".config", "Claude", "claude_desktop_config.json");
    addFile(claudeDesktopConfig, "other-agent", { agent: "claude-desktop" });
    const vscodeUserMcp =
      process.platform === "darwin"
        ? path.join(home, "Library", "Application Support", "Code", "User", "mcp.json")
        : process.platform === "win32"
          ? path.join(home, "AppData", "Roaming", "Code", "User", "mcp.json")
          : path.join(home, ".config", "Code", "User", "mcp.json");
    addFile(vscodeUserMcp, "other-agent", { agent: "vscode" });
    for (const file of this.options.otherMcpConfigPaths ?? []) {
      addFile(path.resolve(file), "other-agent", { agent: "other" }, "mcp", false, true);
    }

    const npmRoots = options.npmGlobalRoots ?? this.options.npmGlobalRoots;
    const knownNpmRoots = [
      path.join(home, ".npm-global", "lib", "node_modules"),
      path.join(home, ".local", "lib", "node_modules"),
      "/opt/homebrew/lib/node_modules",
      "/usr/local/lib/node_modules",
      "/usr/lib/node_modules"
    ];
    for (const root of unique(npmRoots ?? (this.options.includeSystemNpmRoots === false
      ? []
      : knownNpmRoots))) {
      addDirectory("npm", root, "npm-global", { displayRoot: root });
    }

    const dshDirectories = options.dshDirectories ?? this.options.dshDirectories;
    for (const root of unique(dshDirectories ?? [
      path.join(home, ".dsh", "plugins"),
      path.join(myagentHome, "dsh", "plugins")
    ])) {
      addDirectory("dsh", root, "dsh-directory");
    }

    for (const projectPath of projectPaths) {
      addDirectory("skills", path.join(projectPath, ".agents", "skills"), "project-agents", { projectPath });
      addDirectory("skills", path.join(projectPath, ".claude", "skills"), "project-claude", { projectPath });
      addFile(path.join(projectPath, ".mcp.json"), "project-mcp", { projectPath, displayRoot: projectPath });
      addFile(path.join(projectPath, ".claude", "mcp.json"), "project-claude", { projectPath });
      addFile(path.join(projectPath, ".claude", "settings.json"), "project-claude", { projectPath });
      addFile(path.join(projectPath, ".cursor", "mcp.json"), "other-agent", { projectPath, agent: "cursor" });
      addFile(path.join(projectPath, ".trae", "mcp.json"), "other-agent", { projectPath, agent: "trae" });
      addFile(path.join(projectPath, ".vscode", "mcp.json"), "other-agent", { projectPath, agent: "vscode" });
      // ~/.claude.json 的项目段只用于当前登记项目，避免把其他项目配置混入。
      addFile(path.join(home, ".claude.json"), "project-claude", { projectPath }, "mcp", false, false);
      (targets[targets.length - 1] as FileTarget).projectMcpSelection = projectPath;
    }

    if (options.explicitOnly) targets.length = 0;
    for (const explicitPath of explicitPaths) {
      const lower = explicitPath.toLowerCase();
      if (lower.endsWith(".md")) {
        addFile(explicitPath, "explicit-path", {}, "markdown", true);
      } else if (lower.endsWith("package.json") || lower.endsWith("plugin.json") || lower.endsWith("dsh-plugin.json")) {
        addFile(explicitPath, "explicit-path", {}, "package-manifest", true);
      } else if (/\.(json|toml)$/.test(lower)) {
        addFile(explicitPath, "explicit-path", {}, "mcp", true, true);
      } else if (path.basename(explicitPath) === "node_modules") {
        addDirectory("npm", explicitPath, "explicit-path", {}, true);
      } else {
        addDirectory("packages", explicitPath, "explicit-path", {}, true);
        addDirectory("skills", explicitPath, "explicit-path", {}, true);
        addDirectory("experts", explicitPath, "explicit-path", {}, true);
      }
    }

    return targets;
  }
}

export function createPluginScanner(options?: PluginScannerOptions): PluginScanner {
  return new PluginScanner(options);
}

export type { PluginRecordView, PluginScanResult, PluginDiagnostic };
