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
  it("混合核验时只对普通目录累计遍历预算，不受 Git 根目录排序影响", async () => {
    const parent = await temp(false);
    const [repo, plain, other] = ["a", "b", "c"].map(name => path.join(parent, name));
    execFileSync("git", ["init", "-q", repo]);
    await fs.mkdir(plain);
    await fs.mkdir(other);
    for (const root of [repo, plain, other]) await fs.writeFile(path.join(root, "x"), "a");
    await fs.writeFile(path.join(repo, "y"), "a");
    expect(await snapshotWorkspace([plain, repo], undefined, { maxFiles: 1, maxBytes: 1 }))
      .toMatchObject({ ok: true, fileCount: 3 });
    expect(await snapshotWorkspace([repo, plain, other], undefined, { maxFiles: 1 }))
      .toMatchObject({ ok: false, reasonCode: "limit_files" });
  });

  it("既有删除只改变暂存状态时，工作区指纹保持不变", async () => {
    const dir = await temp();
    const file = path.join(dir, "removed.txt");
    await fs.writeFile(file, "before\n");
    execFileSync("git", ["-C", dir, "add", "removed.txt"]);
    const present = await digest(dir);
    await fs.unlink(file);
    const removed = await digest(dir);
    expect(removed).not.toBe(present);
    execFileSync("git", ["-C", dir, "add", "-u"]);
    expect(await digest(dir)).toBe(removed);
    expect(await snapshotWorkspace([dir])).toMatchObject({ ok: true, fileCount: 0 });
  }, 15_000);

  it("文件与目录互换后，只暂存已有变化也不会改变证据", async () => {
    const root = await temp();
    const target = path.join(root, "entry");
    const nested = path.join(target, "file.txt");
    const stage = () => execFileSync("git", ["-C", root, "add", "-A"]);
    await fs.writeFile(target, "old file");
    stage();
    const original = await digest(root);
    await fs.unlink(target);
    await fs.mkdir(target);
    await fs.writeFile(nested, "new child");
    const asDirectory = await digest(root);
    expect(asDirectory).not.toBe(original);
    stage();
    expect(await digest(root)).toBe(asDirectory);
    await fs.unlink(nested);
    await fs.rmdir(target);
    await fs.writeFile(target, "new file");
    const asFile = await digest(root);
    expect(asFile).not.toBe(asDirectory);
    stage();
    expect(await digest(root)).toBe(asFile);
  }, 15_000);

  it("已跟踪目录变成链接后，只核对链接本身，外部目标的改动不算交付", async () => {
    const root = await temp();
    const outside = await temp(false);
    const other = await temp(false);
    const link = path.join(root, "lib");
    const file = path.join(link, "src", "app.ts");
    const kind = process.platform === "win32" ? "junction" : "dir";
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, "old\n");
    execFileSync("git", ["-C", root, "add", "lib/src/app.ts"]);
    const original = await digest(root);
    await fs.unlink(file);
    await fs.rmdir(path.dirname(file));
    await fs.rmdir(link);
    for (const target of [outside, other]) {
      await fs.mkdir(path.join(target, "src"));
      await fs.writeFile(path.join(target, "src", "app.ts"), "before\n");
    }
    await fs.symlink(outside, link, kind);
    try {
      const linked = await digest(root);
      expect(linked).not.toBe(original);
      await fs.writeFile(path.join(outside, "src", "app.ts"), "edited elsewhere\n");
      await fs.writeFile(path.join(outside, "new.txt"), "new elsewhere\n");
      expect(await digest(root)).toBe(linked);
      expect(await snapshotWorkspace([root])).toMatchObject({ ok: true, fileCount: 1 });
      await fs.unlink(link);
      await fs.symlink(other, link, kind);
      expect(await digest(root)).not.toBe(linked);
    } finally {
      await fs.unlink(link).catch(() => {});
    }
  }, 15_000);

  it("只核对选中的 Git 子目录，包含未跟踪文件并排除被忽略的文件", async () => {
    const root = await temp();
    const sub = path.join(root, "子 目录");
    await fs.mkdir(sub);
    await fs.writeFile(path.join(root, ".gitignore"), "*.skip\n");
    await fs.writeFile(path.join(sub, "tracked.txt"), "before");
    execFileSync("git", ["-C", root, "add", "."]);
    await fs.writeFile(path.join(sub, "new.txt"), "new");
    const before = await digest(sub);
    await fs.writeFile(path.join(root, "outside.txt"), "ignored by scope");
    await fs.writeFile(path.join(sub, "temp.skip"), "ignored by Git");
    expect(await snapshotWorkspace([sub, sub])).toEqual({ ok: true, fileCount: 2, digest: before });
    await fs.writeFile(path.join(sub, "new.txt"), "changed");
    expect(await digest(sub)).not.toBe(before);
  }, 15_000);

  it("Git 仓库的索引损坏时不降级成普通目录扫描", async () => {
    const root = await temp();
    await fs.writeFile(path.join(root, ".git", "index"), "not an index");
    expect(await snapshotWorkspace([root])).toMatchObject({ ok: false });
  }, 15_000);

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

