import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { gzipSync } from "node:zlib";
import { create } from "tar";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { verifyTarballIntegrity, type NpmVersionMetadata } from "./npm.js";
import { installNodeTree } from "./npm-tree.js";

describe("受管 npm 依赖边界", () => {
  const base = "https://registry.example.invalid";
  let tmp: string;
  const files = new Map<string, Buffer>();
  const requests: string[] = [];
  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), "npm-deps-"));
    files.clear();
    requests.length = 0;
  });
  afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }));

  function metadata(name: string, version: string, bytes: Buffer): NpmVersionMetadata {
    const tarball = base + "/" + name + "-" + version + ".tgz";
    files.set(tarball, bytes);
    return { name, version, dist: { tarball, integrity: "sha512-" + createHash("sha512").update(bytes).digest("base64") } };
  }
  async function pack(name: string, version: string, extra: object = {}, prepare?: (dir: string) => void) {
    const cwd = fs.mkdtempSync(path.join(tmp, "source-"));
    const dir = path.join(cwd, "package");
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name, version, ...extra }));
    prepare?.(dir);
    await create({ cwd, gzip: true, file: path.join(cwd, "package.tgz") }, ["package"]);
    const meta = metadata(name, version, fs.readFileSync(path.join(cwd, "package.tgz")));
    const url = base + "/" + name;
    const doc = JSON.parse(files.get(url)?.toString() ?? '{"versions":{}}');
    doc.versions[version] = meta;
    files.set(url, Buffer.from(JSON.stringify(doc)));
    return meta;
  }
  function install(root: NpmVersionMetadata) {
    const fetchImpl = (async (url: string) => {
      requests.push(url);
      const bytes = files.get(url);
      if (!bytes) throw new Error("unexpected request");
      return new Response(new Uint8Array(bytes));
    }) as unknown as typeof fetch;
    return installNodeTree(root, path.join(tmp, "stage"), { base, fetchImpl, signal: AbortSignal.timeout(5000) },
      verifyTarballIntegrity);
  }

  it("同名依赖存在多个主版本时分别解析，锁定每个实际安装路径", async () => {
    const root = await pack("server", "1.0.0", { dependencies: { shared: "^1", adapter: "1.x" } });
    await pack("shared", "1.0.0");
    const first = await pack("shared", "1.3.0");
    const second = await pack("shared", "2.2.0");
    await pack("adapter", "1.0.0", { dependencies: { shared: "^2" }, peerDependencies: { optional: "*" },
      peerDependenciesMeta: { optional: { optional: true } } });
    const { lock } = await install(root);
    expect(lock["node_modules/shared"]).toMatchObject({ version: "1.3.0", integrity: first.dist.integrity });
    expect(lock["node_modules/adapter/node_modules/shared"]).toMatchObject({ version: "2.2.0", integrity: second.dist.integrity });
    expect(requests.filter(url => url === base + "/shared")).toHaveLength(1);
    expect(requests).not.toContain(base + "/optional");
  });

  it("拒绝跨源归档及弱摘要，不发出下载请求", async () => {
    const root = await pack("server", "1.0.0");
    await expect(install({ ...root, dist: { ...root.dist, tarball: "https://elsewhere.invalid/pkg" } })).rejects.toThrow(/registry/);
    await expect(install({ ...root, dist: { tarball: root.dist.tarball, shasum: "legacy" } })).rejects.toThrow(/强完整性/);
    expect(requests).toHaveLength(0);
  });

  it("依赖归档摘要不符时不释放其文件", async () => {
    const root = await pack("server", "1.0.0", { dependencies: { lib: "^1" } });
    const dep = await pack("lib", "1.0.0");
    files.set(dep.dist.tarball, Buffer.from("corrupt"));
    await expect(install(root)).rejects.toThrow(/integrity/);
    expect(fs.existsSync(path.join(tmp, "stage/node_modules/lib"))).toBe(false);
  });

  it("拒绝本地路径依赖，不向注册表查询", async () => {
    const root = await pack("server", "1.0.0", { dependencies: { lib: "file:../lib" } });
    await expect(install(root)).rejects.toThrow(/依赖来源/);
    expect(requests).toEqual([root.dist.tarball]);
  });

  it("不能在归档中携带未锁定的 node_modules", async () => {
    const root = await pack("server", "1.0.0", {}, dir => {
      fs.mkdirSync(path.join(dir, "node_modules"));
      fs.writeFileSync(path.join(dir, "node_modules/hidden.js"), "ignored");
    });
    await expect(install(root)).rejects.toThrow(/保留路径/);
  });

  it("禁止重复压缩绕过解压总量限制", async () => {
    const root = metadata("server", "1.0.0", gzipSync(gzipSync("fixture")));
    await expect(install(root)).rejects.toThrow(/嵌套压缩/);
  });
});
