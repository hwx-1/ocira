import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { ProjectArchiveDialog } from "./ProjectArchiveDialog";

const projects = [{ path: "/work/known", name: "已注册项", createdAt: 0 }];
const render = (initialProjectPath: string, connected = true) => renderToStaticMarkup(<ProjectArchiveDialog
  projects={projects} initialProjectPath={initialProjectPath} connected={connected} onClose={() => {}} />);

describe("project archive dialog", () => {
  it("only offers actions for a registered target", () => {
    const html = render("/work/known");
    expect(html).toContain('role="dialog"');
    expect(html).toContain("已注册项");
    expect(html).toContain("导出聊天 JSON");
    expect(html).toContain("群内一对一私聊");
    expect(html).not.toContain("确认导入");
    expect(render("/work/unknown")).not.toContain("导出聊天 JSON");
  });
  it("shows an explicit disconnected state without enabling export", () => {
    const html = render("/work/known", false);
    expect(html).toContain("本机引擎未连接");
    expect(html).toMatch(/<button[^>]+disabled=""[^>]*>[^<]*(?:<svg[\s\S]*?<\/svg>)?导出聊天 JSON<\/button>/);
  });
});
