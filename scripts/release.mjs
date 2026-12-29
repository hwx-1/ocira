#!/usr/bin/env node
/**
 * Ocira 桌面端版本发布流水线（macOS host）。
 *
 * 用法：
 *   node scripts/release.mjs --version 0.2.1 --notes "更新说明"
 *   node scripts/release.mjs --version 0.2.0 --no-publish --no-commit   # 只构建签名留档
 *
 * 流程：bump 四处版本 → commit+push → tauri build（自动签名 updater 产物）
 *       → 收集 .app.tar.gz/.sig/dmg → 生成 latest.json → gh release 上传 → push tag。
 *
 * 签名私钥：~/.myagent/updater.key（不入库）；发布凭证复用 git credential 中存储的 GitHub PAT。
 * 应用内更新端点：https://github.com/hwx-1/ocira/releases/latest/download/latest.json
 */
import { execSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";
import { verifyMacBundles } from "./diagnostics/desktop-macos.mjs";
import { setDesktopVersion } from "./desktop-version.mjs";
import { desktopPackage } from "./desktop-artifacts.mjs";
import { bundleFixedMac, macSigningMode, takeMacSigningSecrets } from "./desktop-macos-signing.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DESKTOP = path.join(ROOT, "apps/desktop");
const TAURI = path.join(DESKTOP, "src-tauri");
const REPO = "hwx-1/ocira";
const KEY_PATH = path.join(os.homedir(), ".myagent/updater.key");

const argv = process.argv.slice(2);
const flag = (name) => argv.includes(name);
const opt = (name, dflt) => {
  const i = argv.indexOf(name);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : dflt;
};
const requested = opt("--version");
if (!requested || !/^\d+\.\d+\.\d+$/.test(requested)) {
  console.error("用法: node scripts/release.mjs --version <x.y.z> [--notes ...] [--no-publish] [--no-commit]");
  process.exit(1);
}
// Refuse a release with no stable signer before bumping or pushing a version.
const signing = macSigningMode(process.env, { release: !flag("--no-publish") });
const macSecrets = takeMacSigningSecrets(process.env);
if (!fs.existsSync(KEY_PATH)) {
  console.error(`[release] 缺少更新签名私钥 ${KEY_PATH}`);
  process.exit(1);
}
const version = setDesktopVersion(ROOT, requested);
const notes = opt("--notes", `Ocira v${version}`);
const tag = `v${version}`;
const run = (cmd, opts = {}) => execSync(cmd, { cwd: ROOT, stdio: "inherit", ...opts });
console.log(`[release] 版本已 bump 到 ${version}`);

// 2. 提交并推送版本 bump
if (!flag("--no-commit")) {
  run(`git add apps/desktop/package.json apps/desktop/src-tauri/tauri.conf.json apps/desktop/src-tauri/Cargo.toml apps/desktop/src-tauri/Cargo.lock`);
  run(`git commit -q -m "chore(release): ${tag}"`);
  run(`git push origin HEAD`);
}

// 3. 构建 Tauri bundle（updater 产物自动签名）
const signEnv = {
  ...process.env,
  TAURI_SIGNING_PRIVATE_KEY: fs.readFileSync(KEY_PATH, "utf8"),
  TAURI_SIGNING_PRIVATE_KEY_PATH: KEY_PATH,
  TAURI_SIGNING_PRIVATE_KEY_PASSWORD: ""
};
// 清理上次失败构建残留的 DMG 挂载（只卸载本项目 target 目录产生的镜像，不动用户其他卷）
try {
  const info = execSync("hdiutil info", { encoding: "utf8" });
  for (const block of info.split("================================================")) {
    if (block.includes("image-path") && block.includes("/my-agent-platform/apps/desktop/src-tauri/target/")) {
      const dev = block.match(/\/dev\/disk\d+/)?.[0];
      if (dev) {
        console.log(`[release] 卸载残留构建镜像 ${dev}`);
        execSync(`hdiutil detach ${dev} -force`, { stdio: "inherit" });
      }
    }
  }
} catch {
  /* 无残留则忽略 */
}
// 同一次打包生成安装镜像和更新包，避免混入上一次构建留下的 DMG。
if (signing === "fixed") {
  run("node_modules/.bin/tauri build --no-bundle", { cwd: DESKTOP });
  bundleFixedMac(DESKTOP, macSecrets, signEnv, ["--bundles", "app,dmg"]);
} else {
  run("node_modules/.bin/tauri build --bundles app,dmg", { cwd: DESKTOP, env: signEnv });
}

// 4. 收集产物
const bundleDir = path.join(process.env.CARGO_TARGET_DIR || path.join(TAURI, "target"), "release/bundle");
const hostTriple = execSync("rustc -vV", { encoding: "utf8" }).match(/host:\s+(\S+)/)[1];
const platformKey = hostTriple.startsWith("aarch64-apple") ? "darwin-aarch64" : hostTriple.startsWith("x86_64-apple") ? "darwin-x86_64" : null;
if (!platformKey) {
  console.error(`[release] 当前 host ${hostTriple} 暂不支持发布（仅 macOS）`);
  process.exit(1);
}
await verifyMacBundles(bundleDir, hostTriple, version, { signing });
const macosDir = path.join(bundleDir, "macos");
const tar = path.join(macosDir, "Ocira.app.tar.gz");
const sig = `${tar}.sig`;
if (!fs.existsSync(tar) || !fs.existsSync(sig)) {
  console.error("[release] 未找到 updater 产物（.app.tar.gz / .sig），检查 bundle.createUpdaterArtifacts 与签名环境变量");
  process.exit(1);
}
const { source, installer } = desktopPackage(hostTriple, version);
const dmg = path.join(bundleDir, source);

const outDir = path.join(ROOT, "release", tag);
fs.mkdirSync(outDir, { recursive: true });
fs.copyFileSync(tar, path.join(outDir, "Ocira.app.tar.gz"));
fs.copyFileSync(sig, path.join(outDir, "Ocira.app.tar.gz.sig"));
const dmgAsset = path.join(outDir, installer);
fs.copyFileSync(dmg, dmgAsset);

// 5. latest.json（Tauri updater 端点 manifest）
const manifest = {
  version,
  notes,
  pub_date: new Date().toISOString(),
  platforms: {
    [platformKey]: {
      signature: fs.readFileSync(sig, "utf8").trim(),
      url: `https://github.com/${REPO}/releases/download/${tag}/Ocira.app.tar.gz`
    }
  }
};
fs.writeFileSync(path.join(outDir, "latest.json"), `${JSON.stringify(manifest, null, 2)}\n`);
console.log(`[release] 产物与 latest.json 已留档: release/${tag}/`);

// 6. 发布 GitHub Release（凭证复用 git credential 存储的 PAT）
if (!flag("--no-publish")) {
  const cred = execSync("printf 'protocol=https\\nhost=github.com\\n\\n' | git credential fill", { encoding: "utf8" });
  const token = cred.match(/^password=(.+)$/m)?.[1];
  if (!token) {
    console.error("[release] 无法从 git credential 获取 GitHub 凭证，请先 git push 一次或 gh auth login");
    process.exit(1);
  }
  const ghEnv = { ...process.env, GH_TOKEN: token };
  const assets = [path.join(outDir, "Ocira.app.tar.gz"), path.join(outDir, "Ocira.app.tar.gz.sig"), path.join(outDir, "latest.json"), dmgAsset];
  const exists = execSync(`gh release view ${tag} --repo ${REPO} >/dev/null 2>&1 && echo yes || echo no`, { encoding: "utf8", env: ghEnv }).trim();
  if (exists === "yes") {
    run(`gh release upload ${tag} --repo ${REPO} --clobber ${assets.map((a) => `"${a}"`).join(" ")}`, { env: ghEnv });
  } else {
    run(`gh release create ${tag} --repo ${REPO} --target main --title "Ocira ${tag}" --notes "${notes.replace(/"/g, '\\"')}" ${assets.map((a) => `"${a}"`).join(" ")}`, { env: ghEnv });
  }
  run(`git tag -f ${tag}`);
  run(`git push origin ${tag} --force`);
  console.log(`[release] 已发布 https://github.com/${REPO}/releases/tag/${tag}`);
}
console.log("[release] 完成");
