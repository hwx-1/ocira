import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

// Both macOS jobs can run on Intel. Always label the target, never the runner.
const targets = {
  "aarch64-apple-darwin": {
    arch: "aarch64", name: "macOS_Apple-Silicon-M-Series_arm64",
    label: "Mac · Apple M 系列（Apple Silicon，ARM64）", platform: "darwin-aarch64"
  },
  "x86_64-apple-darwin": {
    arch: "x64", name: "macOS_Intel_x64",
    label: "Mac · Intel 处理器（x64 / x86_64）", platform: "darwin-x86_64"
  },
  "x86_64-pc-windows-msvc": {
    arch: "x64", name: "Windows_x64",
    label: "Windows · Intel / AMD 64 位（x64 / x86_64）", platform: "windows-x86_64"
  }
};

export function desktopPackage(target, version) {
  if (!Object.hasOwn(targets, target)) throw new Error("Unsupported desktop target " + target);
  const { arch, name, label, platform } = targets[target];
  const windows = platform.startsWith("windows-");
  const suffix = windows ? "-setup.exe" : ".dmg";
  const installer = `Ocira_${version}_${name}${suffix}`;
  return {
    label, platform, installer,
    source: path.join(windows ? "nsis" : "dmg", `Ocira_${version}_${arch}${suffix}`),
    updater: windows ? installer : `Ocira_${arch}.app.tar.gz`,
    bundle: windows ? "nsis" : "app"
  };
}

// Only change the filename. The Windows installer itself is the signed updater.
export function labelInstaller(bundleDir, target, version, signed = true) {
  const { source, installer } = desktopPackage(target, version);
  const original = path.join(bundleDir, source);
  const labeled = path.join(path.dirname(original), installer);
  fs.renameSync(original, labeled);
  if (signed && installer.endsWith(".exe")) fs.renameSync(original + ".sig", labeled + ".sig");
  console.log("Installer: " + labeled);
  return labeled;
}

export function stageDesktopAssets(bundleDir, target, version, output, installerOnly = false) {
  const { installer, updater, bundle } = desktopPackage(target, version);
  const file = labelInstaller(bundleDir, target, version, !installerOnly);
  fs.mkdirSync(output, { recursive: true });
  fs.copyFileSync(file, path.join(output, installer));
  if (installerOnly) return;
  const archive = bundle === "app" ? path.join(bundleDir, "macos", "Ocira.app.tar.gz") : file;
  if (archive !== file) fs.copyFileSync(archive, path.join(output, updater));
  fs.copyFileSync(archive + ".sig", path.join(output, updater + ".sig"));
}

// Build the update index only after every verified platform has arrived.
export function assembleDesktopRelease(dir, repo, tag) {
  const version = tag.slice(1);
  const base = `https://github.com/${repo}/releases/download/${tag}/`;
  const platforms = {};
  const files = new Set();
  const links = [];
  for (const target of Object.keys(targets)) {
    const { label, installer, updater, platform, bundle } = desktopPackage(target, version);
    const sig = updater + ".sig";
    for (const name of [installer, updater, sig]) {
      const file = path.join(dir, name);
      const stat = fs.lstatSync(file);
      if (!stat.isFile() || !stat.size) throw new Error("Invalid release asset " + name);
      files.add(file);
    }
    const signature = fs.readFileSync(path.join(dir, sig), "utf8").trim();
    if (!signature) throw new Error("Empty updater signature " + sig);
    const entry = { signature, url: base + updater };
    platforms[platform] = platforms[`${platform}-${bundle}`] = entry;
    links.push(`- [下载 ${label} · ${path.extname(installer)}](${base}${installer})`);
  }
  const notes = "支持 Mac M 系列（ARM64）、Mac Intel（x64）和 Windows（x64）。内置执行引擎，支持应用内自动更新。";
  const body = [
    "## 下载安装包", "", ...links, "",
    "Mac 打开苹果菜单 → 关于本机，显示「芯片 Apple M…」选 M 系列，显示「处理器 Intel」选 Intel。", "",
    "Mac 首次打开时，如果系统提示无法验证开发者，请先核对下载来源和发布文件的 SHA-256，再参考 [Apple 的安全打开说明](https://support.apple.com/zh-cn/102445)。如果提示应用已损坏，请停止安装并反馈版本号和芯片型号。", "",
    "Windows 打开设置 → 系统 → 系统信息，查看「系统类型」。仅提供 x64 版，32 位 x86 系统不支持。", "",
    "已有 Ocira 可在应用内更新。手动安装只需下载上方的 .dmg 或 .exe，无需下载 .sig、.tar.gz 或 latest.json。"
  ].join("\n");
  const manifest = path.join(dir, "latest.json");
  fs.writeFileSync(manifest, JSON.stringify({ version, notes, pub_date: new Date().toISOString(), platforms }, null, 2) + "\n");
  return { files: [...files, manifest], body };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const target = process.argv[2];
  const tauri = "apps/desktop/src-tauri";
  const { version } = JSON.parse(fs.readFileSync(tauri + "/tauri.conf.json", "utf8"));
  if (process.env.GITHUB_REF_TYPE === "tag" && process.env.GITHUB_REF_NAME !== "v" + version) {
    throw new Error("Desktop version does not match release tag");
  }
  const subdir = target.endsWith("-apple-darwin") ? target : "";
  const bundleDir = path.join(process.env.CARGO_TARGET_DIR || tauri + "/target", subdir, "release/bundle");
  stageDesktopAssets(bundleDir, target, version, "desktop-assets", process.argv.includes("--installer-only"));
}
