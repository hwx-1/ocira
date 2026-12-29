import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { desktopPackage } from "../desktop-artifacts.mjs";
import { certificateIdentity, macSigningMode } from "../desktop-macos-signing.mjs";
import { smokeEngine } from "./stdio-engine-smoke.mjs";

const arches = { "aarch64-apple-darwin": "arm64", "x86_64-apple-darwin": "x86_64" };
const run = (tool, args) => execFileSync(tool, args, { stdio: "inherit" });

async function detachInstaller(mount) {
  // Rosetta may briefly retain a mapping after the test process has exited.
  for (let attempt = 0; ; attempt++) {
    try {
      run("/usr/bin/hdiutil", ["detach", "-quiet", mount]);
      return;
    } catch (error) {
      if (error.status !== 16 || attempt >= 5) throw error;
      await delay(2_000);
    }
  }
}

// A perfectly valid ad hoc seal still ties macOS grants to a single build.
// Inspect the actual leaf AND the designated requirement used by TCC/Keychain.
export function verifyFixedIdentity(file, identifier, pin) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ocira-leaf-"));
  try {
    const prefix = path.join(dir, "certificate");
    const requirement = execFileSync("/usr/bin/codesign", [
      "--display", "-r-", "--extract-certificates=" + prefix, file
    ], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
    if (!fs.existsSync(prefix + "0")) throw new Error("Missing release signing certificate on " + file);
    const leaf = certificateIdentity(fs.readFileSync(prefix + "0"), pin);
    const expected = `designated => identifier "${identifier}" and certificate leaf = H"${leaf.toLowerCase()}"`;
    if (requirement !== expected) throw new Error("Unstable or unexpected designated requirement on " + file);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// A valid Mach-O signature on the sidecar alone missed the v0.2.93 failure.
// Require the resource seal of the outer app and check each executable.
export function verifyMacApp(app, target, version, signing = "development") {
  if (!["development", "fixed", "developer-id"].includes(signing)) throw new Error("Unknown macOS signing mode");
  const arch = arches[target];
  if (!arch) throw new Error("Unexpected macOS target " + target);
  const contents = path.join(app, "Contents");
  const plist = path.join(contents, "Info.plist");
  if (!fs.existsSync(path.join(contents, "_CodeSignature", "CodeResources"))) {
    throw new Error("Missing application resource seal in " + app);
  }
  for (const [key, expected] of Object.entries({
    CFBundleIdentifier: "com.myagent.desktop",
    CFBundleExecutable: "myagent-desktop",
    CFBundleShortVersionString: version
  })) {
    const value = execFileSync("/usr/bin/plutil", ["-extract", key, "raw", "-o", "-", plist], { encoding: "utf8" }).trim();
    if (value !== expected) throw new Error(`Unexpected ${key} in ${app}: ${value}`);
  }
  for (const binary of ["myagent-desktop", "agent-daemon", "ocira-plugin-node"]) {
    const file = path.join(contents, "MacOS", binary);
    if (!fs.lstatSync(file).isFile()) throw new Error("Missing executable " + file);
    fs.accessSync(file, fs.constants.X_OK);
    run("/usr/bin/lipo", [file, "-verify_arch", arch]);
  }
  for (const binary of ["agent-daemon", "ocira-plugin-node"]) {
    const file = path.join(contents, "MacOS", binary);
    run("/usr/bin/codesign", ["--verify", "--strict", file]);
    if (signing === "fixed") verifyFixedIdentity(file, binary);
  }
  fs.accessSync(path.join(contents, "Resources/binaries/Node-LICENSE.txt"));
  run("/usr/bin/codesign", ["--verify", "--deep", "--strict", "--verbose=2", app]);
  if (signing === "fixed") verifyFixedIdentity(app, "com.myagent.desktop");
  if (signing === "developer-id") {
    run("/usr/bin/xcrun", ["stapler", "validate", app]);
    run("/usr/sbin/spctl", ["--assess", "--type", "execute", "--verbose=2", app]);
  }
}

// Verify what users receive, before renaming or uploading anything. Never
// change a file inside the updater archive after Tauri has signed it.
export async function verifyMacBundles(bundleDir, target, version, {
  installerOnly = false,
  smoke = process.arch === (arches[target] === "arm64" ? "arm64" : "x64"),
  signing = macSigningMode(process.env, { release: false })
} = {}) {
  if (process.platform !== "darwin" || !arches[target]) throw new Error("Expected a macOS build on a Mac");
  const dmg = path.join(bundleDir, desktopPackage(target, version).source);
  if (signing === "fixed") {
    run("/usr/bin/codesign", ["--verify", "--strict", dmg]);
    verifyFixedIdentity(dmg, path.basename(dmg, ".dmg"));
  }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ocira-verify-"));
  const mount = path.join(dir, "installer");
  const installed = path.join(mount, "Ocira.app");
  fs.mkdirSync(mount);
  let mounted = false;
  try {
    run("/usr/bin/hdiutil", ["attach", "-quiet", "-readonly", "-nobrowse", "-noautoopen", "-mountpoint", mount, dmg]);
    mounted = true;
    verifyMacApp(installed, target, version, signing);
    if (!installerOnly) {
      const archive = path.join(bundleDir, "macos/Ocira.app.tar.gz");
      const update = path.join(dir, "Ocira.app");
      run("/usr/bin/tar", ["-xzf", archive, "-C", dir, "Ocira.app"]);
      verifyMacApp(update, target, version, signing);
      run("/usr/bin/diff", ["-qr", installed, update]);
    }
    // Cross-builds always get the static checks above. Execution is opt-in
    // for a non-native binary (e.g. a Mac with Rosetta installed).
    if (smoke) {
      // A properly sealed binary may still trap during V8 startup, or fail
      // asynchronously when initializing the provider response stream.
      run(path.join(installed, "Contents/MacOS/ocira-plugin-node"), [
        "--jitless", "--permission", "-e",
        "if (!process.permission || process.permission.has('child') || process.permission.has('net')) process.exit(1); " +
        "new Response('ok').text().then(s => { if (s !== 'ok') process.exit(2) })"
      ]);
      const engine = path.join(installed, "Contents/MacOS/agent-daemon");
      run(process.execPath, [fileURLToPath(new URL("./stdio-plugin-zip.mjs", import.meta.url)), engine]);
      console.log("Packaged engine startup and restart", await smokeEngine(engine, { readyMs: 60_000 }));
    }
  } finally {
    if (mounted) await detachInstaller(mount);
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const target = process.argv[2];
  const tauri = "apps/desktop/src-tauri";
  const { version } = JSON.parse(fs.readFileSync(path.join(tauri, "tauri.conf.json"), "utf8"));
  const root = process.env.CARGO_TARGET_DIR || path.join(tauri, "target");
  await verifyMacBundles(path.join(root, target, "release/bundle"), target, version, {
    installerOnly: process.argv.includes("--installer-only"),
    ...(process.argv.includes("--smoke") && { smoke: true }),
    ...(process.argv.includes("--developer-id") && { signing: "developer-id" }),
    ...(process.argv.includes("--fixed-identity") && { signing: "fixed" })
  });
}
