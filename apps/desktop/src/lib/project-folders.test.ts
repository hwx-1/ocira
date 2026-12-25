import { expect, it, vi } from "vitest";
import { fileRoot, pathLabels, savedFolders, uniqueFolders } from "./project-folders";
import { indexWorkspaceFiles } from "./quick-open-index";

it("keeps the saved primary and migrates old selections without duplicate roots", () => {
  expect(savedFolders('[" /b ", "/a", null, "/b"]', "/a")).toEqual({ primary: "/a", extra: ["/b"] });
  expect(savedFolders('{"primary":"/a","extra":["/b"]}', "/c")).toEqual({ primary: "/a", extra: ["/b"] });
  expect(savedFolders("invalid", "/a").extra).toEqual([]);
  expect(uniqueFolders(["/b", "/a", "", "/b"])).toEqual(["/b", "/a"]);
});

it("resolves the closest project for each tab and distinguishes duplicate names", () => {
  expect(fileRoot("/repo/api/a", ["/repo", "/repo/api"])).toBe("/repo/api");
  expect(fileRoot("/repo/api2/a", ["/repo/api"])).toBe("");
  expect(fileRoot("C:\\UI\\main", ["c:/ui"])).toBe("c:/ui");
  expect(pathLabels(["/a/src/index.ts", "/b/src/index.ts", "/b/README.md"]))
    .toEqual(["a/src/index.ts", "b/src/index.ts", "README.md"]);
});

it("indexes all chosen roots once, skips symlinks and keeps results from accessible projects", async () => {
  const entry = (path: string, isDir = false, isSymlink = false) => ({
    name: path.split("/").pop()!, path, isDir, isSymlink, mtime: 1, size: 1
  });
  const list = vi.fn(async (dir: string) => {
    if (dir === "/gone") throw new Error("unavailable");
    if (dir === "/a") return [
      entry("/a/src", true), entry("/a/index.ts"), entry("/a/link", true, true), entry("/a/node_modules", true)
    ];
    return [entry(dir + "/index.ts")];
  });
  expect(await indexWorkspaceFiles(["/a", "/gone", "/a/src", "/b"], list))
    .toEqual(["/a/index.ts", "/a/src/index.ts", "/b/index.ts"]);
  expect(list).toHaveBeenCalledTimes(4);
  const controller = new AbortController();
  controller.abort();
  await expect(indexWorkspaceFiles(["/a"], list, controller.signal)).rejects.toThrow();
  expect(list).toHaveBeenCalledTimes(4);
});
