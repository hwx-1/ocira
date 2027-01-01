import React from "react";
import { renderToStaticMarkup as render } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { TaskSummary } from "../lib/workspace-types";
import { ProjectRemoveDialog } from "./ProjectRemoveDialog";
import { searchHistory, standaloneConversations } from "./SidebarHistory";
import { Sidebar } from "./Sidebar";

const project = { name: "工作台", path: "/dev/ocira", createdAt: 1 };
function task(id: number, status: TaskSummary["status"] = "completed"): TaskSummary {
  return { id: String(id), prompt: "任务-" + id, status, workspacePath: project.path, createdAt: id, updatedAt: id };
}

function sidebar(props: Partial<React.ComponentProps<typeof Sidebar>> = {}) {
  const noop = () => {};
  return render(<Sidebar tasks={[]} approvals={[]} projects={[project]} selectedId={null}
    onSelect={noop} onNewThread={noop} onOpenExperts={noop} onOpenModels={noop}
    onOpenChat={noop} onOpenGroups={noop} onNewGroup={noop} onOpenBots={noop}
    bots={[]} activeBotId={null} onOpenBot={noop} onOpenPlugins={noop} onOpenMemory={noop}
    onOpenSettings={noop} onAddProject={async () => project} onRequestRemoveProject={noop}
    compact={false} onToggleCompact={noop} onSearch={noop} onWorkspace={noop} activePage="tasks"
    pendingGroups={0} chatActive={false} groupsActive={false}
    connState="open" accountName="Test" nickname=""
    {...props} />);
}

describe("project sidebar", () => {
  it("keeps empty projects and their new task action without exposing a direct remove button", () => {
    const request = vi.fn();
    const html = sidebar({ onRequestRemoveProject: request });
    expect(html).toContain("暂无任务");
    expect(html).toContain("新建任务 (工作台)");
    expect(html).toContain("更多项目操作（工作台）");
    expect(html).not.toContain("移除项目");
    expect(request).not.toHaveBeenCalled();
  });

  it("keeps the five most recent threads and exposes older selected, unread and active threads", () => {
    const html = sidebar({
      tasks: [task(1), task(2), task(3, "running"), task(4), task(5), task(6), task(7), task(8), task(9)],
      unreadTaskIds: new Set(["2"]), selectedId: "1"
    });
    expect(html.indexOf("任务-9")).toBeLessThan(html.indexOf("任务-5"));
    for (const id of [1, 2, 3, 5, 6, 7, 8, 9]) expect(html).toContain("任务-" + id);
    expect(html).not.toContain("任务-4");
    expect(html).toContain("显示更多（1）");
    expect(html).toContain('aria-current="page"');
  });

  it("separates unregistered paths from projects without dropping their task history", () => {
    const html = sidebar({ tasks: [task(1)], projects: [] });
    expect(html).not.toContain("其他会话");
    expect(html).not.toContain("任务-1");
    expect(html).toContain('aria-label="项目历史"');
    expect(searchHistory([task(1)], "OCIRA")).toEqual([task(1)]);
    expect(searchHistory([task(1)], "任务-1")).toHaveLength(1);
    expect(searchHistory([task(1)], "missing")).toHaveLength(0);
    expect(html).not.toContain("更多项目操作");
    const restored = sidebar({ tasks: [task(1)] });
    expect(restored).not.toContain("其他会话");
    expect(restored.match(/data-project-path=/g)).toHaveLength(1);
  });

  it("only includes standalone, unarchived conversations under Other chats", () => {
    const base = { title: "普通对话", id: "1", createdAt: 1, updatedAt: 20, messageCount: 5 };
    const sessions = [base, { ...base, id: "2", title: "文件夹聊天", projectPath: "/tmp/qa" },
      { ...base, id: "3", title: "已归档聊天", archivedAt: 1 }, { ...base, id: "4", title: "专属聊天", botId: "bot" }];
    const plain = { ...task(1), workspacePath: "" };
    const tasks = [plain, task(2), { ...task(3), workspacePath: "/tmp/qa" }, { ...plain, id: "4", groupId: "g" }];
    const props = { tasks, sessions, selectedId: null, activeSessionId: "1" };
    expect(standaloneConversations(props).map(x => x.key)).toEqual(["chat:1", "task:1"]);
    const html = sidebar(props).split('aria-label="其他会话"')[1];
    expect(html).toContain("普通对话");
    expect(html).toContain('aria-current="page"');
    expect(html).toContain("任务-1");
    for (const excluded of ["任务-2", "任务-3", "文件夹聊天", "已归档聊天", "专属聊天", "data-project-path", "oc-project-folder"]) {
      expect(html).not.toContain(excluded);
    }
  });

  it("uses a closed drawer by default and preserves direct links in the narrow icon rail", () => {
    const html = sidebar();
    expect(html).toContain('aria-label="导航"');
    expect(html).not.toContain("<nav ");
    expect(html).toContain('aria-label="新建任务"');
    const compact = sidebar({ compact: true });
    for (const name of ["新建任务", "对话", "群聊", "智能体团队", "工作区", "模型池", "插件", "记忆"]) {
      expect(compact).toContain('title="' + name + '"');
    }
  });

  it("keeps pending approvals inside their project thread without leaking the command into navigation", () => {
    const html = sidebar({
      tasks: [task(1, "running")],
      approvals: [{
        approvalId: "ap-1",
        taskId: "1",
        actionType: "shell",
        summary: "Run pnpm install",
        payload: { command: "pnpm install" }
      }]
    });
    expect(html).not.toMatch(/oc-approval-inbox|待人工审批|pnpm install/);
    expect(html).toMatch(/oc-project-select[^>]*>.*任务-1.*data-state="approval">待审批/);
    expect(html.match(/data-state="approval"/g)).toHaveLength(1);
  });
});

