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

test("desktop relaunch bypasses tauri-plugin-process and never spawns macOS open -n", () => {
  const root = new URL("../../apps/desktop/", import.meta.url);
  const read = rel => fs.readFileSync(new URL(rel, root), "utf8");
  const pkg = JSON.parse(read("package.json"));
  const caps = JSON.parse(read("src-tauri/capabilities/default.json"));
  const cargoToml = read("src-tauri/Cargo.toml");
  const mainRs = read("src-tauri/src/main.rs");
  const libRs = read("src-tauri/src/lib.rs");
  const relaunchRs = read("src-tauri/src/app_relaunch.rs");
  const updateRs = read("src-tauri/src/update_download.rs");

  assert.equal(pkg.dependencies["@tauri-apps/plugin-process"], undefined);
  assert.ok(!caps.permissions.includes("process:allow-restart"));
  assert.doesNotMatch(cargoToml, /tauri-plugin-process/);
  assert.doesNotMatch(libRs, /tauri_plugin_process/);
  assert.match(mainRs, /maybe_run_relaunch_helper[\s\S]*myagent_desktop_lib::run/);
  assert.match(updateRs, /refresh_installed_bundle/);
  assert.match(relaunchRs, /Command::new\("\/usr\/bin\/open"\)\s*\.arg\(bundle\)/);
  assert.doesNotMatch(relaunchRs, /Command::new\("\/usr\/bin\/open"\)[\s\S]{0,120}"-n"/);
  assert.match(relaunchRs, /LSRegisterURL/);
  assert.match(relaunchRs, /EVFILT_PROC/);
});

