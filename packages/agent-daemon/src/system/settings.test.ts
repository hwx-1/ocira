import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { DEFAULT_ENGINE_SETTINGS, deepMerge } from "@myagent/protocol-sdk";

const home = fs.mkdtempSync(path.join(os.tmpdir(), "ocira-settings-store-"));
let Store: typeof import("./settings.js").EngineSettingsStore;
beforeAll(async () => {
  vi.stubEnv("MYAGENT_HOME", home);
  vi.stubEnv("DAEMON_DB_PATH", path.join(home, "unknown.db"));
  vi.stubEnv("MAX_CONCURRENT_TASKS", "invalid");
  vi.stubEnv("MAX_NODES_PER_TASK", "6");
  vi.stubEnv("APPROVAL_TIMEOUT_MS", "9999999999999");
  ({ EngineSettingsStore: Store } = await import("./settings.js"));
});
afterAll(() => { vi.unstubAllEnvs(); fs.rmSync(home, { recursive: true, force: true }); });

describe("engine settings persistence", () => {
  it("inherits valid environment settings and falls back for invalid numbers without crashing startup", () => {
    const file = path.join(home, "environment.json");
    const settings = new Store(file);
    expect(settings.getDefaults().execution.maxConcurrentTasks).toBe(DEFAULT_ENGINE_SETTINGS.execution.maxConcurrentTasks);
    expect(settings.get().execution.maxNodesPerTask).toBe(6);
    expect(settings.get().approval.timeoutMs).toBe(DEFAULT_ENGINE_SETTINGS.approval.timeoutMs);
    expect(settings.snapshot()).toMatchObject({ path: file, error: null, replaceSupported: true });
    expect(fs.existsSync(file)).toBe(false);
  });

  it("resolves legacy full access without rewriting the stored policy or explicit always/never rules", () => {
    const file = path.join(home, "permission-preset.json");
    const store = new Store(file);
    store.update({ sandbox: { mode: "full-access" }, approval: { allowedWritePaths: ["docs/"] } });
    expect(new Store(file).get().approval.policy).toBe("local-auto");
    expect(store.export().overrides.approval).toEqual({ allowedWritePaths: ["docs/"] });
    for (const policy of ["by-risk", "workspace-auto", "always", "never"]) {
      store.update({ sandbox: { mode: "full-access" }, approval: { policy } });
      const reopened = new Store(file);
      expect(reopened.get().approval.policy).toBe(["always", "never"].includes(policy) ? policy : "local-auto");
      expect(reopened.getOverrides().approval?.policy).toBe(policy);
      expect(store.update({ sandbox: { mode: "workspace-write" } }).approval.policy).toBe(policy);
    }
    store.update({ sandbox: { mode: "full-access" }, approval: { policy: null } });
    expect(store.get().approval.policy).toBe("local-auto");
    expect(store.update({ sandbox: { mode: "read-only" } }).approval.policy).toBe("by-risk");
    store.update({ sandbox: { mode: "full-access" }, approval: { policy: "local-auto" } });
    const reopened = new Store(file);
    expect(reopened.get()).toMatchObject({
      sandbox: { mode: "full-access" }, approval: { policy: "local-auto", allowedWritePaths: ["docs/"] }
    });
    reopened.update({ sandbox: { mode: "workspace-write" }, approval: { policy: "by-risk" } });
    expect(store.get()).toMatchObject({
      sandbox: { mode: "workspace-write" }, approval: { policy: "by-risk", allowedWritePaths: ["docs/"] }
    });
  });

  it("resolves full-access environment defaults only after applying the active sandbox", () => {
    const file = path.join(home, "full-env.json");
    const store = new Store(file, deepMerge(DEFAULT_ENGINE_SETTINGS, { sandbox: { mode: "full-access" } }));
    expect(store.get().approval.policy).toBe("local-auto");
    expect(store.update({ sandbox: { mode: "read-only" } }).approval.policy).toBe("by-risk");
    fs.unlinkSync(file);
    expect(store.get().approval.policy).toBe("local-auto");
    expect(store.get()).toBe(store.get());
  });

  it("merges only updated fields, replaces lists, keeps project siblings, and drops nulls back to defaults", () => {
    const file = path.join(home, "merge.json");
    const store = new Store(file);
    const project = path.join(home, "env-project");
    const other = path.join(home, "other-project");
    const events = vi.fn();
    const stop = store.onChange(events);
    store.update({ browser: { allowDownloads: true, blockedDomains: ["first", "second"] },
      environment: { projects: { [project]: { setup: "echo configured" }, [other]: { timeoutMs: 6000 } } } });
    store.update({ browser: { blockedDomains: ["third"] },
      environment: { projects: { [project]: { timeoutMs: 5000 }, [other]: null } } });
    expect(store.get().browser).toMatchObject({ allowDownloads: true, blockedDomains: ["third"] });
    expect(store.get().environment.projects[project]).toEqual({ setup: "echo configured", timeoutMs: 5000 });
    expect(store.get().environment.projects).not.toHaveProperty(other);
    expect(store.update({ browser: { showFullUrl: null, allowDownloads: null }, followUp: { mode: null } }).browser.allowDownloads).toBe(false);
    expect(JSON.parse(fs.readFileSync(file, "utf8"))).toMatchObject({ browser: { blockedDomains: ["third"] } });
    expect(store.getOverrides()).not.toHaveProperty("followUp");
    expect(store.getOverrides().browser).not.toHaveProperty("showFullUrl");
    stop();
    store.reset("browser");
    expect(store.getOverrides().browser).toBeUndefined();
    expect(store.get().environment.projects[project].timeoutMs).toBe(5000);
    expect(events).toHaveBeenCalledTimes(3);
    if (process.platform !== "win32") expect(fs.statSync(file).mode & 0o777).toBe(0o600);
  });

  it("atomically imports or resets only after validation, and persists across a fresh store", () => {
    const file = path.join(home, "replace.json");
    const store = new Store(file);
    store.update({ personalization: { customInstructions: "Keep my instructions" }, terminal: { shell: "/bin/bash" } });
    const prior = fs.readFileSync(file, "utf8");
    const events = vi.fn();
    store.onChange(events);
    for (const rejected of [
      { execution: { maxConcurrentTasks: 0 } },
      { approval: { timeoutMs: 2_147_483_648 } },
      { browser: { showFullURL: true } },
      { environment: { projects: { "relative": { setup: "echo invalid" } } } },
      { hooks: { events: [{ event: "pre-task", command: "echo invalid", timerMs: 50 }] } },
      JSON.parse('{"__proto__": {"sandbox": {"mode": "full-access"}}}')
    ]) {
      expect(() => store.update(rejected)).toThrow();
      expect(() => store.replace(rejected)).toThrow();
      expect(fs.readFileSync(file, "utf8")).toBe(prior);
    }
    expect(() => store.reset("not-a-settings-group")).toThrow();
    expect(events).not.toHaveBeenCalled();
    store.replace({ terminal: { shell: "/bin/zsh" }, notifications: { onTaskComplete: false } });
    const reopened = new Store(file);
    expect(reopened.get().personalization.customInstructions).toBe(DEFAULT_ENGINE_SETTINGS.personalization.customInstructions);
    expect(reopened.getOverrides()).toEqual({ terminal: { shell: "/bin/zsh" }, notifications: { onTaskComplete: false } });
    expect(events).toHaveBeenCalledTimes(1);
    reopened.reset();
    expect(reopened.getOverrides()).toEqual({});
    expect(reopened.get().execution.maxNodesPerTask).toBe(6);
  });

  it("keeps last-good values on malformed external edits and reloads replacement or removal", () => {
    const file = path.join(home, "external.json");
    const store = new Store(file);
    store.update({ browser: { allowPopups: true } });
    fs.writeFileSync(file, JSON.stringify({ browser: { allowPopups: "invalid", allowDownloads: true } }));
    expect(store.get().browser).toMatchObject({ allowPopups: true, allowDownloads: false });
    expect(store.getOverrides()).toEqual({ browser: { allowPopups: true } });
    expect(store.getLastError()).toBeTruthy();
    expect(JSON.parse(store.export().content)).toEqual({ browser: { allowPopups: true } });
    expect(() => store.update({ terminal: { shell: "/bin/sh" } })).toThrow(/保留上次有效配置/);
    expect(fs.readFileSync(file, "utf8")).toContain('"invalid"');
    const changed = vi.fn();
    store.onChange(changed);
    const tmp = file + ".editor";
    fs.writeFileSync(tmp, JSON.stringify({ browser: { allowDownloads: true } }));
    fs.renameSync(tmp, file);
    expect(store.snapshot()).toMatchObject({ settings: { browser: { allowDownloads: true, allowPopups: false } }, error: null });
    expect(changed).toHaveBeenCalledTimes(1);
    fs.unlinkSync(file);
    expect(store.get().browser.allowDownloads).toBe(false);
    expect(changed).toHaveBeenCalledTimes(2);
  });

  it("uses inherited defaults rather than prototype properties during protocol merges", () => {
    const patch: unknown = JSON.parse('{"__proto__":{"unexpected":true},"constructor":{"unexpected":true},"browser":{"allowDownloads":true,"prototype":{"unexpected":true}}}');
    const merged = deepMerge(DEFAULT_ENGINE_SETTINGS, patch);
    expect(Object.keys(merged)).not.toContain("constructor");
    expect(Object.keys(merged.browser)).not.toContain("prototype");
    expect(Object.getPrototypeOf(merged)).toBe(Object.prototype);
    expect(merged.browser.allowDownloads).toBe(true);
  });
});

