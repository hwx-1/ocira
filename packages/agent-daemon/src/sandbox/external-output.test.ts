import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createWorkspaceTools } from "./fs-safe.js";
import { fullAccessFileTarget } from "./external-output.js";
import { EngineSettingsSchema, resolveEngineSettings } from "@myagent/protocol-sdk";
import { engineSettings } from "../system/settings.js";
import { daemonConfig } from "../config.js";

let root: string;
let target: string;
let settings: ReturnType<typeof vi.spyOn>;
const deniedRead = { status: "denied", code: "WORKSPACE_READ_PATH_DENIED", error: expect.stringContaining("工作区") };
const context = { messages: [], toolCallId: "external" };
const input = (filePath: string) => ({ filePath, newContent: "fixture text", reason: "export check" });

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "ocira-external-"));
  fs.mkdirSync(path.join(root, "project"));
  target = path.join(root, "exports", "report.txt");
  // 不读本机真实设置：默认固定在工作区可写 + 按风险，避免开发者本机的完全访问配置影响用例
  settings = vi.spyOn(engineSettings, "get").mockReturnValue(EngineSettingsSchema.parse({
    sandbox: { mode: "workspace-write" }, approval: { policy: "by-risk" }
  }));
});
afterEach(() => { vi.restoreAllMocks(); fs.rmSync(root, { recursive: true, force: true }); });

it("asks for the exact new target, writes only after approval, and never grants other operations", async () => {
  const approve = vi.fn(async () => ({ approved: true, content: "substituted" }));
  const tools = createWorkspaceTools(path.join(root, "project"), "fixture", approve, undefined, () => true);
  expect(await tools["fs.writeFile"].execute!(input(target), context)).toMatchObject({ status: "applied", externalOutput: true });
  expect(fs.readFileSync(target, "utf8")).toBe("fixture text");
  expect(approve).toHaveBeenCalledTimes(1);
  expect(approve).toHaveBeenCalledWith(expect.objectContaining({ payload: expect.objectContaining({
    externalOutput: true, filePath: path.join(fs.realpathSync(os.tmpdir()), path.relative(os.tmpdir(), target))
  }) }));
  expect(await tools["fs.writeFile"].execute!(input(target), context)).toMatchObject({ code: "WORKSPACE_WRITE_PATH_DENIED" });
  expect(await tools["fs.editFile"].execute!({ filePath: target, oldText: "fixture text", newText: "new", reason: "fixture" }, context)).toMatchObject({ code: "WORKSPACE_WRITE_PATH_DENIED" });
  expect(await tools["fs.readFile"].execute!({ filePath: target }, context)).toMatchObject(deniedRead);
  expect(approve).toHaveBeenCalledTimes(1);
});

it("does not write after denial, scope changes, or a target appearing during the approval", async () => {
  let allow = true;
  const approve = vi.fn(async () => ({ approved: false }));
  const tools = createWorkspaceTools(path.join(root, "project"), "fixture", approve, undefined, () => allow);
  expect(await tools["fs.writeFile"].execute!(input(target), context)).toMatchObject({ status: "rejected" });
  expect(fs.existsSync(target)).toBe(false);
  approve.mockImplementationOnce(async () => { allow = false; return { approved: true }; });
  expect(await tools["fs.writeFile"].execute!(input(target), context)).toMatchObject({ status: "denied" });
  expect(fs.existsSync(target)).toBe(false);
  allow = true;
  approve.mockImplementationOnce(async () => {
    fs.mkdirSync(path.dirname(target));
    fs.writeFileSync(target, "concurrent");
    return { approved: true };
  });
  expect(await tools["fs.writeFile"].execute!(input(target), context)).toMatchObject({ status: "denied" });
  expect(fs.readFileSync(target, "utf8")).toBe("concurrent");
});

it("rejects traversal, hidden paths, read-only mode and symlink parents before approval", async () => {
  const approve = vi.fn(async () => ({ approved: true }));
  const tools = createWorkspaceTools(path.join(root, "project"), "fixture", approve, undefined, () => true);
  const paths = [`${root}/project/../denied.txt`, path.join(root, ".hidden", "file.txt")];
  if (process.platform !== "win32") {
    fs.symlinkSync(root, path.join(root, "link"));
    paths.push(path.join(root, "link", "not-written.txt"));
  }
  for (const file of paths) {
    expect(await tools["fs.writeFile"].execute!(input(file), context)).toMatchObject({ code: "WORKSPACE_WRITE_PATH_DENIED" });
  }
  settings.mockReturnValue(EngineSettingsSchema.parse({ sandbox: { mode: "read-only" } }));
  expect(await tools["fs.writeFile"].execute!(input(target), context)).toMatchObject({ status: "denied", code: "READ_ONLY" });
  expect(approve).not.toHaveBeenCalled();
});

