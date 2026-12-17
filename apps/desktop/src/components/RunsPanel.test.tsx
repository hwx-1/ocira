import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import type { RunTaskInfo } from "../lib/workspace-types";
import { RunReceipt, RunsPanel, runContractDraft } from "./RunsPanel";

function node(id: string, fields: Partial<RunTaskInfo>): RunTaskInfo {
  return { id, runId: "run", spec: "spec", status: "completed", deps: [], workerId: null, taskId: null,
    result: null, note: null, attempts: 0, createdAt: 1, updatedAt: 2, expertId: null, preferredModelId: null,
    retryOf: null, ...fields };
}
const a = node("A", { contract: { kind: "interface" } });
const b = node("B", { contract: { kind: "candidate", writePaths: ["src/export"], checks: ["npm test"] }, deps: ["A"] });
const c = node("C", { contract: { kind: "candidate", writePaths: ["tests"], checks: ["npm test", "npm run lint"] }, deps: ["A"] });

it("只允许选择同一份确认接口的候选，预览去重后的上游检查", () => {
  expect(runContractDraft("candidate", " src/export \n", "npm test\nnpm test", [a]).contract).toEqual(b.contract);
  expect(runContractDraft("integration", "", "", [b, c]).inherited).toEqual(["npm test", "npm run lint"]);
  expect(runContractDraft("integration", "", "", [b, { ...c, deps: ["another"] }]).reason).toContain("同一份");
  expect(runContractDraft("candidate", "src", "", [a]).reason).toContain("检查命令");
  expect(runContractDraft("integration", "", "", [a, b]).reason).toBeTruthy();
  expect(runContractDraft("ordinary", "", "", [a, b]).contract).toBeUndefined();
});

it("实际展示已验收版本、基线、直接输入与未应用状态", () => {
  const task = node("D", { contract: { kind: "integration", checks: ["npm test", "npm run lint"] },
    evidence: { baseRef: "ab".repeat(20), commitSha: "cd".repeat(20), totalChecks: 2, passedChecks: 2, delivery: "task_branch",
      inputs: [{ id: "B", version: "ee".repeat(20) }, { id: "C", version: "ff".repeat(20) }] } });
  const html = renderToStaticMarkup(<RunReceipt task={task} />);
  for (const part of ["2/2 项通过", "ababababab", "cdcdcdcdcd", "eeeeeeeeee", "ffffffffff", "尚未应用", "npm run lint"]) {
    expect(html).toContain(part);
  }
});

it("受保护节点只展示重试，普通任务仍支持人工结算", () => {
  const render = (task: RunTaskInfo) => renderToStaticMarkup(<RunsPanel projects={[]} collab={{
    runs: [], runDetail: { run: { id: "run", status: "failed", objective: "test" }, tasks: [{ ...task, status: "failed" }] }
  } as any} />);
  const html = render(b);
  for (const part of ["交付方式", "接口约定", "组合验收", "重试", "src/export"]) expect(html).toContain(part);
  expect(html).not.toContain("人工确认完成");
  expect(render(node("old", {}))).toContain("人工确认完成");
});