test("macos relaunch FFI constants match Darwin SDK on arm64 and x86_64 and helper stays invisible to Dock",
  { skip: process.platform !== "darwin" }, t => {
    const relaunchRs = fs.readFileSync(new URL("../../apps/desktop/src-tauri/src/app_relaunch.rs", import.meta.url), "utf8");
    const extract = name => {
      const m = new RegExp(`const ${name}:\\s*[a-z0-9_]+\\s*=\\s*([^;]+);`).exec(relaunchRs);
      assert.ok(m, `Missing constant ${name} in app_relaunch.rs`);
      return m[1].replaceAll("_", "");
    };
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "ocira-relaunch-abi-"));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));

    // 1. Verify every hardcoded Darwin ABI constant & struct layout against Apple SDK headers on both architectures.
    const abiSource = `
      #include <stddef.h>
      #include <stdint.h>
      #include <sys/types.h>
      #include <sys/event.h>
      #include <sys/time.h>
      #include <sys/stat.h>
      #include <fcntl.h>
      #include <errno.h>
      #include <CoreFoundation/CoreFoundation.h>
      #include <CoreServices/CoreServices.h>

      _Static_assert(sizeof(struct kevent) == 32, "kevent size");
      _Static_assert(offsetof(struct kevent, ident) == 0 && sizeof(((struct kevent*)0)->ident) == 8, "ident");
      _Static_assert(offsetof(struct kevent, filter) == 8 && sizeof(((struct kevent*)0)->filter) == 2, "filter");
      _Static_assert(offsetof(struct kevent, flags) == 10 && sizeof(((struct kevent*)0)->flags) == 2, "flags");
      _Static_assert(offsetof(struct kevent, fflags) == 12 && sizeof(((struct kevent*)0)->fflags) == 4, "fflags");
      _Static_assert(offsetof(struct kevent, data) == 16 && sizeof(((struct kevent*)0)->data) == 8, "data");
      _Static_assert(offsetof(struct kevent, udata) == 24 && sizeof(((struct kevent*)0)->udata) == 8, "udata");
      _Static_assert(sizeof(struct timespec) == 16, "timespec size");
      _Static_assert(EVFILT_PROC == (${extract("EVFILT_PROC")}), "EVFILT_PROC");
      _Static_assert(EV_ADD == (${extract("EV_ADD")}), "EV_ADD");
      _Static_assert(EV_ENABLE == (${extract("EV_ENABLE")}), "EV_ENABLE");
      _Static_assert(EV_ONESHOT == (${extract("EV_ONESHOT")}), "EV_ONESHOT");
      _Static_assert(NOTE_EXIT == (${extract("NOTE_EXIT")}u), "NOTE_EXIT");
      _Static_assert(F_SETFD == (${extract("F_SETFD")}), "F_SETFD");
      _Static_assert(FD_CLOEXEC == (${extract("FD_CLOEXEC")}), "FD_CLOEXEC");
      _Static_assert(AT_FDCWD == (${extract("AT_FDCWD")}), "AT_FDCWD");
      _Static_assert(ESRCH == (${extract("ESRCH")}), "ESRCH");
      _Static_assert(EINTR == (${extract("EINTR")}), "EINTR");
      _Static_assert(sizeof(Boolean) == 1 && sizeof(OSStatus) == 4 && sizeof(CFIndex) == 8, "CF/LS types");
      int main(void) { return 0; }
    `;
    const abiFile = path.join(root, "abi.c");
    const abiBin = path.join(root, "abi");
    fs.writeFileSync(abiFile, abiSource);
    for (const arch of ["arm64", "x86_64"]) {
      execFileSync("/usr/bin/clang", ["-arch", arch, "-framework", "CoreFoundation", "-framework", "CoreServices", abiFile, "-o", abiBin]);
    }

    // 2. Verify a bundled binary linking AppKit+WebKit+CoreServices stays completely invisible to
    //    LaunchServices/Dock when running the early kqueue+LSRegisterURL helper path before NSApplication init.
    const app = path.join(root, "Ocira.app");
    const macos = path.join(app, "Contents", "MacOS");
    fs.mkdirSync(macos, { recursive: true });
    const plist = path.join(app, "Contents", "Info.plist");
    fs.writeFileSync(plist, JSON.stringify({
      CFBundlePackageType: "APPL", CFBundleIdentifier: "com.myagent.desktop.relaunch-test",
      CFBundleShortVersionString: config.version, CFBundleExecutable: "myagent-desktop"
    }));
    execFileSync("/usr/bin/plutil", ["-convert", "xml1", plist]);
    const helperBin = path.join(macos, "myagent-desktop");
    const helperC = `
      #include <stdio.h>
      #include <stdlib.h>
      #include <string.h>
      #include <unistd.h>
      #include <fcntl.h>
      #include <sys/event.h>
      #include <sys/stat.h>
      #include <CoreFoundation/CoreFoundation.h>
      #include <CoreServices/CoreServices.h>

      extern void *objc_getClass(const char *);
      int main(int argc, char **argv) {
        if (argc == 99) printf("%p", objc_getClass("NSApplication"));
        if (argc != 4) return 2;
        pid_t parent = (pid_t)atoi(argv[1]);
        const char *bundle = argv[2];
        const char *marker = argv[3];
        int kq = kqueue();
        if (kq < 0) return 3;
        fcntl(kq, F_SETFD, FD_CLOEXEC);
        struct kevent ch;
        EV_SET(&ch, parent, EVFILT_PROC, EV_ADD | EV_ENABLE | EV_ONESHOT, NOTE_EXIT, 0, NULL);
        if (kevent(kq, &ch, 1, NULL, 0, NULL) < 0) return 4;
        printf("OCIRA_RELAUNCH_ARMED %d\\n", (int)getpid());
        fflush(stdout);
        struct kevent ev;
        struct timespec ts = { 5, 0 };
        if (kevent(kq, NULL, 0, &ev, 1, &ts) <= 0 || !(ev.fflags & NOTE_EXIT)) return 5;
        utimensat(AT_FDCWD, bundle, NULL, 0);
        CFURLRef url = CFURLCreateFromFileSystemRepresentation(kCFAllocatorDefault, (const UInt8*)bundle, (CFIndex)strlen(bundle), 1);
        if (url) { LSRegisterURL(url, 1); CFRelease(url); }
        FILE *f = fopen(marker, "w");
        if (!f) return 6;
        fprintf(f, "launched-after-%d\\n", (int)parent);
        fclose(f);
        return 0;
      }
    `;
    execFileSync("/usr/bin/clang", [
      "-framework", "AppKit", "-framework", "WebKit",
      "-framework", "CoreFoundation", "-framework", "CoreServices",
      "-x", "c", "-", "-o", helperBin
    ], { input: helperC });

    const marker = path.join(root, "relaunched.txt");
    const sleeper = spawnSync("/bin/sh", ["-c", `
      /bin/sleep 10 &
      target=$!
      trap 'kill "$target" 2>/dev/null || true' EXIT
      "${helperBin}" "$target" "${app}" "${marker}" > "${root}/handshake.txt" &
      helper=$!
      for i in $(seq 1 100); do
        [ -s "${root}/handshake.txt" ] && break
        /bin/sleep 0.05
      done
      hpid=$(awk '{print $2}' "${root}/handshake.txt")
      [ -n "$hpid" ] || { echo "NO_HANDSHAKE"; exit 8; }
      lsinfo=$(/usr/bin/lsappinfo find "pid=$hpid")
      printf '%s' "$lsinfo" > "${root}/lsinfo.txt"
      # Verify marker does NOT exist while target is still alive
      if [ -e "${marker}" ]; then echo "EARLY_LAUNCH"; exit 9; fi
      kill "$target" 2>/dev/null || true
      wait "$target" 2>/dev/null || true
      wait "$helper"
    `], { encoding: "utf8" });
    assert.equal(sleeper.status, 0, sleeper.stderr || sleeper.stdout);
    assert.match(fs.readFileSync(path.join(root, "handshake.txt"), "utf8"), /^OCIRA_RELAUNCH_ARMED \d+/);
    assert.equal(fs.readFileSync(path.join(root, "lsinfo.txt"), "utf8").trim(), "");
    assert.match(fs.readFileSync(marker, "utf8"), /^launched-after-\d+/);
  });
