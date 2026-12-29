import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { randomBytes, X509Certificate } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { macSigningMode, withFixedIdentity, takeMacSigningSecrets } from "../desktop-macos-signing.mjs";
import { verifyFixedIdentity, verifyMacApp } from "./desktop-macos.mjs";

const config = JSON.parse(fs.readFileSync(new URL("../../apps/desktop/src-tauri/tauri.conf.json", import.meta.url)));
const target = process.arch === "arm64" ? "aarch64-apple-darwin" : "x86_64-apple-darwin";

test("computer use can open only the two relevant macOS privacy panes", () => {
  const open = new RegExp("^" + config.plugins.shell.open + "$");
  const prefix = "x-apple.systempreferences:com.apple.preference.security?Privacy_";
  for (const url of [prefix + "ScreenCapture", prefix + "Accessibility", "https://example.com/path", "mailto:test@example.com"]) {
    assert.match(url, open);
  }
  for (const url of [prefix + "AllFiles", prefix + "ScreenCapture&other=1", "file:///tmp/x", "--help", "fake:" + prefix + "Accessibility"]) {
    assert.doesNotMatch(url, open);
  }
});

test("Tauri signs the outer application even without a Developer ID", () => {
  assert.equal(config.bundle.macOS.signingIdentity, "-");
  assert.ok(config.bundle.createUpdaterArtifacts);
  assert.ok(config.bundle.externalBin.includes("binaries/ocira-plugin-node"));
  assert.ok(config.bundle.resources.includes("binaries/Node-LICENSE.txt"));
});

test("a release never silently switches to an ad hoc or incomplete identity", () => {
  const archive = { OCIRA_MACOS_SIGNING_P12: "p12" };
  const password = { OCIRA_MACOS_SIGNING_PASSWORD: "password" };
  const apple = { APPLE_SIGNING_IDENTITY: "Developer ID Application: Test (TEAM)" };
  assert.throws(() => macSigningMode({}), /Refusing ad hoc/);
  assert.throws(() => macSigningMode({ APPLE_SIGNING_IDENTITY: "-" }), /Refusing ad hoc/);
  assert.throws(() => macSigningMode(archive, { release: false }), /Missing/);
  assert.throws(() => macSigningMode(password), /Missing/);
  assert.throws(() => macSigningMode({ ...archive, ...password, ...apple }), /exactly one/);
  assert.equal(macSigningMode({}, { release: false }), "development");
  assert.equal(macSigningMode(apple), "developer-id");
  assert.equal(macSigningMode({ ...archive, ...password }), "fixed");
  const env = { ...archive, ...password, TAURI_SIGNING_PRIVATE_KEY: "updater" };
  assert.deepEqual(takeMacSigningSecrets(env), { ...archive, ...password });
  assert.deepEqual(env, { TAURI_SIGNING_PRIVATE_KEY: "updater" });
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
  assert.throws(() => verifyMacApp(app, target, config.version, "fixed"), /Missing release signing certificate/);
  assert.throws(() => verifyMacApp(app, target, "0.0.0"), /CFBundleShortVersionString/);
  fs.writeFileSync(resource, "changed after signing");
  assert.throws(() => verifyMacApp(app, target, config.version), /codesign/);
});

