import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { ChangeCounts, FileTypeIcon, fileKind, gitStatusLabel, gitTone } from "./file-icons";

describe("file and change indicators", () => {
  it.each([
    ["SearchPanel.tsx", "react"], ["src/useSearchKeys.ts", "typescript"],
    ["C:\\tests\\SEARCH.test.TSX", "test"], ["lib/index.mjs", "javascript"],
    ["model_test.go", "test"], ["package-lock.json", "lock"], ["设计说明.md", "markdown"],
    [".env.production", "config"], ["__proto__", "file"]
  ])("renders a typed icon for %s", (path, kind) => {
    expect(fileKind(path)).toBe(kind);
    expect(renderToStaticMarkup(<FileTypeIcon name={path} />)).toContain('data-file-kind="' + kind + '"');
  });
  it("keeps both signs readable at zero and in aligned file lists", () => {
    const markup = renderToStaticMarkup(<ChangeCounts aligned additions={19} deletions={0} />);
    expect(markup).toContain('data-diff="add">+19');
    expect(markup).toContain('data-diff="del">−0');
  });
  it("distinguishes worktree flags, rename similarity, untracked and unmerged files", () => {
    expect(gitTone(" M")).toBe("modified");
    expect(gitTone("R099")).toBe("renamed");
    expect(gitTone("??")).toBe("untracked");
    expect(gitStatusLabel("??")).toBe("U");
    for (const value of ["UU", "AA", "DD", "UD", "DU"]) expect(gitStatusLabel(value)).toBe("!");
  });
});
