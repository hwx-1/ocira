import fs from "node:fs";
import path from "node:path";

export function bundledNodePath(engine: string) {
  const name = path.basename(engine);
  if (!/^agent-daemon(?:-[\w-]+)?(?:\.exe)?$/.test(name)) throw new Error("无法识别插件宿主程序名");
  return path.join(path.dirname(engine), name.replace(/^agent-daemon/, "ocira-plugin-node"));
}

export function hasBundledNode() {
  return Boolean((globalThis as { __ociraPluginNode?: boolean }).__ociraPluginNode);
}

/** Read build-time runtime metadata. Never execute a binary supplied by a package. */
export function pluginRuntimeVersion(): string | undefined {
  return hasBundledNode() ? (globalThis as { __ociraPluginNodeVersion?: string }).__ociraPluginNodeVersion :
    process.versions.bun ? undefined : process.versions.node;
}

/** A packaged engine trusts only its co-installed, target-matched runtime.
 * No PATH lookup, version subprocess, shell or daemon-as-Node fallback. */
export function pluginNodeExecutable(): string {
  if (hasBundledNode()) {
    const binary = bundledNodePath(process.execPath);
    if (!fs.lstatSync(binary, { throwIfNoEntry: false })?.isFile()) {
      throw new Error("桌面插件执行器缺失，请修复 Ocira 安装。");
    }
    fs.accessSync(binary, fs.constants.X_OK);
    return binary;
  }
  if (!process.versions.bun && process.allowedNodeEnvironmentFlags.has("--permission")) return process.execPath;
  throw new Error("开发环境需要支持 --permission 的 Node.js。正式版使用内置插件执行器。");
}

// Windows staging rejects every symlink. Avoid probing ancestors of the staged
// module (including the drive root) which the private AppContainer cannot read.
export function nodeResolutionFlags() {
  return process.platform === "win32" ? ["--preserve-symlinks-main", "--preserve-symlinks"] : [];
}

/** Hardened Runtime does not grant JIT mappings to our signed macOS helper.
 * Keep the interpreter and Node permission model consistent across all hosts. */
export function pluginNodeFlags(code: readonly string[]) {
  return [
    ...nodeResolutionFlags(),
    // Development Node 22 eagerly requires a Wasm HTTP parser even for a local
    // Response. The pinned desktop runtime supports Fetch primitives without JIT.
    ...(process.platform === "darwin" && (hasBundledNode() || Number(process.versions.node.split(".")[0]) >= 26)
      ? ["--jitless"] : []),
    "--permission",
    ...code.map(root => "--allow-fs-read=" + root)
  ];
}

let ready = false;

/** Cold Rosetta translation can outlast the IPC handshake. Share the first
 * successful readiness signal across all users of the bundled executable. */
export function nodeHandshakeBudget(normalMs: number): number {
  return !ready && hasBundledNode() && process.platform === "darwin" && process.arch === "x64"
    ? Math.max(normalMs, 60_000) : normalMs;
}

export function markNodeReady() {
  ready = true;
}
