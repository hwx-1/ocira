import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { afterEach, expect, it, vi } from "vitest";
import { configureMacGitPath } from "./macos-path.js";

vi.mock("node:child_process", () => ({ execFileSync: vi.fn() }));
afterEach(() => {
  vi.restoreAllMocks();
  vi.resetAllMocks();
});

const developer = "/Applications/Xcode Beta.app/Contents/Developer";
const original = "/opt/homebrew/bin:/usr/bin:/bin";

it("Rosetta 优先使用所选开发工具的 Git，保留自定义路径且不重复添加", () => {
  const env = { PATH: original };
  const runtime = { platform: "darwin", arch: "x64", env } as const;
  vi.mocked(execFileSync).mockReturnValue(developer + "\n");
  const access = vi.spyOn(fs, "accessSync").mockImplementation(() => {});
  configureMacGitPath(runtime);
  configureMacGitPath(runtime);
  expect(execFileSync).toHaveBeenCalledWith("/usr/bin/arch", ["-arm64", "/usr/bin/xcode-select", "-p"], expect.anything());
  expect(access).toHaveBeenCalledWith(developer + "/usr/bin/git", fs.constants.X_OK);
  expect(env.PATH).toBe(`/opt/homebrew/bin:${developer}/usr/bin:/usr/bin:/bin`);
});

it("原生架构、未安装开发工具或找不到 Git 时保留原 PATH", () => {
  const env = { PATH: original };
  configureMacGitPath({ platform: "darwin", arch: "arm64", env });
  configureMacGitPath({ platform: "linux", arch: "x64", env });
  expect(execFileSync).not.toHaveBeenCalled();
  const runtime = { platform: "darwin", arch: "x64", env } as const;
  vi.mocked(execFileSync).mockImplementationOnce(() => { throw new Error("unsupported architecture"); });
  configureMacGitPath(runtime);
  vi.mocked(execFileSync).mockReturnValue(developer);
  vi.spyOn(fs, "accessSync").mockImplementation(() => { throw new Error("ENOENT"); });
  configureMacGitPath(runtime);
  expect(env.PATH).toBe(original);
});
