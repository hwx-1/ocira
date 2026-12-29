import AdmZip from "adm-zip";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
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

// Produce real ZIP fixtures without a system zip command or OS-specific link privileges.
function pluginZip(source: string): AdmZip {
  const archive = new AdmZip();
  for (const name of fs.readdirSync(source)) archive.addFile(name, fs.readFileSync(path.join(source, name)));
  return archive;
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

  it("folder 导入支持 file:// 与 ~/ 路径展开", () => {
    const parent = temp();
    const home = path.join(parent, "home");
    const fakeUserHome = path.join(parent, "user-home");
    const source = path.join(fakeUserHome, "my-plugins", "demo");
    writePlugin(source, "tilde-demo");
    const homedir = vi.spyOn(os, "homedir").mockReturnValue(fakeUserHome);
    try {
      const fromTilde = importLocalPlugin({ myagentHome: home, sourcePath: "~/my-plugins/demo", sourceType: "folder" });
      expect(fromTilde.directory).toBe(source);
      const fromFileUrl = importLocalPlugin({ myagentHome: home, sourcePath: pathToFileURL(source).href, sourceType: "folder" });
      expect(fromFileUrl.directory).toBe(source);
    } finally {
      homedir.mockRestore();
    }
  });

  it("拒绝 zip-slip 与指向包外的符号链接，不在目标外创建文件", () => {
    const parent = temp();
    const home = path.join(parent, "home");
    const source = path.join(parent, "pack");
    writePlugin(source, "unsafe-demo");
    const traversalZip = path.join(parent, "traversal.zip");
    const archive = pluginZip(source);
    const unsafe = archive.addFile("file.txt", Buffer.from("data"));
    unsafe.entryName = "../evil.txt";
    archive.writeZip(traversalZip);
    expect(new AdmZip(traversalZip).getEntries().some(entry => entry.entryName === "../evil.txt")).toBe(true);
    expect(() => importLocalPlugin({ myagentHome: home, sourcePath: traversalZip, sourceType: "zip" })).toThrow(/不安全路径/);
    expect(fs.existsSync(path.join(parent, "evil.txt"))).toBe(false);

    const outside = path.join(parent, "outside-secret.txt");
    fs.writeFileSync(outside, "outside");
    const links = pluginZip(source);
    const link = links.addFile("link.txt", Buffer.from(outside));
    link.attr = (0o120777 << 16) >>> 0;
    const linkZip = path.join(parent, "link.zip");
    links.writeZip(linkZip);
    expect(new AdmZip(linkZip).getEntry("link.txt")!.attr >>> 28).toBe(0o12);
    expect(() => importLocalPlugin({ myagentHome: home, sourcePath: linkZip, sourceType: "zip" })).toThrow(/不支持符号链接/);
    expect(fs.readFileSync(outside, "utf8")).toBe("outside");
  });

  it("安装位置不能是受管目录本身", () => {
    expect(() => safePluginInstallDir(temp(), ".")).toThrow();
  });

  it("已验证的新目录无法就位时，恢复原插件且清理暂存目录", () => {
    const parent = temp();
    const home = path.join(parent, "home");
    const pack = path.join(parent, "pack");
    const file = path.join(parent, "demo.zip");
    writePlugin(pack, "zip-demo");
    pluginZip(pack).writeZip(file);
    const install = () => importLocalPlugin({ myagentHome: home, sourcePath: file, sourceType: "zip" });
    const previous = install();
    const entry = path.join(previous.directory, "index.js");
    const original = fs.readFileSync(entry);
    fs.writeFileSync(path.join(pack, "index.js"), "updated");
    pluginZip(pack).writeZip(file);
    const rename = fs.renameSync;
    let interrupted = false;
    const fail = vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
      if (!interrupted && to === previous.directory) {
        interrupted = true;
        throw new Error("fixture: cannot publish");
      }
      rename(from, to);
    });
    try { expect(install).toThrow(/cannot publish/); }
    finally { fail.mockRestore(); }
    expect(fs.readFileSync(entry)).toEqual(original);
    expect(fs.readdirSync(path.dirname(previous.directory))).toEqual(["zip-demo"]);
    expect(install().integrity).not.toBe(previous.integrity);
    expect(fs.readFileSync(entry, "utf8")).toBe("updated");
  });

  it("受管安装拒绝重复路径，失败不覆盖已有插件", () => {
    const parent = temp();
    const home = path.join(parent, "home");
    const pack = path.join(parent, "pack");
    const file = path.join(parent, "demo.zip");
    writePlugin(pack, "zip-demo");
    const existing = safePluginInstallDir(home, "zip-demo");
    fs.mkdirSync(existing, { recursive: true });
    fs.writeFileSync(path.join(existing, "keep"), "unchanged");
    const archive = pluginZip(pack);
    archive.addFile("INDEX.js", Buffer.from("conflict"));
    archive.writeZip(file);
    expect(() => importLocalPlugin({ myagentHome: home, sourcePath: file, sourceType: "zip" })).toThrow(/重复路径/);
    expect(fs.readFileSync(path.join(existing, "keep"), "utf8")).toBe("unchanged");
  });

  it("zip 解压到受管目录且不执行入口，卸载只删除该目录", () => {
    const parent = temp();
    const home = path.join(parent, "home");
    const source = path.join(parent, "pack");
    writePlugin(source, "zip-demo");
    const zip = path.join(parent, "demo.zip");
    const archive = pluginZip(source);
    archive.addFile("docs/说明.md", Buffer.from("中文内容"));
    archive.writeZip(zip);

    const imported = importLocalPlugin({ myagentHome: home, sourcePath: zip, sourceType: "zip" });
    expect(imported.managed).toBe(true);
    expect(imported.directory.startsWith(path.join(home, "plugins-v2", "packages"))).toBe(true);
    expect(fs.existsSync(path.join(imported.directory, "index.js"))).toBe(true);
    expect(fs.readFileSync(path.join(imported.directory, "docs", "说明.md"), "utf8")).toBe("中文内容");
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
