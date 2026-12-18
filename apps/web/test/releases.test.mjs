import assert from "node:assert/strict";
import { test } from "node:test";
import { normalizeMacArch, pickAsset, pickMacAsset } from "../src/lib/releases.ts";

const asset = (name) => ({ name, browser_download_url: `https://example.com/${name}` });

const nativeAssets = [
  asset("Ocira_0.2.68_aarch64.dmg"),
  asset("Ocira_0.2.68_x64.dmg"),
  asset("Ocira_0.2.68_x64-setup.exe")
];

test("macOS 按芯片选择对应的 .dmg", () => {
  assert.equal(pickMacAsset(nativeAssets, "arm64")?.name, "Ocira_0.2.68_aarch64.dmg");
  assert.equal(pickMacAsset(nativeAssets, "x64")?.name, "Ocira_0.2.68_x64.dmg");
});

test("未指定芯片时不会把某一个架构的包误发给另一种 Mac", () => {
  assert.equal(pickMacAsset(nativeAssets), undefined);
});

test("指定架构缺失时回退到旧版 universal 包", () => {
  const assets = [asset("Ocira_0.2.67_universal.dmg"), asset("Ocira_0.2.67_x64.dmg")];
  assert.equal(pickMacAsset(assets, "arm64")?.name, "Ocira_0.2.67_universal.dmg");
  assert.equal(pickAsset(assets, "mac", "universal")?.name, "Ocira_0.2.67_universal.dmg");
});

test("Windows 仍选择 NSIS 安装向导", () => {
  assert.equal(pickAsset(nativeAssets, "windows")?.name, "Ocira_0.2.68_x64-setup.exe");
});

test("下载链接的芯片参数归一化", () => {
  assert.equal(normalizeMacArch("arm64"), "arm64");
  assert.equal(normalizeMacArch("aarch64"), "arm64");
  assert.equal(normalizeMacArch("x86_64"), "x64");
  assert.equal(normalizeMacArch("intel"), "x64");
  assert.equal(normalizeMacArch("universal"), "universal");
  assert.equal(normalizeMacArch("unknown"), undefined);
  assert.equal(normalizeMacArch(null), undefined);
});
