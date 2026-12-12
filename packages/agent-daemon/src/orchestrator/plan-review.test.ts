import assert from "node:assert/strict";
import { test, vi } from "vitest";
import { MultiExpertDagOrchestrator } from "./dag-engine.js";

const plan = {
  goalSummary: "测试计划",
  nodes: [
    { id: "step_1", title: "只读检查", expertId: "coder", instruction: "do work", dependsOn: [], isVerificationStep: false }
  ]
};

type ReviewPlan = NonNullable<ConstructorParameters<typeof MultiExpertDagOrchestrator>[0]["reviewPlan"]>;

function makeOrchestrator(reviewPlan: ReviewPlan) {
  const broadcast = vi.fn();
  const getAllSystemTools = vi.fn(() => {
    throw new Error("批准前不应初始化执行工具");
  });
  const orchestrator = new MultiExpertDagOrchestrator({
    broadcast,
    getAllSystemTools,
    reviewPlan
  });
  // 避开模型规划与专家注册，直接返回固定 DAG。
  vi.spyOn(orchestrator, "planDag").mockResolvedValue(plan);
  return { orchestrator, broadcast, getAllSystemTools };
}

test("计划未批准时不初始化工具、不运行节点", async () => {
  const reviewPlan = vi.fn(async ({ abortSignal }: { abortSignal?: AbortSignal }) =>
    new Promise<{ approved: boolean }>((_resolve, reject) => {
      abortSignal?.addEventListener("abort", () => reject(new DOMException("cancelled", "AbortError")), { once: true });
    })
  );
  const { orchestrator, getAllSystemTools } = makeOrchestrator(reviewPlan);
  const beforeTools = vi.fn();
  const controller = new AbortController();
  const execution = orchestrator.executeTask("task_wait", "do", "/tmp", undefined, undefined, controller.signal, 1, [], beforeTools);

  await vi.waitFor(() => assert.equal(reviewPlan.mock.calls.length, 1));
  assert.equal(getAllSystemTools.mock.calls.length, 0);
  assert.equal(beforeTools.mock.calls.length, 0);
  controller.abort();
  await assert.rejects(execution);
  assert.equal(getAllSystemTools.mock.calls.length, 0);
  assert.equal(beforeTools.mock.calls.length, 0);
});

test("驳回计划直接结束且不初始化工具", async () => {
  const reviewPlan = vi.fn(async () => ({ approved: false, feedback: "先缩小范围" }));
  const { orchestrator, getAllSystemTools } = makeOrchestrator(reviewPlan);
  const beforeTools = vi.fn();
  await assert.rejects(orchestrator.executeTask("task_reject", "do", "/tmp", undefined, undefined, undefined, 1, [], beforeTools), /计划已被驳回.*先缩小范围/);
  assert.equal(getAllSystemTools.mock.calls.length, 0);
  assert.equal(beforeTools.mock.calls.length, 0);
});

test("批准后才进入工具初始化", async () => {
  const reviewPlan = vi.fn(async () => ({ approved: true }));
  const { orchestrator, getAllSystemTools } = makeOrchestrator(reviewPlan);
  // 工具工厂在批准后被调用；故意抛错即可证明已经越过审批门。
  await assert.rejects(orchestrator.executeTask("task_approve", "do", "/tmp"), /批准前不应初始化执行工具/);
  assert.equal(getAllSystemTools.mock.calls.length, 1);
});
