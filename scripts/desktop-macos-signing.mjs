import { execFileSync, spawnSync } from "node:child_process";
import { createPrivateKey, randomBytes, X509Certificate } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

// Public certificate pin. Changing it invalidates existing macOS privacy and
// Keychain grants. Both architectures and every update must use the same leaf.
export const releaseCertificate = "04ED2C1E15A20E507D3A1132428686537CF4E9801D80838490111CBE833006B5";

export function macSigningMode(env, { release = true } = {}) {
  const fixed = env.OCIRA_MACOS_SIGNING_P12 || env.OCIRA_MACOS_SIGNING_PASSWORD;
  const apple = env.APPLE_SIGNING_IDENTITY && env.APPLE_SIGNING_IDENTITY !== "-";
  if (fixed && apple) throw new Error("Select exactly one macOS signing identity");
  if (apple) return "developer-id";
  if (fixed || release) {
    if (!env.OCIRA_MACOS_SIGNING_P12 || !env.OCIRA_MACOS_SIGNING_PASSWORD) {
      throw new Error("Missing OCIRA_MACOS_SIGNING_P12 or OCIRA_MACOS_SIGNING_PASSWORD. Refusing ad hoc release.");
    }
    return "fixed";
  }
  return "development";
}

// Called once at the local build entry point. The compiler, verification
// probes and release tools must never inherit the archive or its password.
export function takeMacSigningSecrets(env) {
  const secrets = {};
  for (const name of ["OCIRA_MACOS_SIGNING_P12", "OCIRA_MACOS_SIGNING_PASSWORD"]) {
    if (env[name] !== undefined) secrets[name] = env[name];
    delete env[name];
  }
  return secrets;
}

export function certificateIdentity(data, pin = releaseCertificate) {
  const cert = new X509Certificate(data);
  if (cert.fingerprint256.replaceAll(":", "") !== pin) throw new Error("Unexpected macOS release certificate");
  if (Date.now() < Date.parse(cert.validFrom) || Date.now() >= Date.parse(cert.validTo)) {
    throw new Error("macOS release certificate is outside its validity period");
  }
  // codesign selects a certificate by this identifier. The pin above uses SHA-256.
  return cert.fingerprint.replaceAll(":", "");
}

// Never include arguments, stdout or stderr from the key import in build logs.
function privateCommand(tool, args, input) {
  const result = spawnSync(tool, args, { input, env: { HOME: os.homedir(), PATH: "/usr/bin:/bin" } });
  if (result.status !== 0) throw new Error(`macOS signing failed at ${path.basename(tool)} ${args[0]}`);
  return result.stdout;
}
const security = (args, input) => privateCommand("/usr/bin/security", args, input);

function searchList() {
  const list = security(["list-keychains", "-d", "user"]).toString().trim();
  if (!list) return [];
  return list.split("\n").map(line => {
    const match = /^\s*"([^"]+)"\s*$/.exec(line);
    if (!match) throw new Error("Cannot parse macOS keychain search list");
    return match[1];
  });
}

// Tauri's APPLE_CERTIFICATE importer expects an Apple team. For a private
// signing identity, expose a short-lived keychain to codesign only while
// bundling. Do not install a trust anchor or change the default keychain.
export function withFixedIdentity(env, bundle, pin = releaseCertificate) {
  if (macSigningMode(env) !== "fixed") throw new Error("Expected the fixed macOS signing identity");
  const temp = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "ocira-sign-"));
  const keychain = path.join(temp, "signing.keychain-db");
  const password = randomBytes(32).toString("hex");
  let created = false;
  let pem;
  try {
    const archive = path.join(temp, "signing.p12");
    fs.writeFileSync(archive, Buffer.from(env.OCIRA_MACOS_SIGNING_P12, "base64"), { mode: 0o600, flag: "wx" });
    pem = privateCommand("/usr/bin/openssl", ["pkcs12", "-in", archive, "-nodes", "-passin", "stdin"],
      env.OCIRA_MACOS_SIGNING_PASSWORD + "\n");
    fs.unlinkSync(archive);
    const identity = certificateIdentity(pem, pin);
    if (!new X509Certificate(pem).checkPrivateKey(createPrivateKey(pem))) throw new Error("Mismatched macOS signing key");
    security(["create-keychain", "-p", password, keychain]);
    created = true;
    security(["set-keychain-settings", "-t", "3600", "-u", keychain]);
    security(["unlock-keychain", "-p", password, keychain]);
    security(["import", "/dev/stdin", "-f", "pemseq", "-t", "agg", "-k", keychain, "-x", "-T", "/usr/bin/codesign"], pem);
    pem.fill(0);
    security(["set-key-partition-list", "-S", "apple-tool:,apple:,codesign:", "-s", "-k", password, keychain]);
    const current = searchList();
    if (!current.includes(keychain)) security(["list-keychains", "-d", "user", "-s", ...current, keychain]);
    return bundle(identity);
  } finally {
    pem?.fill(0);
    try {
      // delete-keychain also removes this entry from the search list without
      // overwriting other changes made during the build.
      if (created) security(["delete-keychain", keychain]);
    } finally {
      fs.rmSync(temp, { recursive: true, force: true });
    }
  }
}

export function bundleFixedMac(desktop, secrets, env, args = []) {
  withFixedIdentity(secrets, identity => {
    const clean = { ...env };
    takeMacSigningSecrets(clean);
    for (const name of Object.keys(clean)) if (name.startsWith("APPLE_")) delete clean[name];
    const config = JSON.stringify({ bundle: { macOS: { signingIdentity: identity } } });
    execFileSync("pnpm", ["exec", "tauri", "bundle", ...args, "--config", config], {
      cwd: desktop, stdio: "inherit", env: { ...clean, APPLE_SIGNING_IDENTITY: identity }
    });
  });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const target = process.argv[2];
  if (!["aarch64-apple-darwin", "x86_64-apple-darwin"].includes(target)) throw new Error("Expected a macOS target");
  const secrets = takeMacSigningSecrets(process.env);
  bundleFixedMac(fileURLToPath(new URL("../apps/desktop", import.meta.url)), secrets, process.env, ["--target", target]);
}
