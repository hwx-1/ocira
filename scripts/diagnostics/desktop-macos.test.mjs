import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { verifyMacApp } from "./desktop-macos.mjs";

const config = JSON.parse(fs.readFileSync(new URL("../../apps/desktop/src-tauri/tauri.conf.json", import.meta.url)));
const target = process.arch === "arm64" ? "aarch64-apple-darwin" : "x86_64-apple-darwin";

test("Tauri signs the outer application even without a Developer ID", () => {
  assert.equal(config.bundle.macOS.signingIdentity, "-");
  assert.ok(config.bundle.createUpdaterArtifacts);
  assert.ok(config.bundle.externalBin.includes("binaries/ocira-plugin-node"));
  assert.ok(config.bundle.resources.includes("binaries/Node-LICENSE.txt"));
});

test("an application without a resource seal cannot pass the release check", t => {
  const app = fs.mkdtempSync(path.join(os.tmpdir(), "ocira-unsealed-"));
  t.after(() => fs.rmSync(app, { recursive: true, force: true }));
  assert.throws(() => verifyMacApp(app, target, config.version), /Missing application resource seal/);
});

test("a signed engine cannot mask a broken outer app or altered resources", { skip: process.platform !== "darwin" }, t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ocira test-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const app = path.join(root, "Ocira.app");
  const contents = path.join(app, "Contents");
  const macos = path.join(contents, "MacOS");
  fs.mkdirSync(macos, { recursive: true });
  fs.mkdirSync(path.join(contents, "Resources", "binaries"), { recursive: true });
  fs.writeFileSync(path.join(contents, "Resources", "binaries", "Node-LICENSE.txt"), "fixture");
  const resource = path.join(contents, "Resources", "message.txt");
  fs.writeFileSync(resource, "original");
  const info = path.join(contents, "Info.plist");
  fs.writeFileSync(info, JSON.stringify({
    CFBundlePackageType: "APPL", CFBundleIdentifier: config.identifier,
    CFBundleShortVersionString: config.version, CFBundleExecutable: "myagent-desktop"
  }));
  execFileSync("/usr/bin/plutil", ["-convert", "xml1", info]);
  const sign = file => execFileSync("/usr/bin/codesign", ["--force", "--sign", "-", "--timestamp=none", file]);
  // Sign outside the bundle so codesign cannot infer and seal the .app.
  const binary = path.join(root, "fixture");
  execFileSync("/usr/bin/clang", ["-x", "c", "-", "-o", binary], { input: "int main(void) { return 0; }" });
  sign(binary);
  for (const name of ["myagent-desktop", "agent-daemon", "ocira-plugin-node"]) fs.copyFileSync(binary, path.join(macos, name));
  assert.throws(() => verifyMacApp(app, target, config.version), /resource seal/);
  sign(app);
  verifyMacApp(app, target, config.version);
  assert.throws(() => verifyMacApp(app, target, "0.0.0"), /CFBundleShortVersionString/);
  fs.writeFileSync(resource, "changed after signing");
  assert.throws(() => verifyMacApp(app, target, config.version), /codesign/);
});