it("大型 Git 仓库以真实文件内容核验，保持暂存/提交中性与子目录边界", async () => {
  const root = await temp();
  const sub = path.join(root, "pkg");
  await fs.mkdir(sub);
  await fs.writeFile(path.join(sub, "big.bin"), "x".repeat(2048));
  await fs.writeFile(path.join(root, "outside.txt"), "outside");
  execFileSync("git", ["-C", root, "add", "."]);
  const opts = { maxBytes: 128 };

  const snap1 = await snapshotWorkspace([sub], undefined, opts);
  expect(snap1).toMatchObject({ ok: true, strategy: "git-tree", fileCount: 1 });
  if (!snap1.ok) throw new Error("expected ok");
  expect(snap1.digest).toMatch(/^[a-f0-9]{64}$/u);

  // Committing without editing disk contents preserves the exact digest.
  execFileSync("git", ["-C", root, "-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-qm", "init"]);
  const snapCommit = await snapshotWorkspace([sub], undefined, opts);
  expect(snapCommit).toMatchObject({ ok: true, strategy: "git-tree", digest: snap1.digest });

  // Changes outside the subdirectory do not perturb its digest.
  await fs.writeFile(path.join(root, "outside.txt"), "outside-changed");
  expect(await snapshotWorkspace([sub], undefined, opts)).toMatchObject({ ok: true, digest: snap1.digest });

  // Neither Git's stat cache nor assume-unchanged may hide a same-size edit.
  expect(await digest(sub)).toBe(snap1.digest);
  execFileSync("git", ["-C", root, "update-index", "--assume-unchanged", "pkg/big.bin"]);
  const index = await fs.readFile(path.join(root, ".git/index"));
  await fs.writeFile(path.join(sub, "big.bin"), "y".repeat(2048));
  const snapEdited = await snapshotWorkspace([sub], undefined, opts);
  expect(snapEdited.ok).toBe(true);
  if (snapEdited.ok) expect(snapEdited.digest).not.toBe(snap1.digest);

  expect(await fs.readFile(path.join(root, ".git/index"))).toEqual(index);
  expect(await snapshotWorkspace([sub], undefined, { maxFiles: 0 })).toMatchObject({
    ok: true, strategy: "git-tree", digest: await digest(sub)
  });

  // Non-Git directory exceeding the byte limit reports structured limit_bytes failure.
  const plain = await temp(false);
  await fs.writeFile(path.join(plain, "big.bin"), "z".repeat(2048));
  expect(await snapshotWorkspace([plain], undefined, opts)).toMatchObject({ ok: false, reasonCode: "limit_bytes" });
}, 20_000);
