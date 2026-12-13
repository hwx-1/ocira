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
afterEach(async () => { await Promise.all(dirs.splice(0).map((dir) => fs.rm(dir, { force: true, recursive: true }))); });
const digest = async (dir: string) => { const snap = await snapshotWorkspace([dir]); expect(snap.ok).toBe(true); return snap.ok ? snap.digest : "error"; };
describe("真实工作区交付证据", () => {
  it("按本轮文件内容判断，而不将先前修改、提交或依赖软链接冒充新交付", async () => {
    const dir = await temp();
    await fs.writeFile(path.join(dir, "app.ts"), "old");
    execFileSync("git", ["-C", dir, "add", "app.ts"]);
    const before = await digest(dir);
    await fs.symlink("/tmp/dependency", path.join(dir, "node_modules"));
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
    const before = await digest(dir); await fs.symlink("/tmp", path.join(dir, "node_modules"));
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