test("a different build can silently read the first build's isolated Keychain item only with the same signer",
  { skip: process.platform !== "darwin" }, t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "ocira keychain test-"));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const run = (tool, args, input) => execFileSync("/usr/bin/" + tool, args, {
      cwd: root, input, stdio: ["pipe", "pipe", "pipe"]
    });
    const list = () => run("security", ["list-keychains", "-d", "user"]).toString();
    const original = list();
    const keychain = path.join(root, "test.keychain-db");
    const password = randomBytes(24).toString("hex");
    run("security", ["create-keychain", "-p", password, keychain]);
    try {
      run("security", ["unlock-keychain", "-p", password, keychain]);
      run("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-sha256", "-days", "1",
        "-subj", "/CN=Ocira Test Only", "-addext", "basicConstraints=critical,CA:FALSE",
        "-addext", "keyUsage=critical,digitalSignature", "-addext", "extendedKeyUsage=critical,codeSigning",
        "-out", "fixture.pem", "-keyout", "fixture.key"]);
      const cert = new X509Certificate(fs.readFileSync(path.join(root, "fixture.pem")));
      const pin = cert.fingerprint256.replaceAll(":", "");
      const env = {
        OCIRA_MACOS_SIGNING_PASSWORD: password,
        OCIRA_MACOS_SIGNING_P12: run("openssl", ["pkcs12", "-export", "-in", "fixture.pem", "-inkey",
          "fixture.key", "-passout", "stdin"], password + "\n").toString("base64")
      };
      const shouldNotRun = () => assert.fail("unusable identities must fail before bundling");
      assert.throws(() => withFixedIdentity(env, shouldNotRun), /Unexpected macOS release certificate/);
      assert.throws(() => withFixedIdentity({ ...env, OCIRA_MACOS_SIGNING_PASSWORD: "invalid" }, shouldNotRun, pin),
        /^Error: macOS signing failed at openssl pkcs12$/);

      // Force separate processes with different code bytes. Never read the
      // login keychain or allow the system to display an authorization prompt.
      const fixture = `
        #include <Security/Security.h>
        #include <stdio.h>
        #include <string.h>
        int main(int argc, const char **argv) {
          SecKeychainRef kc = NULL;
          if (argc != 2 || SecKeychainSetUserInteractionAllowed(false) ||
              SecKeychainOpen(argv[1], &kc) || !kc) return 2;
          if (VERSION == 1)
            return SecKeychainAddGenericPassword(kc, 7, "fixture", 4, "test", 5, "dummy", NULL) != 0;
          UInt32 length = 0;
          void *data = NULL;
          OSStatus result = SecKeychainFindGenericPassword(kc, 7, "fixture", 4, "test", &length, &data, NULL);
          if (result) { printf("%d", result); return 3; }
          return length != 5 || memcmp(data, "dummy", 5);
        }
      `;
      const builds = [1, 2].map(version => {
        const app = path.join(root, String(version), "Ocira.app");
        const folder = path.join(app, "Contents", "MacOS");
        fs.mkdirSync(folder, { recursive: true });
        const info = path.join(app, "Contents", "Info.plist");
        fs.writeFileSync(info, JSON.stringify({
          CFBundlePackageType: "APPL", CFBundleIdentifier: config.identifier,
          CFBundleShortVersionString: "1.0." + version, CFBundleExecutable: "myagent-desktop"
        }));
        run("plutil", ["-convert", "xml1", info]);
        const file = path.join(folder, "agent-daemon");
        run("clang", ["-Wno-deprecated-declarations", "-DVERSION=" + version, "-framework", "Security",
          "-framework", "CoreFoundation", "-x", "c", "-", "-o", file], fixture);
        fs.copyFileSync(file, path.join(folder, "myagent-desktop"));
        return { app, file };
      });
      for (const { app, file } of builds) {
        withFixedIdentity(env, id => {
          for (const item of [file, app]) run("codesign", ["--force", "-s", id, "--options", "runtime", item]);
        }, pin);
        run("codesign", ["--verify", "--deep", "--strict", app]);
        verifyFixedIdentity(app, "com.myagent.desktop", pin);
        verifyFixedIdentity(file, "agent-daemon", pin);
        assert.throws(() => verifyFixedIdentity(file, "agent-daemon"), /Unexpected macOS release certificate/);
        assert.throws(() => verifyFixedIdentity(file, "other", pin), /unexpected designated requirement/);
        execFileSync(file, [keychain]);
      }
      for (const kind of ["app", "file"]) {
        const oldRule = run("codesign", ["--display", "-r-", builds[0][kind]]).toString().trim();
        run("codesign", ["--verify", "--strict", "-R", oldRule.replace("designated => ", "="), builds[1][kind]]);
      }
      assert.notDeepEqual(fs.readFileSync(builds[0].file), fs.readFileSync(builds[1].file));
      run("codesign", ["--force", "-s", "-", "--identifier", "agent-daemon", builds[1].file]);
      const denied = spawnSync(builds[1].file, [keychain], { encoding: "utf8" });
      assert.equal(denied.status, 3);
      assert.match(denied.stdout, /^(-25293|-25308)$/);
      assert.throws(() => withFixedIdentity(env, () => { throw new Error("simulated bundling failure"); }, pin),
        /simulated bundling failure/);
    } finally {
      run("security", ["delete-keychain", keychain]);
    }
    assert.equal(list(), original);
  });
