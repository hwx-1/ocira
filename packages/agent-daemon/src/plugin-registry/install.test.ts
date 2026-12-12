import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  importLocalPlugin,
  ownsManagedPluginDirectory,
  removeManagedPluginDir,
  safePluginInstallDir
} from "./install.js";

const parents: string[] = [];
function temp(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "myagent-import-test-"));
  parents.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of parents.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function writePlugin(directory: string, id = "local-demo"): void {
  fs.mkdirSync(directory, { recursive: true });
  fs.writeFileSync(path.join(directory, "plugin.json"), JSON.stringify({
    schemaVersion: 1,
    id,
    name: id,
    version: "1.0.0",
    kinds: ["tool"],
    runtime: "declarative",
    permissions: []
  }));
  fs.writeFileSync(path.join(directory, "index.js"), "globalThis.__SHOULD_NOT_RUN__ = true;\n");
}

describe("本地 folder/zip 导入", () => {
  it("folder 只登记原目录，卸载判断拒绝删除用户文件", () => {
    const parent = temp();
    const home = path.join(parent, "home");
    const source = path.join(parent, "user-plugin");
    writePlugin(source);
    const imported = importLocalPlugin({ myagentHome: home, sourcePath: source, sourceType: "folder" });
    expect(imported.managed).toBe(false);
    expect(imported.integrity.startsWith("sha256-")).toBe(true);
    expect(ownsManagedPluginDirectory(home, { kind: "imported-folder", root: source, manifestPath: imported.manifestPath, sourceKey: source })).toBe(false);
    expect(fs.existsSync(path.join(source, "index.js"))).toBe(true);
    expect(fs.existsSync(path.join(home, "plugins-v2"))).toBe(false);
  });

  it("拒绝 zip-slip 与指向包外的符号链接，不在目标外创建文件", () => {
    const parent = temp();
    const home = path.join(parent, "home");
    const source = path.join(parent, "pack");
    writePlugin(source, "unsafe-demo");
    const traversalZip = path.join(parent, "traversal.zip");
    fs.writeFileSync(path.join(source, "aaaaaaaaaaa"), "data");
    execFileSync("zip", ["-q", "-r", traversalZip, "."], { cwd: source, stdio: "pipe" });
    const patched = fs.readFileSync(traversalZip);
    const needle = Buffer.from("aaaaaaaaaaa");
    const replacement = Buffer.from("../evil.txt");
    expect(needle.length).toBe(replacement.length);
    let offset = patched.indexOf(needle);
    while (offset >= 0) { replacement.copy(patched, offset); offset = patched.indexOf(needle, offset + 1); }
    fs.writeFileSync(traversalZip, patched);
    expect(() => importLocalPlugin({ myagentHome: home, sourcePath: traversalZip, sourceType: "zip" })).toThrow(/不安全路径/);
    expect(fs.existsSync(path.join(parent, "evil.txt"))).toBe(false);

    const outside = path.join(parent, "outside-secret.txt");
    fs.writeFileSync(outside, "outside");
    const linkSource = path.join(parent, "link-pack");
    writePlugin(linkSource, "link-demo");
    fs.symlinkSync(outside, path.join(linkSource, "link.txt"));
    const linkZip = path.join(parent, "link.zip");
    execFileSync("zip", ["-q", "-y", "-r", linkZip, "."], { cwd: linkSource, stdio: "pipe" });
    expect(() => importLocalPlugin({ myagentHome: home, sourcePath: linkZip, sourceType: "zip" })).toThrow(/越界符号链接/);
    expect(fs.readFileSync(outside, "utf8")).toBe("outside");
  });

  it("zip 解压到受管目录且不执行入口，卸载只删除该目录", () => {
    const parent = temp();
    const home = path.join(parent, "home");
    const source = path.join(parent, "pack");
    writePlugin(source, "zip-demo");
    const zip = path.join(parent, "demo.zip");
    execFileSync("zip", ["-q", "-r", zip, "."], { cwd: source, stdio: "pipe" });

    const imported = importLocalPlugin({ myagentHome: home, sourcePath: zip, sourceType: "zip" });
    expect(imported.managed).toBe(true);
    expect(imported.directory.startsWith(path.join(home, "plugins-v2", "packages"))).toBe(true);
    expect(fs.existsSync(path.join(imported.directory, "index.js"))).toBe(true);
    expect(fs.existsSync(path.join(imported.directory, ".myagent-install.json"))).toBe(true);
    expect(ownsManagedPluginDirectory(home, { kind: "imported-zip", root: imported.directory, manifestPath: imported.manifestPath, sourceKey: imported.directory })).toBe(true);

    const other = safePluginInstallDir(home, "other-plugin");
    fs.mkdirSync(other, { recursive: true });
    fs.writeFileSync(path.join(other, "keep"), "keep");
    removeManagedPluginDir(home, "zip-demo");
    expect(fs.existsSync(imported.directory)).toBe(false);
    expect(fs.existsSync(path.join(other, "keep"))).toBe(true);
    expect(fs.existsSync(source)).toBe(true);
  });
});
