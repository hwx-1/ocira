import { bundlePluginRuntime, version as pluginNodeVersion } from "./plugin-runtime.mjs";
import os from "node:os";
import { execFileSync, execSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

// 目标平台：默认取本机 Rust host triple；可用 --target <triple> 或 SIDECAR_TARGET 覆盖。
// 支持 universal-apple-darwin（分别编译 arm64/x64 后 lipo 合并）。
const argIndex = process.argv.indexOf("--target");
const explicitTarget =
  (argIndex !== -1 ? process.argv[argIndex + 1] : undefined) ?? process.env.SIDECAR_TARGET;

function hostTriple() {
  const rustTargetInfo = execSync("rustc -vV", { encoding: "utf8" });
  const hostMatch = rustTargetInfo.match(/host:\s+(\S+)/);
  if (!hostMatch) {
    throw new Error("无法识别当前 Rust 目标平台架构，请确认已安装 Rust 工具链");
  }
  return hostMatch[1];
}

const targetTriple = explicitTarget || hostTriple();

// Rust target triple -> Bun compile target 映射
const BUN_TARGETS = {
  "aarch64-apple-darwin": "bun-darwin-arm64",
  "x86_64-apple-darwin": "bun-darwin-x64",
  "x86_64-pc-windows-msvc": "bun-windows-x64",
  "aarch64-pc-windows-msvc": "bun-windows-arm64",
  "x86_64-unknown-linux-gnu": "bun-linux-x64",
  "aarch64-unknown-linux-gnu": "bun-linux-arm64"
};

// 强制要求 Bun：回退生成的启动脚本会引用本机绝对路径，装到其他电脑必然失效，
// 因此发行构建必须使用 Bun 编译纯单文件二进制，缺失时直接报错。
let bunVersion = "";
try {
  bunVersion = execSync("bun --version", { encoding: "utf8" }).trim();
} catch {
  throw new Error("未检测到 Bun，无法编译可分发的单文件 Sidecar。请安装 Bun（https://bun.sh，CI 使用 oven-sh/setup-bun）后重试。");
}
const [major = 0, minor = 0, patch = 0] = bunVersion.split(".").map((part) => Number.parseInt(part, 10) || 0);
// 内置 PTY：macOS / Linux 自 1.3.5，Windows ConPTY 自 1.3.14。
if (major < 1 || (major === 1 && (minor < 3 || (minor === 3 && patch < 14)))) {
  throw new Error(`Bun ${bunVersion} 过低：编译可分发 Sidecar 需要 Bun >= 1.3.14（内置跨平台 PTY），请执行 bun upgrade。`);
}

const binDir = path.resolve("src-tauri/binaries");
fs.mkdirSync(binDir, { recursive: true });

// 先构建 protocol-sdk 与 agent-daemon 产物
execSync("pnpm --filter @myagent/protocol-sdk build && pnpm --filter @myagent/daemon build", {
  stdio: "inherit",
  cwd: path.resolve("../..")
});

const entry = "../../packages/agent-daemon/src/index.ts";
// Bun keeps the path of each extra entry relative to the compiler cwd.
const workerEntries = ["documents/extract-pdf-worker.ts", "sandbox/runtime/search-worker.ts"];

function compileOne(triple) {
  const bunTarget = BUN_TARGETS[triple];
  if (!bunTarget) {
    throw new Error(`暂不支持的目标平台 [${triple}]，请在 BUN_TARGETS 中补充映射`);
  }
  const ext = triple.includes("windows") ? ".exe" : "";
  const outputFile = path.join(binDir, `agent-daemon-${triple}${ext}`);
  console.log(`📦 正在为目标平台 [${triple}] 编译单文件 Sidecar: ${outputFile}`);
  bundlePluginRuntime(triple, binDir);
  const staging = fs.mkdtempSync(path.join(os.tmpdir(), "ocira-engine-build-"));
  try {
    const adapter = path.join(staging, "dsh.mjs");
    execFileSync("bun", ["build", "../../packages/agent-daemon/src/dsh/child-entry.ts",
      "--target=node", "--format=esm", "--outfile", adapter], { stdio: "inherit" });
    // Keep this JS payload inside the signed binary on every target, including Windows.
    const ragModel = path.resolve("../../packages/agent-daemon/models/blink.bin");
    fs.writeFileSync(path.join(staging, "adapter.ts"),
      'import model from ' + JSON.stringify(ragModel) + ' with { type: "file" };\n' +
      "globalThis.__ociraRagModel = model; globalThis.__ociraPluginNode = true; globalThis.__ociraPluginNodeVersion = " +
      JSON.stringify(pluginNodeVersion) + "; globalThis.__ociraDshAdapter = " +
      JSON.stringify(fs.readFileSync(adapter, "utf8")) + ";");
    const boot = path.join(staging, "boot.ts");
    fs.writeFileSync(boot, 'import "./adapter.ts"; import ' + JSON.stringify(path.resolve(entry)) + ';');
    execFileSync("bun", ["build", boot, ...workerEntries, "--compile", "--target=" + bunTarget, "--outfile", outputFile], {
      cwd: path.dirname(path.resolve(entry)), stdio: "inherit"
    });
  } finally {
    fs.rmSync(staging, { recursive: true, force: true });
  }
  // Cross-built binaries cannot always run on the build host. Check the Mach-O slice before packaging.
  if (process.platform === "darwin" && triple.endsWith("-apple-darwin")) {
    const arch = triple.startsWith("aarch64-") ? "arm64" : "x86_64";
    // Xcode 26 treats all trailing arguments to -verify_arch as architecture names.
    execFileSync("lipo", [outputFile, "-verify_arch", arch], { stdio: "inherit" });
    // Bun can leave the signature of its *unmodified* Intel runtime on the compiled
    // executable. macOS silently rejects Keychain access for such invalid clients.
    // This intermediate signature is for development. The release bundler must
    // re-sign the final agent-daemon and app with the same persistent identity.
    execFileSync("/usr/bin/codesign", [
      "--force", "--sign", "-", "--timestamp=none", "--identifier", "com.myagent.desktop.agent-daemon", outputFile
    ], { stdio: "inherit" });
    execFileSync("/usr/bin/codesign", ["--verify", "--strict", outputFile], { stdio: "inherit" });
  }
  return outputFile;
}

if (targetTriple === "universal-apple-darwin") {
  const arm64 = compileOne("aarch64-apple-darwin");
  const x64 = compileOne("x86_64-apple-darwin");
  const universal = path.join(binDir, "agent-daemon-universal-apple-darwin");
  execSync(`lipo -create -output "${universal}" "${arm64}" "${x64}"`, { stdio: "inherit" });
  const runtime = path.join(binDir, "ocira-plugin-node-");
  execFileSync("lipo", ["-create", runtime + "aarch64-apple-darwin", runtime + "x86_64-apple-darwin",
    "-output", runtime + targetTriple], { stdio: "inherit" });
  console.log(`✅ 已合并通用二进制: ${universal}`);
} else {
  compileOne(targetTriple);
  console.log("✅ Sidecar 编译完成");
}
