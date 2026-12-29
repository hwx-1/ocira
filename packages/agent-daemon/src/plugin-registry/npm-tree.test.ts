import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { gzipSync } from "node:zlib";
import { create } from "tar";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { verifyTarballIntegrity, type NpmVersionMetadata } from "./npm.js";
import { assertTarget, requirements, selectVersion } from "./npm-requirements.js";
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
  async function pack(name: string, version: string, extra: object = {}, prepare?: (dir: string) => void, wrapper = "package") {
    const cwd = fs.mkdtempSync(path.join(tmp, "source-"));
    const dir = path.join(cwd, wrapper);
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name, version, ...extra }));
    prepare?.(dir);
    await create({ cwd, gzip: true, file: path.join(cwd, "package.tgz") }, [wrapper]);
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

  it("别名按导入名称安装，按真实来源、精确版本和强摘要锁定，可复用同一归档", async () => {
    const root = await pack("server", "1.0.0", { dependencies: {
      renderer: "npm:@scope/engine@^2.1", "alternate-engine": "npm:@scope/engine@2.3.0", "@scope/engine": "~2.3.0"
    } });
    const real = await pack("@scope/engine", "2.3.0");
    const { lock } = await install(root);
    for (const name of ["renderer", "alternate-engine", "@scope/engine"]) {
      expect(lock["node_modules/" + name]).toEqual({ name: "@scope/engine", version: "2.3.0", integrity: real.dist.integrity });
    }
    expect(requests.filter(url => url === real.dist.tarball)).toHaveLength(1);
    expect(requests).not.toContain(base + "/renderer");
  });

  it("同版本的别名不会误用祖先目录中另一包的代码", async () => {
    const root = await pack("server", "1.0.0", { dependencies: { engine: "npm:alpha@^1", other: "1" } });
    await pack("alpha", "1.0.0");
    await pack("beta", "1.0.0");
    await pack("other", "1.0.0", { dependencies: { engine: "npm:beta@^1" } });
    const { lock } = await install(root);
    expect(lock["node_modules/engine"].name).toBe("alpha");
    expect(lock["node_modules/other/node_modules/engine"].name).toBe("beta");
  });

  it("拒绝不受管的别名、冲突的 peer 依赖和不匹配的执行器", async () => {
    const root = await pack("server", "1.0.0", { dependencies: { core: "1", peer: "1" } });
    for (const target of ["npm:file:../x", "npm:alias@file:../x", "npm:alias@https://elsewhere", "npm:@scope/../x", "npm:lib@npm:other"]) {
      expect(() => requirements({ ...root, dependencies: { alias: target } })).toThrow();
    }
    expect(() => assertTarget({ ...root, os: ["!" + process.platform] })).toThrow(/系统或架构/);
    expect(() => assertTarget({ ...root, engines: { node: ">=24" } }, "22.3.0")).toThrow(/执行器/);
    expect(() => assertTarget({ ...root, engines: { node: ">=24" } }, "26.1.0")).not.toThrow();
    await pack("core", "1.0.0");
    await pack("core", "2.0.0");
    await pack("peer", "1.0.0", { peerDependencies: { core: "^2" } });
    await expect(install(root)).rejects.toThrow(/依赖冲突/);
    expect(fs.existsSync(path.join(tmp, "stage"))).toBe(false);
  });

  it("peer 收紧主依赖范围时重新解析完整闭包，不发布被淘汰的代码或残余依赖", async () => {
    const root = await pack("server", "1.0.0", { dependencies: { core: "^1.9.1", peer: "1" } });
    const chosen = await pack("core", "1.9.1", { dependencies: { included: "1" } });
    const high = await pack("core", "1.10.0", { dependencies: { discarded: "1" } }, dir => {
      fs.writeFileSync(path.join(dir, "stale.js"), "unused");
    });
    await pack("included", "1.0.0");
    await pack("discarded", "1.0.0");
    await pack("peer", "1.0.0", { peerDependencies: { core: ">=1.3.0 <1.10.0" } });
    const { lock } = await install(root);
    expect(lock["node_modules/core"]).toMatchObject({ version: "1.9.1", integrity: chosen.dist.integrity });
    expect(lock["node_modules/included"]).toBeDefined();
    expect(lock["node_modules/discarded"]).toBeUndefined();
    expect(fs.existsSync(path.join(tmp, "stage/node_modules/core/stale.js"))).toBe(false);
    for (const url of [root.dist.tarball, chosen.dist.tarball, high.dist.tarball, base + "/core"]) {
      expect(requests.filter(item => item === url)).toHaveLength(1);
    }
  });

  it("多个 peer 的约束按交集处理，已审阅的根包和精确版本不能被替换", async () => {
    const root = await pack("server", "1.0.0", { dependencies: { a: "1", b: "1", c: "1" } });
    await pack("a", "1.0.0", { peerDependencies: { core: "^1" } });
    await pack("b", "1.0.0", { peerDependencies: { core: ">=1.1 <1.3" } });
    await pack("c", "1.0.0", { peerDependencies: { core: "<1.2" } });
    for (const version of ["1.0.0", "1.1.0", "1.2.0", "1.3.0"]) await pack("core", version);
    const { lock } = await install(root);
    expect(lock["node_modules/core"].version).toBe("1.1.0");
    expect(lock["."].integrity).toBe(root.dist.integrity);
  });

  it("标签和 semver 仅用于预览，禁止从对象原型或不对应的包记录选取版本", async () => {
    const a = await pack("pkg", "1.2.3");
    const b = await pack("pkg", "1.2.4");
    const doc = { "dist-tags": { beta: "1.2.3" }, versions: { "1.2.3": a, "1.2.4": b } };
    expect(selectVersion(doc, "pkg", "beta")).toBe(a);
    expect(selectVersion(doc, "pkg", "^1.2.0")).toBe(b);
    expect(() => selectVersion(doc, "pkg", "constructor")).toThrow();
    expect(() => selectVersion(doc, "other", "beta")).toThrow();
  });

  it("兼容使用包名或版本作为唯一顶层目录的 DefinitelyTyped 归档", async () => {
    const root = await pack("server", "1.0.0", { dependencies: { "@types/express": "^5", "@types/node": "^22" } });
    await pack("@types/express", "5.0.6", {}, undefined, "express");
    await pack("@types/node", "22.0.0", {}, undefined, "node v22");
    const { lock } = await install(root);
    expect(lock["node_modules/@types/express"].name).toBe("@types/express");
    expect(lock["node_modules/@types/node"].name).toBe("@types/node");
  });

  it("不能将多个顶层目录合并到同一安装目录", async () => {
    const cwd = fs.mkdtempSync(path.join(tmp, "source-"));
    for (const dir of ["package", "other"]) fs.mkdirSync(path.join(cwd, dir));
    fs.writeFileSync(path.join(cwd, "package/package.json"), '{"name":"fixture","version":"1.0.0"}');
    fs.writeFileSync(path.join(cwd, "other/main.js"), "unreviewed");
    await create({ cwd, gzip: true, file: path.join(cwd, "fixture.tgz") }, ["package", "other"]);
    await expect(install(metadata("fixture", "1.0.0", fs.readFileSync(path.join(cwd, "fixture.tgz"))))).rejects.toThrow(/顶层目录/);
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

  it("允许 npmmirror 归档 302 重定向到受信任的 cdn.npmmirror.com 并校验完整性", async () => {
    const mirrorBase = "https://registry.npmmirror.com";
    const cdnUrl = "https://cdn.npmmirror.com/packages/demo/1.0.0/demo-1.0.0.tgz";
    const cwd = fs.mkdtempSync(path.join(tmp, "source-"));
    const dir = path.join(cwd, "package");
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name: "demo", version: "1.0.0" }));
    await create({ cwd, gzip: true, file: path.join(cwd, "demo.tgz") }, ["package"]);
    const bytes = fs.readFileSync(path.join(cwd, "demo.tgz"));
    const integrity = "sha512-" + createHash("sha512").update(bytes).digest("base64");
    const tarball = mirrorBase + "/demo/-/demo-1.0.0.tgz";
    const root: NpmVersionMetadata = { name: "demo", version: "1.0.0", dist: { tarball, integrity } };
    const seen: string[] = [];
    const fetchImpl = (async (url: string) => {
      seen.push(url);
      if (url === tarball) return new Response(null, { status: 302, headers: { location: cdnUrl } });
      if (url === cdnUrl) return new Response(new Uint8Array(bytes), { status: 200 });
      throw new Error("unexpected request: " + url);
    }) as unknown as typeof fetch;
    const { lock } = await installNodeTree(root, path.join(tmp, "mirror-stage"), {
      base: mirrorBase, fetchImpl, signal: AbortSignal.timeout(5000)
    }, verifyTarballIntegrity);
    expect(seen).toEqual([tarball, cdnUrl]);
    expect(lock["."]).toEqual({ name: "demo", version: "1.0.0", integrity });
  });

  it("拒绝归档 302 重定向到未受信任域名或超过跳数上限，不向目标发请求", async () => {
    const mirrorBase = "https://registry.npmmirror.com";
    const tarball = mirrorBase + "/demo/-/demo-1.0.0.tgz";
    const root: NpmVersionMetadata = {
      name: "demo", version: "1.0.0",
      dist: { tarball, integrity: "sha512-" + createHash("sha512").update("x").digest("base64") }
    };
    const seen: string[] = [];
    const fetchUntrusted = (async (url: string) => {
      seen.push(url);
      return new Response(null, { status: 302, headers: { location: "https://evil.invalid/demo.tgz" } });
    }) as unknown as typeof fetch;
    await expect(installNodeTree(root, path.join(tmp, "evil-stage"), {
      base: mirrorBase, fetchImpl: fetchUntrusted, signal: AbortSignal.timeout(5000)
    }, verifyTarballIntegrity)).rejects.toThrow(/HTTP 302/);
    expect(seen).toEqual([tarball]);

    const loopSeen: string[] = [];
    const fetchLoop = (async (url: string) => {
      loopSeen.push(url);
      return new Response(null, { status: 302, headers: { location: tarball } });
    }) as unknown as typeof fetch;
    await expect(installNodeTree(root, path.join(tmp, "loop-stage"), {
      base: mirrorBase, fetchImpl: fetchLoop, signal: AbortSignal.timeout(5000)
    }, verifyTarballIntegrity)).rejects.toThrow(/HTTP 302/);
    expect(loopSeen).toHaveLength(3);
  });
});
