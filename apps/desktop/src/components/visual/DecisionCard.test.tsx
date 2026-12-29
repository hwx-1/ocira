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

  it("shows the exact command with the same confirmation boundary", () => {
    const html = render({ ...request, actionType: "pty.execCommand", payload: { command: "pnpm test --run" } });
    expect(html).toContain("pnpm test --run");
    expect(html).toContain('data-single-action="true"');
    expect(html).toContain("不更改沙箱设置");
    expect(html).not.toContain("data-code-text");
  });
});
