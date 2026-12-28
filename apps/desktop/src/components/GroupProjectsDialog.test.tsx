import React from "react";
import { renderToStaticMarkup as render } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { BotInfo, ProjectInfo } from "../lib/workspace-types";
import { GroupCreateDialog } from "./GroupDialogs";
import {
  GroupProjectsDialog,
  resolveGroupProjectPaths,
  uniqueProjectPaths
} from "./GroupProjectsDialog";

const projects: ProjectInfo[] = [
  { name: "ocira-web", path: "/workspace/ocira-web", createdAt: 1 },
  { name: "ocira-api", path: "/workspace/ocira-api", createdAt: 2 },
  { name: "ocira-sdk", path: "/workspace/ocira-sdk", createdAt: 3 }
];

const bots: BotInfo[] = [
  {
    id: "bot_1",
    name: "全栈开发",
    avatar: "A",
    persona: "全栈开发与联调",
    preferredModelId: null,
    reasoningEffort: undefined,
    directory: "",
    projectPath: null,
    enabled: true,
    expertId: null,
    approvalMode: "manual",
    createdBy: "user",
    createdAt: 1,
    updatedAt: 1
  }
];

describe("GroupProjectsDialog & GroupCreateDialog", () => {
  it("normalizes and deduplicates group project paths with primary first", () => {
    expect(
      resolveGroupProjectPaths({
        projectPath: "/workspace/ocira-web",
        projectPaths: ["/workspace/ocira-web", "/workspace/ocira-api", "/workspace/ocira-web"]
      })
    ).toEqual(["/workspace/ocira-web", "/workspace/ocira-api"]);

    expect(resolveGroupProjectPaths({ projectPath: "/workspace/ocira-web" })).toEqual(["/workspace/ocira-web"]);
    expect(uniqueProjectPaths([" /a ", "/b", "/a", ""])).toEqual(["/a", "/b"]);
  });

  it("replaces native select in GroupCreateDialog with interactive multi-project selector", () => {
    const html = render(
      <GroupCreateDialog
        bots={bots}
        projects={projects}
        initialProjectPath="/workspace/ocira-web"
        onClose={() => {}}
        onCreate={async () => {}}
      />
    );
    expect(html).not.toContain("<select");
    expect(html).toContain("关联项目（已选 1 个）");
    expect(html).toContain("选择 / 添加项目");
    expect(html).toContain("ocira-web");
    expect(html).toContain("主项目");
  });

  it("renders GroupProjectsDialog for selecting existing and importing new projects", () => {
    const html = render(
      <GroupProjectsDialog
        open
        mode="edit"
        groupName="联调群"
        projects={projects}
        initialPaths={["/workspace/ocira-web", "/workspace/ocira-api"]}
        onClose={() => {}}
        onConfirm={() => {}}
      />
    );
    expect(html).toContain("编辑关联项目 · 联调群");
    expect(html).toContain("已选 2 个");
    expect(html).toContain("上传 / 导入新项目");
    expect(html).toContain("复用已有项目（共 3 个，可多选）");
    expect(html).toContain("设为主项目");
    expect(html).toContain("保存关联项目");
    expect(html).toContain("/workspace/ocira-web");
    expect(html).toContain("/workspace/ocira-api");
    expect(html).toContain("/workspace/ocira-sdk");
  });

  it("renders helpful empty state when no project is selected", () => {
    const html = render(
      <GroupProjectsDialog
        open
        mode="select"
        projects={[]}
        initialPaths={[]}
        onClose={() => {}}
        onConfirm={() => {}}
      />
    );
    expect(html).toContain("选择关联项目");
    expect(html).toContain("请至少关联 1 个项目");
    expect(html).toContain("还没有已登记的项目");
  });
});
