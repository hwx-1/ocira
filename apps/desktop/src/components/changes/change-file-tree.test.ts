import { describe, it, expect } from "vitest";
import type { GitFileChange } from "@myagent/protocol-sdk";
import {
  allDirPaths,
  buildChangeTree,
  fileBaseName,
  fileDirectory,
  filterChangeTree,
  filterReviewFiles,
  flattenChangeTree,
  primaryFileStatus,
  statusTone,
  sumFileStats,
  type ChangeDirNode,
  type ChangeNode,
} from "./change-file-tree";

function change(path: string, overrides: Partial<GitFileChange> = {}): GitFileChange {
  return { status: " M", path, ...overrides };
}

function findDir(nodes: ChangeNode[], path: string): ChangeDirNode {
  const queue = [...nodes];
  for (let index = 0; index < queue.length; index += 1) {
    const node = queue[index];
    if (node.kind !== "dir") continue;
    if (node.path === path) return node;
    queue.push(...node.children);
  }
  throw new Error(`未找到目录：${path}`);
}

function flatPaths(nodes: ChangeNode[]): string[] {
  return flattenChangeTree(nodes, new Set()).map(({ node }) => node.path);
}

describe("buildChangeTree", () => {
  it("合并同名目录，目录优先且同层按名称排序", () => {
    const tree = buildChangeTree([
      change("apps/desktop/z.ts"),
      change("apps/mobile/a.ts"),
      change("apps/desktop/a.ts"),
      change("README.md"),
    ]);

    expect(tree.map((node) => `${node.kind}:${node.name}`)).toEqual([
      "dir:apps",
      "file:README.md",
    ]);

    const apps = findDir(tree, "apps");
    expect(apps.children.map((node) => `${node.kind}:${node.name}`)).toEqual([
      "dir:desktop",
      "dir:mobile",
    ]);

    const desktop = findDir(tree, "apps/desktop");
    expect(desktop.children.map((node) => node.name)).toEqual(["a.ts", "z.ts"]);
    expect(findDir(tree, "apps/mobile").children.map((node) => node.path)).toEqual([
      "apps/mobile/a.ts",
    ]);
  });

  it("保留中文和包含空格的路径", () => {
    const tree = buildChangeTree([change("docs/中文 说明.md")]);
    const docs = findDir(tree, "docs");

    expect(docs.children).toHaveLength(1);
    expect(docs.children[0]).toMatchObject({
      kind: "file",
      path: "docs/中文 说明.md",
      name: "中文 说明.md",
    });
  });

  it("同路径的文件和目录可以共存，互不覆盖", () => {
    const tree = buildChangeTree([change("a"), change("a/b.ts")]);
    const aNodes = tree.filter((node) => node.path === "a");

    expect(aNodes.map((node) => node.kind)).toEqual(["dir", "file"]);
    expect(findDir(tree, "a").children.map((node) => node.path)).toEqual(["a/b.ts"]);
    expect(aNodes.find((node) => node.kind === "file")).toMatchObject({
      file: { path: "a" },
    });
  });
});

describe("filterChangeTree", () => {
  it("按 oldPath 搜索且忽略首尾空格和大小写", () => {
    const tree = buildChangeTree([
      change("src/new-name.ts", { oldPath: "legacy/OLD name.ts" }),
      change("src/unrelated.ts"),
    ]);
    const filtered = filterChangeTree(tree, "  old name  ");

    expect(flatPaths(filtered)).toEqual(["src", "src/new-name.ts"]);
  });

  it("目录自身匹配时保留全部子节点", () => {
    const tree = buildChangeTree([
      change("docs/a.md"),
      change("docs/deep/b.md"),
      change("src/main.ts"),
    ]);
    const filtered = filterChangeTree(tree, "DOCS");

    expect(filtered).toHaveLength(1);
    expect(filtered[0].kind).toBe("dir");
    if (filtered[0].kind !== "dir") return;
    expect(filtered[0].children).toHaveLength(2);
    expect(flatPaths(filtered)).toEqual(["docs", "docs/deep", "docs/deep/b.md", "docs/a.md"]);
  });

  it("空查询返回原树，无匹配返回空数组", () => {
    const tree = buildChangeTree([change("src/a.ts")]);

    expect(filterChangeTree(tree, "   ")).toBe(tree);
    expect(filterChangeTree(tree, "不存在")).toEqual([]);
  });
});

