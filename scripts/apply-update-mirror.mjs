// Optional build-time update mirror.
//
// Set the repository variable UPDATE_MIRROR_LATEST_JSON to an HTTPS URL serving a
// Tauri updater manifest that mirrors the signed release artifacts. The mirror is
// tried first; the committed GitHub Releases endpoint remains as the fallback.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const DEFAULT_CONFIG_PATH = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../apps/desktop/src-tauri/tauri.conf.json"
);

export function applyUpdateMirror(config, mirrorUrl) {
  const mirror = String(mirrorUrl ?? "").trim();
  if (!mirror) return config;

  let parsed;
  try {
    parsed = new URL(mirror);
  } catch {
    throw new Error("UPDATE_MIRROR_LATEST_JSON must be a valid URL");
  }
  if (parsed.protocol !== "https:") {
    throw new Error("UPDATE_MIRROR_LATEST_JSON must use https");
  }

  const updater = config?.plugins?.updater;
  if (!updater || !Array.isArray(updater.endpoints)) {
    throw new Error("tauri.conf.json has no updater endpoint list");
  }
  updater.endpoints = [mirror, ...updater.endpoints.filter((endpoint) => endpoint !== mirror)];
  return config;
}

export function applyUpdateMirrorFromEnv(env = process.env, configPath = DEFAULT_CONFIG_PATH) {
  const mirror = env.UPDATE_MIRROR_LATEST_JSON;
  if (!String(mirror ?? "").trim()) {
    console.log("No UPDATE_MIRROR_LATEST_JSON configured; keeping default update endpoints.");
    return false;
  }
  const config = JSON.parse(fs.readFileSync(configPath, "utf8"));
  applyUpdateMirror(config, mirror);
  fs.writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`);
  console.log(`Update mirror enabled: ${mirror}`);
  return true;
}

if (import.meta.main) {
  applyUpdateMirrorFromEnv();
}