describe("sidebar account bar", () => {
  it("renders a single-line account with a circular initial avatar and no subtitle or chevron", () => {
    const html = sidebar({ accountName: "nora", nickname: "" });
    expect(html).toContain("oc-profile-avatar");
    expect(html).toMatch(/oc-profile-avatar[^>]*>N</);
    expect(html).toContain("oc-profile-name");
    expect(html).toMatch(/oc-profile-name[^>]*>nora</);
    expect(html).not.toContain("云端账号");
    expect(html).not.toContain("chevron-up");
    expect(html).not.toContain('role="menu"');
  });

  it("keeps the nickname as the visible account name", () => {
    const html = sidebar({ accountName: "nora", nickname: "新速" });
    expect(html).toMatch(/oc-profile-name[^>]*>新速</);
  });

  it("drops the engine status row entirely", () => {
    const html = sidebar();
    expect(html).not.toContain("本机引擎已连接");
    expect(html).not.toContain("本机引擎连接断开");
    expect(html).not.toContain("oc-sidebar-footer\"><div class=\"flex items-center justify-between");
  });

  it("exposes the update entry as one accessible icon button", () => {
    const html = sidebar().split('class="oc-profile-actions"')[1] ?? "";
    expect(html.match(/oc-profile-action/g)).toHaveLength(1);
    expect(html).toContain('aria-label="检查应用更新"');
    expect(html).toContain('title="检查应用更新"');
    expect(html).toContain('data-state="idle"');
    expect(html).toContain("oc-update-ring");
    expect(html).not.toContain("cloud");
  });
});

describe("project removal confirmation", () => {
  const dialog = (projects = [project], connected = true, onConfirm = vi.fn()) =>
    render(<ProjectRemoveDialog project={project} projects={projects} connected={connected}
      onClose={() => {}} onConfirm={onConfirm} />);

  it("identifies the directory and consequences, with cancel first", () => {
    const confirm = vi.fn();
    const html = dialog([project], true, confirm);
    expect(html).toContain('role="alertdialog"');
    expect(html).toContain('aria-modal="true"');
    for (const name of [project.name, project.path, "本机文件和任务会保留", "项目记忆", "项目指引授权"]) {
      expect(html).toContain(name);
    }
    expect(html).toMatch(/data-safe-cancel[^>]*>取消<.*确认移除/);
    expect(html).not.toContain('disabled=""');
    expect(confirm).not.toHaveBeenCalled();
  });

  it("prevents confirmation offline or after the target has been removed or replaced", () => {
    for (const html of [dialog([], true), dialog([{ ...project, createdAt: 2 }]), dialog([project], false)]) {
      expect(html).toMatch(/role="alert"/);
      expect(html).toMatch(/<button[^>]*disabled=""[^>]*>确认移除/);
    }
  });
});
