import { execSync } from "node:child_process";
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
try {
  execSync("bun --version", { stdio: "pipe" });
} catch {
  throw new Error(
    "未检测到 Bun，无法编译可分发的单文件 Sidecar。请安装 Bun（https://bun.sh，CI 使用 oven-sh/setup-bun）后重试。"
  );
}

const binDir = path.resolve("src-tauri/binaries");
fs.mkdirSync(binDir, { recursive: true });

// 先构建 protocol-sdk 与 agent-daemon 产物
execSync("pnpm --filter @myagent/protocol-sdk build && pnpm --filter @myagent/daemon build", {
  stdio: "inherit",
  cwd: path.resolve("../..")
});

const entry = "../../packages/agent-daemon/src/index.ts";

function compileOne(triple) {
  const bunTarget = BUN_TARGETS[triple];
  if (!bunTarget) {
    throw new Error(`暂不支持的目标平台 [${triple}]，请在 BUN_TARGETS 中补充映射`);
  }
  const ext = triple.includes("windows") ? ".exe" : "";
  const outputFile = path.join(binDir, `agent-daemon-${triple}${ext}`);
  console.log(`📦 正在为目标平台 [${triple}] 编译单文件 Sidecar: ${outputFile}`);
  execSync(
    `bun build ${entry} --compile --target=${bunTarget} --outfile "${outputFile}"`,
    { stdio: "inherit" }
  );
  return outputFile;
}

if (targetTriple === "universal-apple-darwin") {
  const arm64 = compileOne("aarch64-apple-darwin");
  const x64 = compileOne("x86_64-apple-darwin");
  const universal = path.join(binDir, "agent-daemon-universal-apple-darwin");
  execSync(`lipo -create -output "${universal}" "${arm64}" "${x64}"`, { stdio: "inherit" });
  console.log(`✅ 已合并通用二进制: ${universal}`);
} else {
  compileOne(targetTriple);
  console.log("✅ Sidecar 编译完成");
}
