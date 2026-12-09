#!/usr/bin/env node
/**
 * 桌面端版本号自动 patch bump（CI 自动发版用）。
 * 同步四处版本：apps/desktop/package.json、src-tauri/tauri.conf.json、
 * src-tauri/Cargo.toml、src-tauri/Cargo.lock（myagent-desktop 包条目）。
 * 用法：node scripts/bump-desktop-version.mjs  → stdout 输出新版本号
 */
import fs from "node:fs";

const confPath = "apps/desktop/src-tauri/tauri.conf.json";
const pkgPath = "apps/desktop/package.json";
const cargoPath = "apps/desktop/src-tauri/Cargo.toml";
const lockPath = "apps/desktop/src-tauri/Cargo.lock";

const conf = JSON.parse(fs.readFileSync(confPath, "utf8"));
const current = String(conf.version);
const parts = current.split(".").map(Number);
if (parts.length !== 3 || parts.some(Number.isNaN)) {
  console.error(`无法解析当前版本号: ${current}`);
  process.exit(1);
}
const next = `${parts[0]}.${parts[1]}.${parts[2] + 1}`;

// package.json / tauri.conf.json：只替换 version 字段行，保持其余格式与键序不动
for (const p of [pkgPath, confPath]) {
  const text = fs.readFileSync(p, "utf8");
  const re = new RegExp(`("version":\\s*")${current.replace(/\./g, "\\.")}(")`);
  if (!re.test(text)) {
    console.error(`${p} 未找到 version 字段: ${current}`);
    process.exit(1);
  }
  fs.writeFileSync(p, text.replace(re, `$1${next}$2`));
}

// Cargo.toml：[package] 的 version 行
const cargo = fs.readFileSync(cargoPath, "utf8");
if (!cargo.includes(`version = "${current}"`)) {
  console.error(`Cargo.toml 未找到版本行 version = "${current}"`);
  process.exit(1);
}
fs.writeFileSync(cargoPath, cargo.replace(`version = "${current}"`, `version = "${next}"`));

// Cargo.lock：仅 myagent-desktop 包条目的 version
const lock = fs.readFileSync(lockPath, "utf8");
const lockRe = /(name = "myagent-desktop"\nversion = ")[^"]+(")/;
if (!lockRe.test(lock)) {
  console.error("Cargo.lock 未找到 myagent-desktop 包条目");
  process.exit(1);
}
fs.writeFileSync(lockPath, lock.replace(lockRe, `$1${next}$2`));

console.log(next);