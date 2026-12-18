import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createWorkspaceTools } from "./fs-safe.js";
import { EngineSettingsSchema } from "@myagent/protocol-sdk";
import { engineSettings } from "../system/settings.js";

let root: string;
let target: string;
const context = { messages: [], toolCallId: "external" };
const input = (filePath: string) => ({ filePath, newContent: "fixture text", reason: "export check" });

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "ocira-external-"));
  fs.mkdirSync(path.join(root, "project"));
  target = path.join(root, "exports", "report.txt");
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
  await expect(tools["fs.readFile"].execute!({ filePath: target }, context)).rejects.toThrow(/工作区/);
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
  vi.spyOn(engineSettings, "get").mockReturnValue(EngineSettingsSchema.parse({ sandbox: { mode: "read-only" } }));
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
  const update = vi.spyOn(engineSettings, "get").mockReturnValue(EngineSettingsSchema.parse({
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
  vi.spyOn(engineSettings, "get").mockReturnValue(EngineSettingsSchema.parse({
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
  await expect(notLocal["fs.readFile"].execute!({ filePath: target }, context)).rejects.toThrow(/工作区/);
  fs.linkSync(target, path.join(root, "alias"));
  await expect(tools["fs.readFile"].execute!({ filePath: target }, context)).rejects.toThrow(/工作区/);
});

it("refuses full-access overwrite if another writer changes the file before commit", async () => {
  vi.spyOn(engineSettings, "get").mockReturnValue(EngineSettingsSchema.parse({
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
