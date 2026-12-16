import { afterEach, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { requiresWorkspaceChangeEvidence, snapshotWorkspace } from "./workspace-evidence.js";

const dirs: string[] = [];
async function temp(git = true) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "delivery-evidence-")); dirs.push(dir);
  if (git) execFileSync("git", ["init", "-q", dir]);
  return dir;
}
async function linkDependency(dir: string) {
  const dependency = await temp(false);
  await fs.writeFile(path.join(dependency, "library.ts"), "dependency");
  await fs.symlink(dependency, path.join(dir, "node_modules"), process.platform === "win32" ? "junction" : "dir");
}
afterEach(async () => { await Promise.all(dirs.splice(0).map((dir) => fs.rm(dir, { force: true, recursive: true }))); });
const digest = async (dir: string) => { const snap = await snapshotWorkspace([dir]); expect(snap.ok).toBe(true); return snap.ok ? snap.digest : "error"; };
describe("真实工作区交付证据", () => {
  it("按本轮文件内容判断，而不将先前修改、提交或依赖软链接冒充新交付", async () => {
    const dir = await temp();
    await fs.writeFile(path.join(dir, "app.ts"), "old");
    execFileSync("git", ["-C", dir, "add", "app.ts"]);
    const before = await digest(dir);
    await linkDependency(dir);
    expect(await digest(dir)).toBe(before);
    execFileSync("git", ["-C", dir, "-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-qm", "first"]);
    expect(await digest(dir)).toBe(before);
    await fs.writeFile(path.join(dir, "app.ts"), "new");
    expect(await digest(dir)).not.toBe(before);
    const secondRound = await digest(dir);
    expect(await digest(dir)).toBe(secondRound);
    await fs.writeFile(path.join(dir, "new.ts"), "new file");
    expect(await digest(dir)).not.toBe(secondRound);
  });
  it("非 Git 工作区可检测文件变更且不遍历依赖软链接", async () => {
    const dir = await temp(false); await fs.writeFile(path.join(dir, "main.ts"), "a");
    const before = await digest(dir); await linkDependency(dir);
    expect(await digest(dir)).toBe(before);
    await fs.writeFile(path.join(dir, "main.ts"), "b"); expect(await digest(dir)).not.toBe(before);
  });
  it("只为明确的代码修改意图启用，不拦截问题、只读审查和交互 Skill", () => {
    expect(requiresWorkspaceChangeEvidence("请修复项目代码中的 bug")).toBe(true);
    expect(requiresWorkspaceChangeEvidence("implement this feature in the app")).toBe(true);
    expect(requiresWorkspaceChangeEvidence("请分析代码，不要修改代码")).toBe(false);
    expect(requiresWorkspaceChangeEvidence("如何修复项目代码？")).toBe(false);
    expect(requiresWorkspaceChangeEvidence("【用户通过 / 显式召唤的 Skill】等待用户回答，然后修复项目代码")).toBe(false);
  });
});

it("并发核验按固定顺序合并内容，等长同时间变更仍可识别，支持取消", async () => {
  const root = await temp(false);
  const files = Array.from({length: 24}, (_, i) => path.join(root, i + ".txt"));
  await Promise.all(files.map(async (file, i) => {
    await fs.writeFile(file, "a".repeat(65536 + i));
    await fs.utimes(file, 12345, 12345);
  }));
  const before = await digest(root);
  expect(await digest(root)).toBe(before);
  await fs.writeFile(files[23], "a".repeat(65536 + 22) + "b");
  await fs.utimes(files[23], 12345, 12345);
  expect(await digest(root)).not.toBe(before);
  const controller = new AbortController();
  controller.abort();
  await expect(snapshotWorkspace([root], controller.signal)).rejects.toMatchObject({ name: "AbortError" });
});