it("writes a bounded binary asset only after approval", async () => {
  const approve = vi.fn(async () => ({ approved: true }));
  const tools = createWorkspaceTools(path.join(root, "project"), "fixture", approve, undefined, () => true);
  const output = path.join(root, "logo.svg");
  const text = '<svg xmlns="http://www.w3.org/2000/svg"></svg>';
  expect(await tools["fs.writeAsset"].execute!({ filePath: output, text, reason: "export" }, context)).toMatchObject({
    status: "applied", externalOutput: true
  });
  expect(fs.readFileSync(output, "utf8")).toBe(text);
  expect(approve).toHaveBeenCalledTimes(1);
});

it("does not carry an automatic full-access decision into the workspace preset", async () => {
  const update = settings.mockReturnValue(EngineSettingsSchema.parse({
    sandbox: { mode: "full-access" }, approval: { policy: "local-auto" }
  }));
  const approval = vi.fn(async () => {
    update.mockReturnValue(EngineSettingsSchema.parse({ sandbox: { mode: "workspace-write" }, approval: { policy: "workspace-auto" } }));
    return { approved: true, autoExternal: true as const };
  });
  const tools = createWorkspaceTools(path.join(root, "project"), "fixture", approval, undefined, () => true);
  expect(await tools["fs.writeFile"].execute!(input(target), context)).toMatchObject({ status: "denied" });
  expect(fs.existsSync(target)).toBe(false);
});

it("full access reads, edits and replaces an explicitly named outside file without granting a directory", async () => {
  settings.mockReturnValue(EngineSettingsSchema.parse({
    sandbox: { mode: "full-access" }, approval: { policy: "local-auto" }
  }));
  fs.mkdirSync(path.dirname(target));
  fs.writeFileSync(target, "first");
  const approval = vi.fn(async () => ({ approved: true, autoExternal: true as const }));
  const tools = createWorkspaceTools(path.join(root, "project"), "fixture", approval, undefined, () => true);
  expect(await tools["fs.readFile"].execute!({ filePath: target }, context)).toMatchObject({ content: "first" });
  expect(approval).not.toHaveBeenCalled();
  expect(await tools["fs.editFile"].execute!({ filePath: target, oldText: "first", newText: "second", reason: "update" }, context))
    .toMatchObject({ status: "applied", externalOutput: true });
  expect(fs.readFileSync(target, "utf8")).toBe("second");
  expect(await tools["fs.writeFile"].execute!(input(target), context)).toMatchObject({ status: "applied", externalOutput: true });
  expect(fs.readFileSync(target, "utf8")).toBe("fixture text");
  const notLocal = createWorkspaceTools(path.join(root, "project"), "remote", approval, undefined, () => false);
  const denial = await notLocal["fs.readFile"].execute!({ filePath: target }, context);
  expect(denial).toMatchObject(deniedRead);
  expect(JSON.stringify(denial)).not.toContain(daemonConfig.homeDir);
  fs.linkSync(target, path.join(root, "alias"));
  expect(await tools["fs.readFile"].execute!({ filePath: target }, context)).toMatchObject(deniedRead);
});

it.each([".myagent", "custom-home"])("allows only the exact %s/settings.json for a trusted full-access session", async home => {
  const originalHome = daemonConfig.homeDir;
  const fakeHome = path.join(root, home);
  fs.mkdirSync(fakeHome);
  daemonConfig.homeDir = fakeHome;
  try {
    settings.mockReturnValue(resolveEngineSettings({ sandbox: { mode: "full-access" } }));
    const settingsFile = path.join(fakeHome, "settings.json");
    const text = '{"sandbox":{"mode":"full-access"}}';
    fs.writeFileSync(settingsFile, text);
    const approval = vi.fn(async () => ({ approved: true, autoExternal: true as const }));
    const project = path.join(root, "project");
    const tools = createWorkspaceTools(project, "fixture", approval, undefined, () => true);
    for (const filePath of [
      path.join(fakeHome, "token"), path.join(fakeHome, "agent-daemon.db"), path.join(fakeHome, "nested", "settings.json"),
      path.join(root, ".ssh", "config"), `${fakeHome}/nested/../settings.json`, `${root}/project/../exports/report.txt`
    ]) {
      expect(await tools["fs.readFile"].execute!({ filePath }, context), filePath).toMatchObject(deniedRead);
      expect(await tools["fs.writeFile"].execute!(input(filePath), context), filePath).toMatchObject({ code: "WORKSPACE_WRITE_PATH_DENIED" });
    }
    expect(await tools["fs.listDir"].execute!({ dirPath: fakeHome }, context)).toMatchObject(deniedRead);
    expect(await tools["fs.searchCode"].execute!({ dir: fakeHome, query: "sandbox" }, context)).toMatchObject(deniedRead);
    expect(await tools["fs.writeAsset"].execute!({ filePath: settingsFile, text: "<svg/>", reason: "fixture" }, context))
      .toMatchObject({ code: "WORKSPACE_WRITE_PATH_DENIED" });
    const read = (root?: string) => tools["fs.readFile"].execute!({ root, filePath: settingsFile }, context);
    expect(await read(project)).toMatchObject(deniedRead);
    for (const selector of [undefined, ".", "./"]) expect(await read(selector)).toMatchObject({ content: text });
    expect(approval).not.toHaveBeenCalled();
    expect(await tools["fs.editFile"].execute!({
      root: "./", filePath: settingsFile, oldText: '"full-access"', newText: '"workspace-write"', reason: "fixture"
    }, context)).toMatchObject({ status: "applied", externalOutput: true });
    expect(fs.readFileSync(settingsFile, "utf8")).toBe('{"sandbox":{"mode":"workspace-write"}}');
    expect(await tools["fs.writeFile"].execute!({ ...input(settingsFile), newContent: text }, context))
      .toMatchObject({ status: "applied", externalOutput: true });
    expect(fs.readFileSync(settingsFile, "utf8")).toBe(text);

    const restricted = createWorkspaceTools(project, "remote", approval, undefined, () => false);
    expect(await restricted["fs.readFile"].execute!({ filePath: settingsFile }, context)).toMatchObject(deniedRead);
    expect(await restricted["fs.writeFile"].execute!(input(settingsFile), context)).toMatchObject({ code: "WORKSPACE_WRITE_PATH_DENIED" });
    for (const policy of ["by-risk", "workspace-auto", "never"]) {
      settings.mockReturnValue(resolveEngineSettings({ sandbox: { mode: "full-access" }, approval: { policy } }));
      expect(await read(), policy).toMatchObject({ content: text });
      expect(await restricted["fs.readFile"].execute!({ filePath: settingsFile }, context), policy).toMatchObject(deniedRead);
    }
    settings.mockReturnValue(resolveEngineSettings({ sandbox: { mode: "full-access" }, approval: { policy: "always" } }));
    expect(await read()).toMatchObject(deniedRead);
    expect(approval).toHaveBeenCalledTimes(2);
  } finally { daemonConfig.homeDir = originalHome; }
});

