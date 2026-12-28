/**
 * pnpm --filter @myagent/daemon exec node --import tsx scripts/verify-mcp-registry.mts /path/to/agent-daemon
 * Opt-in live downloads. Isolate each install, never load an account. Only MCP
 * discovery is tested here. User-facing approvals and model calls run separately.
 */
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { PluginAuditEntry, PluginRecordView } from "@myagent/protocol-sdk/plugin-kernel";
import { startIsolatedDaemon } from "../src/testing/isolated-daemon.js";

const fixtures = [
  ["@modelcontextprotocol/server-sequential-thinking", "2.2.2", "mcp-server-sequential-thinking", "dist/index.js",
    "sha512-FcVD6RQVKQ0Pn80eb4Ju/5jxFVW4nRoa9OXT5RXht2EurhOlAauHkFi6v14/DPyFSqJWxA9Mv2kRCIOaoz7wOg=="],
  ["@modelcontextprotocol/server-memory", "2.2.4", "mcp-server-memory", "dist/index.js",
    "sha512-8ltZxbSU3+dQKDB49UTfCMhSILKdvvTCtsGf8CKiLWq9Plq73fRmSKSJV9tS1Sa+OsKeexln+WXjWPkK9bg+Ow=="],
  ["@modelcontextprotocol/server-everything", "2.5.1", "mcp-server-everything", "dist/index.js",
    "sha512-vVmCwLJuVtTyfBsXZ96XAw+U47LJBGT/dcbkErGK45CFBAkcFO4rQfQWlFYmwasVJ+lr7cwIRjx4v62+DzoShA=="],
  ["@playwright/mcp", "0.0.88", "playwright-mcp", "cli.js",
    "sha512-NvUihuqaANa3zfMz3wS5NmbqfgH+ZPEYOkdydz6fIeQaKXgzIZrxEE9tSjUl3JPeuLVwbo0s5LLPWPEDGjz3qQ=="],
  ["@upstash/context7-mcp", "4.9.20", "context7-mcp", "dist/index.js",
    "sha512-8+3Nciy1kE/MP+YFNWea2ZFRmAICtg92EpwA5gfO30gjfsRfE+zd2kCP9qZ1qFnS7VZQ+//E3zLFd5YsIrW0bQ=="]
] as const;

assert(process.argv[2], "Provide a packaged agent-daemon");
const executable = resolve(process.argv[2]);
const only = process.argv.slice(3);
const selected = fixtures.filter(([name]) => !only.length || only.includes(name));
assert(selected.length && only.every(name => selected.some(([pkg]) => name === pkg)), "Unknown fixture");

for (const [packageName, version, mcpBin, expectedEntry, expectedIntegrity] of selected) {
  const daemon = await startIsolatedDaemon({ transport: "stdio", executable, rpcTimeoutMs: 210000, startupTimeoutMs: 60000 });
  let phase = "resolve";
  try {
    const registry = "https://registry.npmjs.org";
    const spec = `npx -y ${packageName}@${version}`;
    const preview = await daemon.rpc<{ name: string; version: string; registry: string; integrity: string;
      bins: { name: string; entry: string }[]; mcpArgs?: string[] }>("pluginV2.resolve", { packageName: spec, registry });
    assert.equal(preview.name, packageName);
    assert.equal(preview.version, version);
    assert.equal(preview.registry, registry);
    assert.equal(preview.integrity, expectedIntegrity);
    assert.deepEqual(preview.mcpArgs, []);
    assert.ok(preview.bins.some(b => b.name === mcpBin && b.entry === expectedEntry));
    phase = "install";
    const result = await daemon.rpc<{ scanned: PluginRecordView[]; directory: string }>("pluginV2.install", {
      sourceType: "npm", packageName, registry, version, expectedIntegrity, mcpBin, expectedEntry, mcpArgs: preview.mcpArgs,
      confirmPermissions: true, confirmSource: true
    });
    const manifest = JSON.parse(readFileSync(join(result.directory, ".myagent-install.json"), "utf8"));
    assert.equal(manifest.scriptsExecuted, false);
    assert.equal(manifest.integrity, expectedIntegrity);
    for (const dep of Object.values(manifest.lock) as { integrity: string }[]) assert.match(dep.integrity, /^sha(256|384|512)-/);
    const [record] = result.scanned;
    const origin = { kind: "npm", registry, packageName, version, integrity: expectedIntegrity };
    assert.deepEqual(record.source.origin, origin);
    assert.deepEqual(manifest.origin, origin);
    assert.equal(record.enabled, false);
    assert.deepEqual(record.manifest.permissions.map(p => p.permission), ["process.spawn"]);
    const identity = { pluginId: record.id, fingerprint: record.fingerprint };
    const enable = (approvePermissions: boolean) => daemon.rpc<PluginRecordView>("pluginV2.setEnabled",
      { ...identity, enabled: true, approvePermissions });
    phase = "grant";
    await assert.rejects(daemon.rpc("pluginV2.setEnabled",
      { pluginId: record.id, enabled: true, approvePermissions: true }), /指纹/);
    await assert.rejects(daemon.rpc("pluginV2.approvePermissions",
      { pluginId: record.id, fingerprint: "older" }), /已更新/);
    await assert.rejects(enable(false), /process.spawn/);
    phase = "discovery";
    const live = await enable(true);
    const tools = live.runtimeState?.toolCount ?? 0;
    assert.equal(live.runtimeState?.status, "running", live.runtimeState?.lastError ?? "No running process");
    assert(tools > 0);
    phase = "revoke";
    const denied = await daemon.rpc<PluginRecordView>("pluginV2.setPermissions",
      { ...identity, permission: "process.spawn", decision: "deny" });
    assert.equal(denied.runtimeState?.status, "disabled");
    assert.equal(denied.runtimeState?.toolCount, 0);
    await assert.rejects(enable(true), /process.spawn/);
    phase = "audit";
    const audit = await daemon.rpc<PluginAuditEntry[]>("pluginV2.audit.list", { pluginId: record.id });
    assert.deepEqual(audit.find(e => e.action === "installed")?.metadata.origin, origin);
    const changes = audit.filter(row => row.action === "permission_changed").reverse();
    assert.deepEqual(changes.map(e => [e.permission, e.decision, e.metadata.before, e.metadata.after]), [
      ["process.spawn", "allowed", null, "allow"], ["process.spawn", "denied", "allow", "deny"]
    ]);
    assert.ok(changes.every(e => e.metadata.fingerprint === record.fingerprint && e.metadata.scope === "plugin-version"));
    phase = "uninstall";
    await daemon.rpc("pluginV2.uninstall", { ...identity, deleteFiles: true });
    assert(!existsSync(result.directory));
    console.log(JSON.stringify({ packageName, version, tools, dependencies: Object.keys(manifest.lock).length - 1,
      verified: true, originVerified: true, initiallyDisabled: true, noInstallScripts: true, deniedReactivation: true, staleReviewRefused: true, auditVerified: true, deleted: true }));
  } catch (error) {
    console.error(JSON.stringify({ packageName, version, phase, error: String(error).slice(0, 500) }));
    process.exitCode = 1;
  } finally { await daemon.stop(); }
}
