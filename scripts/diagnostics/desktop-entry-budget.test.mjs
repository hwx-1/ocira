import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

test("desktop JS budget follows transitive startup assets but excludes the deferred workspace", t => {
  const root = mkdtempSync(path.join(os.tmpdir(), "desktop-entry-budget-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(path.join(root, ".vite"));
  const manifestPath = path.join(root, ".vite", "manifest.json");
  const script = fileURLToPath(new URL("./desktop-entry-budget.mjs", import.meta.url));
  const call = () => spawnSync(process.execPath, [script, root], { encoding: "utf8" });
  const manifest = {
    "index.html": { isEntry: true, file: "main.js", imports: ["shared"], dynamicImports: ["workspace"] },
    shared: { file: "shared.js", imports: ["index.html"] },
    workspace: { isDynamicEntry: true, name: "Workspace", file: "workspace.js" }
  };
  for (const name of ["FilesView", "TerminalPane", "EditorPane", "BrowserPane", "BotsPanel"]) {
    manifest[name] = { name, isDynamicEntry: true, file: `${name}.js` };
  }
  writeFileSync(manifestPath, JSON.stringify(manifest));
  writeFileSync(path.join(root, "main.js"), Buffer.alloc(30));
  writeFileSync(path.join(root, "shared.js"), Buffer.alloc(25));
  writeFileSync(path.join(root, "workspace.js"), Buffer.alloc(900000));
  const good = call();
  assert.equal(good.status, 0, good.stderr);
  assert.equal(JSON.parse(good.stdout).startupJsBytes, 55);
  assert.equal(JSON.parse(good.stdout).workspaceJsBytes, 900055);
  manifest.workspace.imports = ["TerminalPane"];
  writeFileSync(manifestPath, JSON.stringify(manifest));
  assert.match(call().stderr, /TerminalPane loaded before/);
  delete manifest.workspace.imports;
  writeFileSync(manifestPath, JSON.stringify(manifest));
  writeFileSync(path.join(root, "workspace.js"), Buffer.alloc(1_500_000));
  assert.match(call().stderr, /authenticated workspace exceeded/);
  writeFileSync(path.join(root, "shared.js"), Buffer.alloc(900000));
  assert.match(call().stderr, /exceeded the 850 KB/);
  manifest.shared.imports.push("workspace");
  writeFileSync(manifestPath, JSON.stringify(manifest));
  assert.match(call().stderr, /must load only after authentication/);
});
