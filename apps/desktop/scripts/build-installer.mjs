import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { verifyMacBundles } from "../../../scripts/diagnostics/desktop-macos.mjs";
import { labelInstaller } from "../../../scripts/desktop-artifacts.mjs";
import { bundleFixedMac, macSigningMode, takeMacSigningSecrets } from "../../../scripts/desktop-macos-signing.mjs";

// 本地打包安装包：先编译 sidecar，再执行 tauri build。
// tauri.conf.json 开启了 createUpdaterArtifacts，签名私钥缺失会让构建最后一步直接失败；
// 这里沿用 scripts/release.mjs 的约定，默认从 ~/.myagent/updater.key 读取，
// 已通过环境变量注入（CI / 发布脚本）时不覆盖。

const desktopDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const keyPath = path.join(os.homedir(), ".myagent/updater.key");
const signing = process.platform === "darwin" ? macSigningMode(process.env, { release: false }) : "development";
const macSecrets = takeMacSigningSecrets(process.env);
const env = { ...process.env };
if (!env.TAURI_SIGNING_PRIVATE_KEY && fs.existsSync(keyPath)) {
  env.TAURI_SIGNING_PRIVATE_KEY = fs.readFileSync(keyPath, "utf8");
  env.TAURI_SIGNING_PRIVATE_KEY_PASSWORD ??= "";
}

function run(command, args, buildEnv = env) {
  const result = spawnSync(command, args, {
    cwd: desktopDir,
    env: buildEnv,
    stdio: "inherit",
    shell: process.platform === "win32"
  });
  if (result.status !== 0) process.exit(result.status ?? 1);
}

const compileEnv = { ...env };
delete compileEnv.TAURI_SIGNING_PRIVATE_KEY;
delete compileEnv.TAURI_SIGNING_PRIVATE_KEY_PASSWORD;
run("node", ["scripts/build-sidecar.mjs"], compileEnv);
if (signing === "fixed") {
  run("pnpm", ["exec", "tauri", "build", "--no-bundle"], compileEnv);
  bundleFixedMac(desktopDir, macSecrets, env);
} else {
  run("pnpm", ["exec", "tauri", "build"]);
}

const host = execFileSync("rustc", ["-vV"], { encoding: "utf8" }).match(/^host: (\S+)/m)?.[1];
if (["aarch64-apple-darwin", "x86_64-apple-darwin", "x86_64-pc-windows-msvc"].includes(host)) {
  const { version } = JSON.parse(fs.readFileSync(path.join(desktopDir, "src-tauri/tauri.conf.json"), "utf8"));
  const targetDir = env.CARGO_TARGET_DIR || path.join(desktopDir, "src-tauri/target");
  const bundleDir = path.join(targetDir, "release/bundle");
  if (host.endsWith("-apple-darwin")) {
    await verifyMacBundles(bundleDir, host, version, { signing });
  }
  labelInstaller(bundleDir, host, version);
}
