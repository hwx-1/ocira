import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { GroupInfoPanel } from "./GroupInfoPanel";
import { deriveTeamProgress } from "../../lib/group-team-progress";
import type { BotInfo, GroupInfo } from "../../lib/workspace-types";

const group: GroupInfo = {
  id: "grp_1",
  name: "研发项目组",
  projectPath: "/repo/ocira",
  isolation: "worktree",
  memberIds: ["bot_1", "bot_2"],
  createdAt: 1000,
  updatedAt: 2000
};

function makeBot(id: string, name: string, avatar: string): BotInfo {
  return {
    id,
    name,
    avatar,
    persona: "负责交付",
    projectPath: "/repo/ocira",
    preferredModelId: null,
    directory: `/bots/${id}`,
    approvalMode: "policy",
    createdBy: "user",
    expertId: null,
    enabled: true,
    createdAt: 1,
    updatedAt: 1
  };
}

describe("GroupInfoPanel 群信息抽屉", () => {
  it("渲染容器对齐的抽屉及全部群级入口（AC-16 / GC-V02）", () => {
    const members = [makeBot("bot_1", "总控", "bot"), makeBot("bot_2", "前端工程", "rocket")];
    const rows = deriveTeamProgress(members, [], [], [], {});
    const html = renderToStaticMarkup(
      <GroupInfoPanel
        open
        group={group}
        members={members}
        teamRows={rows}
        coordinatorId="bot_1"
        projectPaths={["/repo/ocira"]}
        tasks={[]}
        plan={[]}
        changeCount={3}
        workerCount={2}
        activeWorkerCount={1}
        onClose={vi.fn()}
        onRenameGroup={vi.fn()}
        onManageMembers={vi.fn()}
        onInspectMember={vi.fn()}
        onOpenBoard={vi.fn()}
        onOpenChanges={vi.fn()}
        onOpenSoul={vi.fn()}
        onOpenHandoff={vi.fn()}
        onOpenProjects={vi.fn()}
        onSwitchIsolation={vi.fn()}
        onOpenWorkers={vi.fn()}
      />
    );

    expect(html).toContain('data-group-info-drawer="true"');
    expect(html).toContain('role="dialog"');
    expect(html).toContain('aria-modal="true"');
    expect(html).toContain("研发项目组");
    expect(html).toContain("2 名成员");
    expect(html).toContain("管理成员");
    expect(html).toContain("团队进度");
    expect(html).toContain("任务板");
    expect(html).toContain("产物与变更");
    expect(html).toContain("成员工作树");
    expect(html).toContain("群规范与总控");
    expect(html).toContain("群交接文档");
    expect(html).toContain("关联项目");
    expect(html).toContain("执行位置");
    expect(html).toContain("工作树隔离");
    expect(html).toContain('class="gc-touch-btn"');
  });

  it("无成员时展示空态提示并保留管理入口（Handoff / GC-V08）", () => {
    const html = renderToStaticMarkup(
      <GroupInfoPanel
        open
        group={{ ...group, memberIds: [] }}
        members={[]}
        teamRows={[]}
        projectPaths={["/repo/ocira"]}
        tasks={[]}
        plan={[]}
        changeCount={0}
        workerCount={0}
        activeWorkerCount={0}
        onClose={vi.fn()}
        onRenameGroup={vi.fn()}
        onManageMembers={vi.fn()}
        onInspectMember={vi.fn()}
        onOpenBoard={vi.fn()}
        onOpenChanges={vi.fn()}
        onOpenSoul={vi.fn()}
        onOpenHandoff={vi.fn()}
        onOpenProjects={vi.fn()}
        onSwitchIsolation={vi.fn()}
      />
    );
    expect(html).toContain("暂无成员");
    expect(html).toContain("添加成员");
    expect(html).toContain('data-layout="empty"');
  });

  it("关闭状态不渲染抽屉节点", () => {
    const html = renderToStaticMarkup(
      <GroupInfoPanel
        open={false}
        group={group}
        members={[]}
        teamRows={[]}
        projectPaths={["/repo/ocira"]}
        tasks={[]}
        plan={[]}
        changeCount={0}
        workerCount={0}
        activeWorkerCount={0}
        onClose={vi.fn()}
        onRenameGroup={vi.fn()}
        onManageMembers={vi.fn()}
        onInspectMember={vi.fn()}
        onOpenBoard={vi.fn()}
        onOpenChanges={vi.fn()}
        onOpenSoul={vi.fn()}
        onOpenHandoff={vi.fn()}
        onOpenProjects={vi.fn()}
        onSwitchIsolation={vi.fn()}
      />
    );
    expect(html).toBe("");
  });
});
