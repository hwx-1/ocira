import fs from "node:fs";
import path from "node:path";

const desktop = "apps/desktop";
const tauri = desktop + "/src-tauri";
const config = tauri + "/tauri.conf.json";

// Patch runs from 0 to 99, minor from 0 to 9. Also handle old tags such as 0.2.101.
export function desktopVersion(version, increment = false) {
  if (!/^\d+\.\d+\.\d+$/.test(version)) throw new Error("Invalid desktop version " + version);
  const [major, minor, patch] = version.split(".").map(BigInt);
  const build = major * 1000n + minor * 100n + patch + (increment ? 1n : 0n);
  return `${build / 1000n}.${build / 100n % 10n}.${build % 100n}`;
}

// Both release paths must update exactly the same four files. Validate all before writing.
export function setDesktopVersion(root, requested) {
  const read = file => fs.readFileSync(path.join(root, file), "utf8");
  const current = JSON.parse(read(config)).version;
  const next = requested === undefined ? desktopVersion(current, true) : desktopVersion(requested);
  const jsonVersion = /("version"\s*:\s*")([^"]+)(")/;
  const cargoVersion = /(^name = "myagent-desktop"\r?\nversion = ")([^"]+)(")/m;
  const changes = [
    [desktop + "/package.json", jsonVersion],
    [config, jsonVersion],
    [tauri + "/Cargo.toml", cargoVersion],
    [tauri + "/Cargo.lock", cargoVersion]
  ].map(([file, pattern]) => {
    const text = read(file);
    if (text.match(pattern)?.[2] !== current) throw new Error(`Expected version ${current} in ${file}`);
    return [file, text.replace(pattern, (_, prefix, _old, suffix) => prefix + next + suffix)];
  });
  for (const [file, text] of changes) fs.writeFileSync(path.join(root, file), text);
  return next;
}
