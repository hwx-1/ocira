import type { PluginSourceKind } from "@myagent/protocol-sdk/plugin-kernel";
import type { ScanDiagnostics } from "./diagnostics.js";
import type { FoundPlugin } from "./records.js";
import type { ScanIo, ScanRoot } from "./safe-io.js";

export interface ScanSource {
  kind: PluginSourceKind;
  /** 用于来源展示的根；读取授权仍由 root 控制。 */
  displayRoot: string;
  projectPath?: string;
  packageName?: string;
  agent?: string;
}

export interface ArtifactContext {
  io: ScanIo;
  diagnostics: ScanDiagnostics;
  now: () => number;
  yieldEvery: number;
  emit: (found: FoundPlugin, artifactKey: string) => void;
}

export interface DirectoryLocation extends ScanSource {
  root: ScanRoot;
  directory: string;
}

export interface FileLocation extends ScanSource {
  root: ScanRoot;
  file: string;
}

export function sourceForFile(
  location: ScanSource,
  filePath: string,
  sourceKey: string,
  manifestPath = filePath
) {
  return {
    kind: location.kind,
    root: location.displayRoot,
    manifestPath,
    ...(location.projectPath ? { projectPath: location.projectPath } : {}),
    ...(location.packageName ? { packageName: location.packageName } : {}),
    sourceKey
  };
}