describe("flattenChangeTree / allDirPaths", () => {
  const tree = buildChangeTree([
    change("apps/desktop/a.ts"),
    change("apps/desktop/components/b.tsx"),
    change("apps/mobile/c.ts"),
  ]);

  it("折叠目录时保留目录行但不展开后代，并计算正确深度", () => {
    const rows = flattenChangeTree(tree, new Set(["apps/desktop"]));

    expect(rows.map(({ node, depth }) => [node.path, depth])).toEqual([
      ["apps", 0],
      ["apps/desktop", 1],
      ["apps/mobile", 1],
      ["apps/mobile/c.ts", 2],
    ]);

    expect(flattenChangeTree(tree, new Set(["apps"])).map(({ node }) => node.path)).toEqual([
      "apps",
    ]);
    expect(flattenChangeTree(tree, new Set(), 3)[0].depth).toBe(3);
  });

  it("先序收集全部目录路径", () => {
    expect(allDirPaths(tree)).toEqual([
      "apps",
      "apps/desktop",
      "apps/desktop/components",
      "apps/mobile",
    ]);
  });
});

describe("Git 状态与统计", () => {
  it("按 conflict、untracked、worktree、index、status 的顺序取主状态", () => {
    expect(
      primaryFileStatus(change("a.ts", { conflict: true, worktreeStatus: "M" })),
    ).toBe("U");
    expect(
      primaryFileStatus(change("a.ts", { untracked: true, worktreeStatus: "M" })),
    ).toBe("?");
    expect(
      primaryFileStatus(
        change("a.ts", { status: "A ", worktreeStatus: "M", indexStatus: "A" }),
      ),
    ).toBe("M");
    expect(
      primaryFileStatus(
        change("a.ts", { status: "D ", worktreeStatus: " ", indexStatus: "A" }),
      ),
    ).toBe("A");
    expect(
      primaryFileStatus(
        change("a.ts", { status: " D", worktreeStatus: " ", indexStatus: " " }),
      ),
    ).toBe("D");
    expect(primaryFileStatus(change("a.ts", { status: "   " }))).toBe("M");
  });

  it("映射状态色调", () => {
    expect(statusTone("A")).toBe("added");
    expect(statusTone("?")).toBe("untracked");
    expect(statusTone("D")).toBe("deleted");
    expect(statusTone("R")).toBe("renamed");
    expect(statusTone("C")).toBe("renamed");
    expect(statusTone("U")).toBe("conflict");
    expect(statusTone("M")).toBe("modified");
  });

  it("统计新增和删除行数，undefined 按 0", () => {
    expect(
      sumFileStats([
        change("a.ts", { additions: 3, deletions: 1 }),
        change("b.ts", { additions: 5 }),
        change("c.ts", { deletions: 4 }),
        change("d.ts"),
      ]),
    ).toEqual({ additions: 8, deletions: 5 });
  });
});

describe("fileDirectory / fileBaseName", () => {
  it("兼容 POSIX、Windows 和混合分隔符", () => {
    expect(fileDirectory("src/components/A.tsx")).toBe("src/components");
    expect(fileBaseName("src/components/A.tsx")).toBe("A.tsx");
    expect(fileDirectory("src\\components\\B.tsx")).toBe("src\\components");
    expect(fileBaseName("src\\components\\B.tsx")).toBe("B.tsx");
    expect(fileDirectory("src\\components/C.tsx")).toBe("src\\components");
    expect(fileBaseName("src\\components/C.tsx")).toBe("C.tsx");
    expect(fileDirectory("README.md")).toBe("");
    expect(fileBaseName("README.md")).toBe("README.md");
  });
});

describe("filterReviewFiles", () => {
  const files = [
    change("src/a.ts", { staged: true }),
    change("src/b.ts", { staged: true, unstaged: true }),
    change("src/c.ts", { untracked: true })
  ];
  const seen = new Set(["src/a.ts", "src/b.ts"]);
  it("已审文件默认移出待审过滤，保留当前文件以便撤回标记", () => {
    expect(filterReviewFiles(files, "unreviewed", seen, "src/b.ts").map(f => f.path)).toEqual(["src/b.ts", "src/c.ts"]);
    expect(filterReviewFiles(files, "unreviewed", seen, null).map(f => f.path)).toEqual(["src/c.ts"]);
  });
  it("部分暂存同时出现在两种范围，未跟踪属于未暂存", () => {
    expect(filterReviewFiles(files, "staged", seen, null).map(f => f.path)).toEqual(["src/a.ts", "src/b.ts"]);
    expect(filterReviewFiles(files, "unstaged", seen, null).map(f => f.path)).toEqual(["src/b.ts", "src/c.ts"]);
  });
});
