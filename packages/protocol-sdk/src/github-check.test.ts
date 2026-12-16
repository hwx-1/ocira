import { describe, expect, it } from "vitest";
import { parseGitHubCheckTarget } from "./bots.js";

describe("GitHub 检查目标", () => {
  it("只保留规范的仓库名、PR 和可选的排除账号", () => {
    expect(parseGitHubCheckTarget({ repository: "Org/My.App", pullNumber: 38, ignoreActor: "CI[bot]", url: "ignored" }))
      .toEqual({ repository: "org/my.app", pullNumber: 38, ignoreActor: "ci[bot]" });
  });
  it.each([".", "owner/..", "host/owner/repo", "a/b?c", "/repo", "https://github.com/org/a", "x/y#z"])("拒绝无效仓库 %s", repository => {
    expect(() => parseGitHubCheckTarget({ repository, pullNumber: 2 })).toThrow();
  });
  it.each([0, -1, 0.5, "2", null, 1e25])("拒绝无效的 PR 编号 %s", pullNumber => {
    expect(() => parseGitHubCheckTarget({ repository: "a/b", pullNumber })).toThrow();
  });
});
