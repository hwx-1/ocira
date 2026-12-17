import assert from "node:assert/strict";
import { readFile, stat } from "node:fs/promises";
import path from "node:path";

/** Verify rollout ordering, not render latency. Run a Vite build with --manifest first. */
const dist = path.resolve(process.argv[2] ?? "apps/desktop/dist");
const manifest = JSON.parse(await readFile(path.join(dist, ".vite/manifest.json"), "utf8"));
const entry = manifest["index.html"];
assert(entry?.isEntry, "Desktop HTML entry is missing");
function staticGraph(root) {
  const keys = new Set();
  function walk(key) {
    if (keys.has(key)) return;
    assert(manifest[key], "Manifest import is missing");
    keys.add(key);
    for (const dependency of manifest[key].imports ?? []) walk(dependency);
  }
  walk(root);
  return keys;
}
async function jsBytes(keys) {
  const assets = new Set([...keys].map(key => manifest[key].file).filter(file => typeof file === "string" && file.endsWith(".js")));
  return (await Promise.all([...assets].map(file => stat(path.join(dist, file))))).reduce((n, file) => n + file.size, 0);
}
const startup = staticGraph("index.html");
const workspace = (entry.dynamicImports ?? []).find(key => manifest[key]?.name === "Workspace");
assert(workspace && manifest[workspace].isDynamicEntry && !startup.has(workspace), "Workspace JS must load only after authentication");
const startupJsBytes = await jsBytes(startup);
assert(startupJsBytes <= 850_000, "Static login/diagnostic entry exceeded the 850 KB JS budget");
const initialWorkspace = new Set([...startup, ...staticGraph(workspace)]);
const deferredTools = ["FilesView", "TerminalPane", "EditorPane", "BrowserPane", "BotsPanel"];
for (const name of deferredTools) {
  const entries = Object.entries(manifest).filter(([, chunk]) => chunk.name === name);
  assert(entries.some(([, chunk]) => chunk.isDynamicEntry), `${name} is missing its deferred entry`);
  assert(entries.every(([key]) => !initialWorkspace.has(key)), `${name} loaded before the user opened that tool`);
}
const workspaceJsBytes = await jsBytes(initialWorkspace);
assert(workspaceJsBytes <= 1_500_000, "Empty authenticated workspace exceeded the 1.5 MB JS budget");
console.log(JSON.stringify({ startupJsBytes, workspaceJsBytes, workspaceDeferred: true, deferredTools }));