it("persists optional sandbox networkMode, validates the value and supports resetting it", () => {
  const file = path.join(home, "sandbox-network.json");
  const store = new Store(file);
  store.update({ sandbox: { networkMode: "restricted", allowedDomains: ["fixture.example"] } });
  expect(new Store(file).get().sandbox).toMatchObject({ networkMode: "restricted", allowedDomains: ["fixture.example"] });
  expect(() => store.update({ sandbox: { networkMode: "invalid" } })).toThrow();
  expect(() => store.update({ sandbox: { networkmode: "off" } })).toThrow();
  expect(store.update({ sandbox: { networkMode: null } }).sandbox.networkMode).toBeUndefined();
});

it("defaults legacy configs without approval.mcpApproval to ask without rewriting disk, persists valid modes, and resets null", () => {
  const file = path.join(home, "mcp-approval-legacy.json");
  const legacyRaw = JSON.stringify({ sandbox: { mode: "full-access" }, approval: { policy: "never" } });
  fs.writeFileSync(file, legacyRaw);
  const store = new Store(file);
  expect(store.get().approval).toMatchObject({ policy: "never", mcpApproval: "ask" });
  expect(store.getOverrides().approval).toEqual({ policy: "never" });
  expect(fs.readFileSync(file, "utf8")).toBe(legacyRaw);

  for (const mode of ["read-only", "auto", "ask"] as const) {
    store.update({ approval: { mcpApproval: mode } });
    expect(new Store(file).get().approval.mcpApproval).toBe(mode);
    expect(new Store(file).getOverrides().approval?.mcpApproval).toBe(mode);
  }
  expect(() => store.update({ approval: { mcpApproval: "invalid" } })).toThrow();
  expect(store.update({ approval: { mcpApproval: null } }).approval.mcpApproval).toBe("ask");
  expect(store.getOverrides().approval).not.toHaveProperty("mcpApproval");
});
