import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { ApprovalItem } from "../../lib/workspace-types";
import { DecisionCard, DecisionContext } from "./DecisionCard";

const path = "src/answer.ts";
const request: ApprovalItem = {
  approvalId: "req", taskId: "alpha", actionType: "fs.writeFile", summary: "补充返回值",
  payload: { filePath: path, unifiedDiff: "--- a/src/answer.ts\n+++ b/src/answer.ts\n@@ -1 +1 @@\n-old\n+new" }
};

function render(approval = request, id = "alpha") {
  return renderToStaticMarkup(
    <DecisionContext.Provider value={{
      details: {}, approvals: [approval], approvalsReady: true, connected: true, busy: {},
      ensureDetail: vi.fn(), refresh: vi.fn(), resolve: vi.fn()
    }}>
      <DecisionCard tasks={[{ id, status: "running", label: "检查返回值" }]} />
    </DecisionContext.Provider>
  );
}

describe("inline task approval", () => {
  it("offers a conversation grant only for eligible workspace actions with no default selection", () => {
    for (const approval of [request, { ...request, actionType: "pty.execCommand", payload: { command: "pnpm test" } }]) {
      const html = render({ ...approval, canAlwaysAllow: true });
      const footer = html.split('class="oc-decision-footer')[1];
      expect(footer.match(/type="radio"/g)).toHaveLength(3);
      expect(footer).toMatch(/仅允许一次.*始终允许.*拒绝/);
      expect(footer).toContain("仅对当前对话生效");
      expect(footer).not.toMatch(/<input[^>]* checked=/);
      expect(footer).toMatch(/<button[^>]*disabled=""[^>]*>确认选择/);
    }
    expect(render()).not.toContain("始终允许");
    expect(render({ ...request, canAlwaysAllow: true, payload: {
      externalOutput: true, filePath: "/tmp/out.md", rootPath: "/tmp"
    } })).not.toContain("始终允许");
    expect(render({ ...request, canAlwaysAllow: true, actionType: "plan.review" })).not.toContain("始终允许");
  });

  it("collapses the local writer's repeated header without hiding an unexpected target or a hunk", () => {
    const patch = (target: string) => render({ ...request, payload: { filePath: path,
      unifiedDiff: `Index: ${path}\n${"=".repeat(67)}\n--- ${path}\n+++ ${target}\n@@ -1 +1 @@\n-old\n+new` } });
    const html = patch(path);
    expect(html).not.toContain("Index:");
    expect(html).toContain("@@ -1 +1 @@");
    expect(html).toContain("+new");
    expect(patch("new.ts")).toContain("+++ new.ts");
  });

  it("keeps the choice and confirmation together outside the scrolling diff, with nothing preselected", () => {
    const html = render();
    const [review, footer] = html.split('class="oc-decision-footer');
    expect(review).toContain("data-code-text");
    expect(review).toContain("-old");
    expect(review).toContain("+new");
    expect(review.split(path)).toHaveLength(2);
    expect(review).not.toContain('role="radiogroup"');
    expect(footer).toContain('role="radiogroup"');
    expect(footer).toContain("仅允许一次");
    expect(footer).toContain("拒绝");
    expect(footer).not.toMatch(/<input[^>]* checked=/);
    expect(footer).toMatch(/<button[^>]*disabled=""[^>]*>确认选择/);
    expect(render(request, "different")).toBe("");
  });

  it("retains path changes in the diff and blocks incomplete requests without preventing decline", () => {
    expect(render({ ...request, payload: {
      ...request.payload, unifiedDiff: "--- a/previous.ts\n+++ b/src/answer.ts\n@@ -1 +1 @@\n-new\n+old"
    }})).toContain("a/previous.ts");
    const html = render({ ...request, payload: { filePath: path } });
    expect(html).toContain("操作详情不完整");
    const radios = html.match(/<input[^>]*type="radio"[^>]*>/g);
    expect(radios).toHaveLength(2);
    expect(radios?.[0]).toContain("disabled");
    expect(radios?.[1]).not.toContain("disabled");
  });

  it("keeps the working directory and exact command separate from the terminal purpose", () => {
    const command = "pnpm test --run (smoke)";
    const approval = { ...request, actionType: "pty.execCommand" as const,
      summary: `后台执行终端命令: ${command} (检查结果)`, payload: { command, rootPath: "/work/one" } };
    const html = render(approval);
    expect(html).toContain("后台执行终端命令，检查结果");
    expect(html).toContain("/work/one");
    expect(html.split(command)).toHaveLength(2);
    expect(render({ ...approval, summary: "终端命令已变更" })).toContain("终端命令已变更");
  });

  it("shows the exact command with the same confirmation boundary", () => {
    const html = render({ ...request, actionType: "pty.execCommand", payload: { command: "pnpm test --run" } });
    expect(html).toContain("pnpm test --run");
    expect(html).toContain('data-single-action="true"');
    expect(html).toContain("不更改沙箱设置");
    expect(html).not.toContain("data-code-text");
  });

  it("renders escalated host execution clearly, requires justification, and never offers conversation-wide always allow", () => {
    const command = "xcrun devicectl list devices";
    const justification = "需要连接 USB 真机并访问 Xcode CoreDevice";
    const html = render({
      ...request,
      canAlwaysAllow: true,
      actionType: "pty.execCommand",
      summary: `脱沙箱执行本机命令: ${command} (${justification})`,
      payload: { command, rootPath: "/work/mobile", escalated: true, justification }
    });
    expect(html).toContain("data-approval-escalated");
    expect(html).toContain("单次脱沙箱本机执行");
    expect(html).toContain(justification);
    expect(html).toContain("脱沙箱执行本机命令");
    expect(html).toContain("仅本次允许本机执行（脱沙箱）");
    expect(html).not.toContain("始终允许");

    const missingJustification = render({
      ...request,
      actionType: "pty.execCommand",
      summary: `脱沙箱执行本机命令: ${command} ()`,
      payload: { command, rootPath: "/work/mobile", escalated: true }
    });
    expect(missingJustification).toContain("操作详情不完整");
  });

  it("renders unified mcp.tool approvals with granular + persistent scopes and nothing preselected", () => {
    const readOnlyHtml = render({
      approvalId: "mcp-ro",
      taskId: "alpha",
      actionType: "mcp.tool",
      summary: "调用 MCP 工具 GitHub/list_pulls",
      payload: { serverName: "GitHub", toolName: "list_pulls", readOnlyMcp: true, args: { state: "open" } }
    });
    const [body, footer] = readOnlyHtml.split('class="oc-decision-footer');
    expect(body).toContain("data-mcp-approval-meta");
    expect(body).toContain("GitHub");
    expect(body).toContain("list_pulls");
    expect(body).toContain("只读工具");
    expect(footer.match(/type="radio"/g)).toHaveLength(6);
    expect(footer).toContain("本任务允许该服务只读");
    expect(footer).toContain("始终允许该服务只读（持久化）");
    expect(footer).toContain("本任务允许该工具");
    expect(footer).toContain("始终允许该工具（持久化）");
    expect(footer).not.toMatch(/<input[^>]* checked=/);
    expect(footer).toMatch(/<button[^>]*disabled=""[^>]*>确认选择/);

    const writeHtml = render({
      approvalId: "mcp-rw",
      taskId: "alpha",
      actionType: "mcp.tool",
      summary: "调用 MCP 工具 GitHub/create_issue",
      payload: { serverName: "GitHub", toolName: "create_issue", readOnlyMcp: false, args: { title: "Bug" } }
    });
    const writeFooter = writeHtml.split('class="oc-decision-footer')[1];
    expect(writeFooter.match(/type="radio"/g)).toHaveLength(4);
    expect(writeFooter).not.toContain("服务只读");
    expect(writeFooter).toContain("始终允许该工具（持久化）");
    expect(writeFooter).not.toMatch(/<input[^>]* checked=/);
  });
});
