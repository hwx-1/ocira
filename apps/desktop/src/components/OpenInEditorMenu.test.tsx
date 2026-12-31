import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { OpenInEditorMenu, resetExternalOpenersCache } from "./OpenInEditorMenu";
import { DEFAULT_PREFS } from "../lib/prefs";

afterEach(() => {
  resetExternalOpenersCache();
  vi.unstubAllGlobals();
});

function stubStorage(entries: Record<string, string>) {
  const map = new Map(Object.entries(entries));
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => map.get(key) ?? null,
    setItem: (key: string, value: string) => map.set(key, value),
    removeItem: (key: string) => map.delete(key)
  });
}

describe("OpenInEditorMenu", () => {
  it("renders preferred Cursor opener for project directory and reflects worktree target", () => {
    stubStorage({
      "myagent.desktop.prefs": JSON.stringify({ ...DEFAULT_PREFS, defaultFileOpener: "Cursor" })
    });

    const localHtml = renderToStaticMarkup(<OpenInEditorMenu path="/Users/dev/app" connected={true} />);
    expect(localHtml).toContain("data-open-in-editor");
    expect(localHtml).toContain("Cursor");
    expect(localHtml).toContain("项目目录");

    const worktreeHtml = renderToStaticMarkup(
      <OpenInEditorMenu path="/Users/dev/app/.git/myagent-worktrees/t1" isWorktree={true} connected={true} />
    );
    expect(worktreeHtml).toContain("任务工作树");
  });

  it("renders nothing when no workspace path is active", () => {
    const empty = renderToStaticMarkup(<OpenInEditorMenu path="" connected={true} />);
    expect(empty).toBe("");
  });
});
