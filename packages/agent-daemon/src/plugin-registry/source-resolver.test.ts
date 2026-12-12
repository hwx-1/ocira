import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  installGitHubPlugin,
  parseGitHubInput,
  parseLocalPathInput,
  parseNpmPackageSpec,
  parseNpmUrlInput,
  resolvePluginSource
} from "./source-resolver.js";

const dirs: string[] = [];

afterEach(() => {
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

  it("识别 GitHub URL 并生成可点击安装候选（API 离线时优雅降级）", async () => {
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
