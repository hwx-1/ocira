/**
 * Live source acquisition against a pinned public repository. Start the packaged
 * sidecar in a blank home. No bot, model, API key or workspace access is needed.
 */
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { PluginRecordView } from "@myagent/protocol-sdk/plugin-kernel";
import { startIsolatedDaemon } from "../src/testing/isolated-daemon.js";

assert(process.argv[2], "Provide a packaged agent-daemon");
const source = { owner: "anthropics", repo: "skills", ref: "719bc4d770751e89b8937629f83a2f87bcdef070",
  subpath: "skills/brand-guidelines" };
const daemon = await startIsolatedDaemon({ transport: "stdio", executable: resolve(process.argv[2]),
  startupTimeoutMs: 60000, rpcTimeoutMs: 90000 });
try {
  const result = await daemon.rpc<{ directory: string; scanned: PluginRecordView[] }>("pluginV2.install", {
    ...source, sourceType: "github", confirmSource: true, confirmPermissions: true
  });
  const meta = JSON.parse(readFileSync(join(result.directory, ".myagent-install.json"), "utf8"));
  assert.equal(meta.ref, source.ref);
  assert.equal(meta.subpath, source.subpath);
  assert.equal(meta.scriptsExecuted, false);
  assert.match(meta.integrity, /^sha256-/);
  assert(!existsSync(join(result.directory, "skills")));
  assert.equal(result.scanned.length, 1);
  const [record] = result.scanned;
  assert.equal(record.name, "brand-guidelines");
  assert.deepEqual(record.source.origin, { ...source, kind: "github", packageName: record.name, integrity: meta.integrity });
  assert.deepEqual((await daemon.rpc<PluginRecordView>("pluginV2.get", { pluginId: record.id })).source.origin, record.source.origin);
  assert.equal(record.enabled, false);
  assert.equal(record.runtime, "declarative");
  assert.deepEqual(record.manifest.permissions, []);
  assert.deepEqual(record.permissions, []);
  assert.equal(record.manifest.metadata.skillFile, join(result.directory, "SKILL.md"));
  const identity = { pluginId: record.id, fingerprint: record.fingerprint };
  const read = () => daemon.rpc<{ content: string }>("skills.read", { id: record.id });
  await assert.rejects(read(), /未找到/);
  await daemon.rpc("pluginV2.setEnabled", { ...identity, enabled: true });
  const resultText = (await read()).content;
  assert(resultText.length > 0);
  assert.equal(resultText, readFileSync(join(result.directory, "SKILL.md"), "utf8"));
  await daemon.rpc("pluginV2.setEnabled", { ...identity, enabled: false });
  await assert.rejects(read(), /未找到/);
  await daemon.rpc("pluginV2.uninstall", { ...identity, deleteFiles: true });
  assert(!existsSync(result.directory));
  console.log(JSON.stringify({ ...source, integrity: meta.integrity, name: record.name, runtime: record.runtime,
    originVerified: true, initiallyDisabled: true, noInstallScripts: true, permissions: [], readVerified: true, deniedAfterDisable: true, deleted: true }));
} finally {
  await daemon.stop();
}
