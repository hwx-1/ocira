import { createHash, randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";

// Pin the target artifact, independent of the Node version on the CI host.
// https://nodejs.org/dist/v26.15.1/SHASUMS256.txt
export const version = "26.15.1";
export const targets = {
  "aarch64-apple-darwin": ["darwin-arm64.tar.gz", "61736b6519adcc3142aba5a7cffe0763cd750f96b58a27ea4c95f109d9fe6515"],
  "x86_64-apple-darwin": ["darwin-x64.tar.gz", "e03baed9ebdf74d98987bff133984d3546458ace517fe6669c6e995ff0c61a32"],
  "x86_64-pc-windows-msvc": ["win-x64.zip", "d2547f11d5f9b9d227c73ae32ce7c47ea9acfdf1fe77421268909c5e0c37de1e"],
  "aarch64-pc-windows-msvc": ["win-arm64.zip", "41319cc1ed09ff2ec785fcc23343867d03e9479c5ebed3546a7fa50fb220729a"],
  "aarch64-unknown-linux-gnu": ["linux-arm64.tar.xz", "47740c479c839dec174bfffccda8207540211c4d33031759fa168472f2fa6420"],
  "x86_64-unknown-linux-gnu": ["linux-x64.tar.xz", "382e7f8a496c242fcfa2063d23d7904cb5b0629a6cb059e26548f047511e41ae"]
};

function proxyOptions() {
  if (process.platform !== "darwin" || process.env.HTTPS_PROXY || process.env.https_proxy) return [];
  const proxy = execFileSync("/usr/sbin/scutil", ["--proxy"], { encoding: "utf8" });
  const host = /HTTPSProxy\s*:\s*(\S+)/.exec(proxy)?.[1];
  const port = /HTTPSPort\s*:\s*(\d+)/.exec(proxy)?.[1];
  return /HTTPSEnable\s*:\s*1/.test(proxy) && host && port ? ["--proxy", `http://${host}:${port}`] : [];
}

function distribution(triple, cache) {
  if (!Object.hasOwn(targets, triple)) throw new Error("Unknown runtime target " + triple);
  const [artifact, digest] = targets[triple];
  const name = `node-v${version}-${artifact}`;
  const file = path.join(cache, name);
  const valid = candidate => fs.existsSync(candidate) && createHash("sha256").update(fs.readFileSync(candidate)).digest("hex") === digest;
  if (valid(file)) return file;
  fs.mkdirSync(cache, { recursive: true });
  const tmp = file + "." + randomUUID();
  try {
    execFileSync(process.platform === "win32" ? "curl.exe" : "curl", [
      "--fail", "--silent", "--show-error", "--location", "--proto", "=https", "--retry", "2", "--max-time", "240",
      ...proxyOptions(), "-o", tmp, `https://nodejs.org/dist/v${version}/${name}`
    ], { stdio: "inherit" });
    if (!valid(tmp)) throw new Error("Node runtime checksum mismatch for " + name);
    fs.renameSync(tmp, file);
    return file;
  } finally { fs.rmSync(tmp, { force: true }); }
}

export function bundlePluginRuntime(triple, binDir, cache = process.env.OCIRA_NODE_CACHE || path.join(os.homedir(), ".cache", "ocira-node")) {
  const archive = distribution(triple, cache);
  const win = archive.endsWith(".zip");
  const folder = path.basename(archive).replace(/\.(zip|tar\.(gz|xz))$/, "");
  const staged = fs.mkdtempSync(path.join(binDir, ".node-"));
  const output = path.join(binDir, `ocira-plugin-node-${triple}${win ? ".exe" : ""}`);
  try {
    const executable = path.join(staged, "runtime");
    const license = path.join(staged, "LICENSE");
    if (win) {
      const AdmZip = createRequire(new URL("../../../packages/agent-daemon/package.json", import.meta.url))("adm-zip");
      const zip = new AdmZip(archive);
      fs.writeFileSync(executable, zip.readFile(folder + "/node.exe"));
      fs.writeFileSync(license, zip.readFile(folder + "/LICENSE"));
    } else {
      execFileSync("tar", ["-xf", archive, "-C", staged, folder + "/bin/node", folder + "/LICENSE"]);
      fs.renameSync(path.join(staged, folder, "bin", "node"), executable);
      fs.renameSync(path.join(staged, folder, "LICENSE"), license);
      fs.chmodSync(executable, 0o755);
    }
    if (triple.endsWith("-apple-darwin")) {
      execFileSync("lipo", [executable, "-verify_arch", triple.startsWith("aarch64") ? "arm64" : "x86_64"]);
      execFileSync("/usr/bin/codesign", ["--verify", "--strict", executable]);
    }
    fs.renameSync(license, path.join(binDir, "Node-LICENSE.txt"));
    fs.renameSync(executable, output);
    return output;
  } finally { fs.rmSync(staged, { recursive: true, force: true }); }
}