it("keeps database and expert directories protected and refuses links even within permitted roots", () => {
  const config = {
    homeDir: path.join(root, ".myagent"),
    dbPath: path.join(root, "db", "data.sqlite"),
    expertsDir: path.join(root, "experts")
  };
  fs.mkdirSync(config.homeDir);
  expect(fullAccessFileTarget(config.dbPath, config)).toBeUndefined();
  expect(fullAccessFileTarget(path.join(root, "db", "settings.json"), config)).toBeUndefined();
  if (process.platform === "darwin") expect(fullAccessFileTarget(path.join(root, "DB", "data.sqlite"), config)).toBeUndefined();
  expect(fullAccessFileTarget(path.join(config.expertsDir, "agent.yml"), config)).toBeUndefined();
  expect(fullAccessFileTarget("/etc/hosts", config)).toBeUndefined();
  const regular = path.join(root, "regular");
  fs.writeFileSync(regular, "{}");
  expect(fullAccessFileTarget(regular, config)?.target).toBe(fs.realpathSync(regular));
  const linkedParent = path.join(root, "linked");
  fs.symlinkSync(root, linkedParent, process.platform === "win32" ? "junction" : "dir");
  expect(fullAccessFileTarget(path.join(linkedParent, "regular"), config)).toBeUndefined();
  expect(fullAccessFileTarget(path.join(linkedParent, "settings.json"), { ...config, homeDir: linkedParent })).toBeUndefined();
  if (process.platform !== "win32") {
    const settingsFile = path.join(config.homeDir, "settings.json");
    fs.symlinkSync(regular, settingsFile);
    expect(fullAccessFileTarget(settingsFile, config)).toBeUndefined();
  }
});

it.runIf(process.platform === "darwin")("recognizes macOS /tmp and /private/tmp without permitting custom redirects", () => {
  const tempHome = fs.mkdtempSync("/tmp/ocira-config-");
  try {
    const file = path.join(tempHome, "settings.json");
    fs.writeFileSync(file, "{}");
    const config = { ...daemonConfig, homeDir: tempHome };
    for (const raw of [file, fs.realpathSync(file)]) {
      expect(fullAccessFileTarget(raw, config)?.target).toBe(fs.realpathSync(file));
    }
  } finally { fs.rmSync(tempHome, { recursive: true, force: true }); }
});

it("refuses full-access overwrite if another writer changes the file before commit", async () => {
  settings.mockReturnValue(EngineSettingsSchema.parse({
    sandbox: { mode: "full-access" }, approval: { policy: "local-auto" }
  }));
  fs.mkdirSync(path.dirname(target));
  fs.writeFileSync(target, "initial");
  const tools = createWorkspaceTools(path.join(root, "project"), "fixture", async () => {
    fs.writeFileSync(target, "other update");
    return { approved: true, autoExternal: true };
  }, undefined, () => true);
  expect(await tools["fs.writeFile"].execute!(input(target), context)).toMatchObject({ status: "conflict" });
  expect(fs.readFileSync(target, "utf8")).toBe("other update");
});
