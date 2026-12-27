import { execFileSync } from "node:child_process";
import fs from "node:fs";
import https from "node:https";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { managedPluginsRoot } from "./install.js";
import { httpsProxyForSite } from "../system/https-proxy.js";
import {
  installGitHubPlugin,
  parseGitHubInput,
  parseLocalPathInput,
  parseNpmPackageSpec,
  parseNpmUrlInput,
  resolvePluginSource
} from "./source-resolver.js";

const dirs: string[] = [];

function gitFixture() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "myagent-gh-test-"));
  dirs.push(tmp);
  const options = { myagentHome: path.join(tmp, "home"), owner: "org", repo: "demo" };
  const src = path.join(tmp, "demo-main");
  fs.mkdirSync(src);
  const archive = () => execFileSync("tar", ["-czf", "-", "-C", tmp, "demo-main"]);
  return { options, src, archive, root: managedPluginsRoot(options.myagentHome) };
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  for (const dir of dirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("插件来源智能识别（URL / 包名 / 本地路径）", () => {
  it("准确解析 GitHub URL、SSH、短写与子目录", () => {
    expect(parseGitHubInput("https://github.com/deepseek-ai/dsh-plugin-whale-pet")).toEqual({
      owner: "deepseek-ai",
      repo: "dsh-plugin-whale-pet"
    });
    expect(parseGitHubInput("https://github.com/org/monorepo/tree/main/packages/demo-plugin")).toEqual({
      owner: "org",
      repo: "monorepo",
      ref: "main",
      subpath: "packages/demo-plugin"
    });
    expect(parseGitHubInput("github:owner/repo#v1.2.0")).toEqual({
      owner: "owner",
      repo: "repo",
      ref: "v1.2.0"
    });
    expect(parseGitHubInput("git@github.com:owner/repo.git")).toEqual({
      owner: "owner",
      repo: "repo"
    });
  });

  it("准确解析 npmjs / npmmirror 链接与包规格", () => {
    expect(parseNpmUrlInput("https://www.npmjs.com/package/dsh-plugin-whale-pet")).toEqual({
      packageName: "dsh-plugin-whale-pet"
    });
    expect(parseNpmUrlInput("https://npmmirror.com/package/@scope/my-plugin/v/2.1.0")).toEqual({
      packageName: "@scope/my-plugin",
      version: "2.1.0"
    });
    expect(parseNpmPackageSpec("@scope/my-plugin@1.0.0")).toEqual({
      packageName: "@scope/my-plugin",
      version: "1.0.0"
    });
  });

  it("识别本地插件目录（只读解析 package.json，不执行代码）", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "myagent-local-resolve-"));
    dirs.push(dir);
    fs.writeFileSync(
      path.join(dir, "package.json"),
      JSON.stringify({ name: "local-demo-plugin", version: "1.2.3", description: "Local Harness Plugin" })
    );

    expect(parseLocalPathInput(dir)).toBe(path.resolve(dir));
    const result = await resolvePluginSource(dir);
    expect(result.detectedKind).toBe("local");
    expect(result.candidates).toHaveLength(1);
    expect(result.candidates[0]).toMatchObject({
      name: "local-demo-plugin",
      version: "1.2.3",
      description: "Local Harness Plugin",
      sourceType: "folder",
      exactMatch: true,
      sourcePath: path.resolve(dir)
    });
  });

  it("识别 GitHub URL 并读取 API 返回的描述和默认分支", async () => {
    const result = await resolvePluginSource("https://github.com/deepseek-ai/dsh-plugin-whale-pet", {
      fetchImpl: async () => new Response(JSON.stringify({ description: "Whale pet plugin", default_branch: "main" }), { status: 200 })
    });
    expect(result.detectedKind).toBe("github");
    expect(result.candidates).toHaveLength(1);
    expect(result.candidates[0]).toMatchObject({
      sourceType: "github",
      version: "main",
      description: "Whale pet plugin",
      github: { owner: "deepseek-ai", repo: "dsh-plugin-whale-pet", ref: "main" }
    });
  });

  it("GitHub API 离线时保留指定引用和子路径，未知默认分支使用 HEAD", async () => {
    const fetchImpl = async () => { throw new TypeError("fetch failed"); };
    const fallback = await resolvePluginSource("github:org/demo", { fetchImpl });
    expect(fallback.candidates[0].github).toEqual({ owner: "org", repo: "demo", ref: "HEAD" });
    const explicit = await resolvePluginSource("https://github.com/org/demo/tree/v1/plugins/test", { fetchImpl });
    expect(explicit.candidates[0].github).toEqual({ owner: "org", repo: "demo", ref: "v1", subpath: "plugins/test" });
  });

  it("查询与下载优先使用 HTTPS 代理，并遵守域名、端口和通配符例外", async () => {
    const api = "https://api.github.com";
    const archive = "https://codeload.github.com";
    const env = { HTTPS_PROXY: "http://proxy.example:8080", ALL_PROXY: "http://other.example:3128" };
    for (const url of [api, archive]) {
      expect(await httpsProxyForSite(url, env)).toBe(env.HTTPS_PROXY);
      expect(await httpsProxyForSite(url, { ...env, NO_PROXY: "localhost,*.github.com" })).toBeUndefined();
      expect(await httpsProxyForSite(url, { ...env, no_proxy: "*" })).toBeUndefined();
    }
    const exceptApi = { ...env, no_proxy: "api.github.com:443,codeload.github.com:8080" };
    expect(await httpsProxyForSite(api, exceptApi)).toBeUndefined();
    expect(await httpsProxyForSite(archive, exceptApi)).toBe(env.HTTPS_PROXY);
  });

  it.runIf(process.allowedNodeEnvironmentFlags.has("--use-env-proxy"))("Node 查询和下载都向同一代理发送请求，不回退到直连", async () => {
    const { options, root } = gitFixture();
    vi.stubEnv("NO_PROXY", "");
    vi.stubEnv("no_proxy", "");
    vi.stubEnv("https_proxy", "http://proxy.example:8080");
    const get = vi.spyOn(https, "get").mockImplementation(() => {
      throw Object.assign(new Error("proxy unavailable"), { code: "ECONNREFUSED" });
    });
    const result = await resolvePluginSource("github:org/demo");
    expect(result.candidates).toHaveLength(1);
    await expect(installGitHubPlugin(options)).rejects.toThrow(/HTTPS 代理/);
    expect(get.mock.calls.map(([url]) => url)).toEqual([
      "https://api.github.com/repos/org/demo", "https://codeload.github.com/org/demo/tar.gz/HEAD"
    ]);
    for (const call of get.mock.calls) {
      expect(call[1]).toMatchObject({ agent: { options: { proxyEnv: { HTTPS_PROXY: "http://proxy.example:8080" } } } });
    }
    expect(fs.existsSync(root)).toBe(false);
  });

  it("Bun 解析失败只重试一次，给出中文排查指引且不创建安装目录", async () => {
    const { options, root } = gitFixture();
    const fetchImpl = vi.fn(async () => {
      throw Object.assign(new TypeError("getaddrinfo ENOTFOUND codeload.github.com"), { code: "ENOTFOUND" });
    });
    await expect(installGitHubPlugin({ ...options, fetchImpl })).rejects.toThrow(/ENOTFOUND.*DNS.*代理.*codeload\.github\.com/);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(fs.existsSync(root)).toBe(false);
  });

  it("Node 嵌套 DNS 异常后重试成功，保留带斜线的分支和子目录", async () => {
    const { options, src, archive, root } = gitFixture();
    fs.mkdirSync(path.join(src, "plugin"));
    fs.writeFileSync(path.join(src, "plugin/plugin.json"), JSON.stringify({ id: "demo" }));
    const cause = Object.assign(new Error(), { code: "EAI_AGAIN" });
    const fetchImpl = vi.fn<typeof fetch>().mockRejectedValueOnce(new TypeError("fetch failed", { cause }))
      .mockResolvedValueOnce(new Response(archive()));
    const installed = await installGitHubPlugin({ ...options, fetchImpl, ref: "release/v1", subpath: "plugin" });
    expect(fetchImpl.mock.calls.map(([url]) => url)).toEqual(Array(2).fill("https://codeload.github.com/org/demo/tar.gz/release%2Fv1"));
    expect(installed.packageName).toBe("demo");
    expect(fs.readdirSync(root)).toEqual(["github-org-demo-plugin"]);
  });

  it("网关错误只重试一次，释放未消费的响应体", async () => {
    const { options, root } = gitFixture();
    const first = new Response("bad gateway", { status: 502 });
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValueOnce(first).mockResolvedValueOnce(new Response(null, { status: 503 }));
    await expect(installGitHubPlugin({ ...options, fetchImpl })).rejects.toThrow(/HTTP 503/);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(first.bodyUsed).toBe(true);
    expect(fs.existsSync(root)).toBe(false);
  });

  it("拒绝重定向、404、截断和超大响应，不重试这些错误", async () => {
    const { options, root } = gitFixture();
    for (const [response, message] of [
      [Response.redirect("https://untrusted.invalid", 302), /HTTP 302/],
      [new Response(null, { status: 404 }), /HTTP 404.*分支/],
      [new Response("truncated", { headers: { "content-length": "120" } }), /下载不完整/],
      [new Response("too large", { headers: { "content-length": String(50 * 1024 * 1024 + 1) } }), /50MB/]
    ] as const) {
      const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(response);
      await expect(installGitHubPlugin({ ...options, fetchImpl })).rejects.toThrow(message);
      expect(fetchImpl).toHaveBeenCalledExactlyOnceWith(expect.any(String), expect.objectContaining({ redirect: "manual" }));
    }
    expect(fs.existsSync(root)).toBe(false);
  });

  it("主动取消后停止重试", async () => {
    const { options, root } = gitFixture();
    const controller = new AbortController();
    const fetchImpl = vi.fn(async () => {
      controller.abort();
      throw Object.assign(new Error(), { code: "ECONNRESET" });
    });
    await expect(installGitHubPlugin({ ...options, signal: controller.signal, fetchImpl })).rejects.toMatchObject({ name: "AbortError" });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(fs.existsSync(root)).toBe(false);
  });

  it("下载损坏、清单缺失、清单损坏和发布失败都清理暂存并保留旧版本", async () => {
    const { options, src, archive, root } = gitFixture();
    const manifest = path.join(src, "plugin.json");
    const install = (bytes: Uint8Array) => installGitHubPlugin({ ...options, fetchImpl: async () => new Response(bytes) });
    fs.writeFileSync(manifest, JSON.stringify({ name: "original" }));
    const previous = await install(archive());
    fs.unlinkSync(manifest);
    await expect(install(Buffer.from("broken"))).rejects.toThrow(/压缩包/);
    await expect(install(archive())).rejects.toThrow(/缺少清单/);
    fs.writeFileSync(manifest, "{");
    await expect(install(archive())).rejects.toThrow(/JSON/);
    fs.writeFileSync(manifest, JSON.stringify({ name: "updated" }));
    const rename = fs.renameSync;
    const fail = vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
      if (to === previous.directory && String(from).includes(".github-")) throw new Error("publish failed");
      rename(from, to);
    });
    await expect(install(archive())).rejects.toThrow("publish failed");
    fail.mockRestore();
    expect(fs.readdirSync(root)).toEqual(["github-org-demo"]);
    expect(JSON.parse(fs.readFileSync(previous.manifestPath, "utf8")).name).toBe("original");
    expect((await install(archive())).packageName).toBe("updated");
    expect(fs.readdirSync(root)).toEqual(["github-org-demo"]);
  });

  it("installGitHubPlugin 安全下载解压到受管目录并写入 .myagent-install.json", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "myagent-gh-install-"));
    dirs.push(tmp);
    const home = path.join(tmp, "home");
    const repoSrc = path.join(tmp, "demo-repo-main");
    fs.mkdirSync(repoSrc, { recursive: true });
    fs.writeFileSync(
      path.join(repoSrc, "package.json"),
      JSON.stringify({ name: "dsh-plugin-whale-pet", version: "0.5.0", main: "index.mjs" })
    );
    fs.writeFileSync(path.join(repoSrc, "index.mjs"), "export function apply() {}\n");
    const tgzPath = path.join(tmp, "repo.tar.gz");
    execFileSync("tar", ["-czf", tgzPath, "-C", tmp, "demo-repo-main"]);
    const tgzBytes = fs.readFileSync(tgzPath);

    const installed = await installGitHubPlugin({
      myagentHome: home,
      owner: "deepseek-ai",
      repo: "dsh-plugin-whale-pet",
      ref: "main",
      fetchImpl: async () => new Response(tgzBytes, { status: 200 })
    });

    expect(installed.packageName).toBe("dsh-plugin-whale-pet");
    expect(installed.version).toBe("0.5.0");
    expect(installed.managed).toBe(true);
    expect(installed.manifestPath).toBe(path.join(installed.directory, "package.json"));
    const meta = JSON.parse(fs.readFileSync(path.join(installed.directory, ".myagent-install.json"), "utf8")) as {
      scriptsExecuted: boolean;
      source: string;
    };
    expect(meta.scriptsExecuted).toBe(false);
    expect(meta.source).toBe("https://github.com/deepseek-ai/dsh-plugin-whale-pet");
  });
});
