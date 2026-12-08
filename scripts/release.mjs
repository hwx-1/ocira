#!/usr/bin/env node
/**
 * MyAgent 桌面端版本发布流水线（macOS host）。
 *
 * 用法：
 *   node scripts/release.mjs --version 0.2.1 --notes "更新说明"
 *   node scripts/release.mjs --version 0.2.0 --no-publish --no-commit   # 只构建签名留档
 *
 * 流程：bump 三处版本 → commit+push → build sidecar + tauri（自动签名 updater 产物）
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
const version = opt("--version");
const notes = opt("--notes", `MyAgent v${version}`);
if (!version || !/^\d+\.\d+\.\d+$/.test(version)) {
  console.error("用法: node scripts/release.mjs --version <x.y.z> [--notes ...] [--no-publish] [--no-commit]");
  process.exit(1);
}
const tag = `v${version}`;
const run = (cmd, opts = {}) => execSync(cmd, { cwd: ROOT, stdio: "inherit", ...opts });
const readJson = (p) => JSON.parse(fs.readFileSync(p, "utf8"));
const writeJson = (p, v) => fs.writeFileSync(p, `${JSON.stringify(v, null, 2)}\n`);

// 1. bump 版本（desktop package.json / tauri.conf.json / Cargo.toml）
const pkgPath = path.join(DESKTOP, "package.json");
const pkg = readJson(pkgPath);
pkg.version = version;
writeJson(pkgPath, pkg);
const confPath = path.join(TAURI, "tauri.conf.json");
const conf = readJson(confPath);
conf.version = version;
writeJson(confPath, conf);
const cargoPath = path.join(TAURI, "Cargo.toml");
const cargo = fs.readFileSync(cargoPath, "utf8").replace(/^version = "[^"]+"/m, `version = "${version}"`);
fs.writeFileSync(cargoPath, cargo);
console.log(`[release] 版本已 bump 到 ${version}`);

// 2. 提交并推送版本 bump
if (!flag("--no-commit")) {
  run(`git add apps/desktop/package.json apps/desktop/src-tauri/tauri.conf.json apps/desktop/src-tauri/Cargo.toml apps/desktop/src-tauri/Cargo.lock`);
  run(`git commit -q -m "chore(release): ${tag}"`);
  run(`git push origin HEAD`);
}

// 3. 构建 sidecar + Tauri  bundle（updater 产物自动签名）
if (!fs.existsSync(KEY_PATH)) {
  console.error(`[release] 缺少签名私钥 ${KEY_PATH}，先运行: pnpm --filter @myagent/desktop exec tauri signer generate -w ${KEY_PATH} -p ""`);
  process.exit(1);
}
const signEnv = {
  ...process.env,
  TAURI_SIGNING_PRIVATE_KEY: fs.readFileSync(KEY_PATH, "utf8"),
  TAURI_SIGNING_PRIVATE_KEY_PATH: KEY_PATH,
  TAURI_SIGNING_PRIVATE_KEY_PASSWORD: ""
};
run(`pnpm --filter @myagent/desktop build:sidecar`, { env: signEnv });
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
run(`node_modules/.bin/tauri build --bundles app`, { cwd: DESKTOP, env: signEnv });
// DMG 仅用于全新安装分发；macOS 偶发镜像卸载竞态导致打包失败，不阻断更新通道发布
try {
  run(`node_modules/.bin/tauri build --bundles dmg`, { cwd: DESKTOP, env: signEnv });
} catch {
  console.warn("[release] DMG 打包失败（不影响应用内更新通道），本次跳过 dmg 资产");
}

// 4. 收集产物
const bundleDir = path.join(TAURI, "target/release/bundle");
const hostTriple = execSync("rustc -vV", { encoding: "utf8" }).match(/host:\s+(\S+)/)[1];
const platformKey = hostTriple.startsWith("aarch64-apple") ? "darwin-aarch64" : hostTriple.startsWith("x86_64-apple") ? "darwin-x86_64" : null;
if (!platformKey) {
  console.error(`[release] 当前 host ${hostTriple} 暂不支持发布（仅 macOS）`);
  process.exit(1);
}
const macosDir = path.join(bundleDir, "macos");
const tar = path.join(macosDir, "MyAgent.app.tar.gz");
const sig = `${tar}.sig`;
if (!fs.existsSync(tar) || !fs.existsSync(sig)) {
  console.error("[release] 未找到 updater 产物（.app.tar.gz / .sig），检查 bundle.createUpdaterArtifacts 与签名环境变量");
  process.exit(1);
}
const dmg = fs.existsSync(path.join(bundleDir, "dmg"))
  ? fs.readdirSync(path.join(bundleDir, "dmg")).filter((f) => f.endsWith(".dmg") && f.includes(version)).map((f) => path.join(bundleDir, "dmg", f))[0]
  : null;

const outDir = path.join(ROOT, "release", tag);
fs.mkdirSync(outDir, { recursive: true });
fs.copyFileSync(tar, path.join(outDir, "MyAgent.app.tar.gz"));
fs.copyFileSync(sig, path.join(outDir, "MyAgent.app.tar.gz.sig"));
if (dmg) fs.copyFileSync(dmg, path.join(outDir, path.basename(dmg)));

// 5. latest.json（Tauri updater 端点 manifest）
const manifest = {
  version,
  notes,
  pub_date: new Date().toISOString(),
  platforms: {
    [platformKey]: {
      signature: fs.readFileSync(sig, "utf8").trim(),
      url: `https://github.com/${REPO}/releases/download/${tag}/MyAgent.app.tar.gz`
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
  const assets = [path.join(outDir, "MyAgent.app.tar.gz"), path.join(outDir, "MyAgent.app.tar.gz.sig"), path.join(outDir, "latest.json"), ...(dmg ? [path.join(outDir, path.basename(dmg))] : [])];
  const exists = execSync(`gh release view ${tag} --repo ${REPO} >/dev/null 2>&1 && echo yes || echo no`, { encoding: "utf8", env: ghEnv }).trim();
  if (exists === "yes") {
    run(`gh release upload ${tag} --repo ${REPO} --clobber ${assets.map((a) => `"${a}"`).join(" ")}`, { env: ghEnv });
  } else {
    run(`gh release create ${tag} --repo ${REPO} --target main --title "MyAgent ${tag}" --notes "${notes.replace(/"/g, '\\"')}" ${assets.map((a) => `"${a}"`).join(" ")}`, { env: ghEnv });
  }
  run(`git tag -f ${tag}`);
  run(`git push origin ${tag} --force`);
  console.log(`[release] 已发布 https://github.com/${REPO}/releases/tag/${tag}`);
}
console.log("[release] 完成");