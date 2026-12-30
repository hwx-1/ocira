import { describe, expect, it } from "vitest";
import { resolveTurnFollowUp } from "./turn-follow-up.js";
import type { RuntimeDagNode } from "./workflow/contracts.js";

function makeNode(patch: Partial<RuntimeDagNode> & { id: string; title: string; status: RuntimeDagNode["status"] }): RuntimeDagNode {
  return {
    expertId: "general",
    instruction: patch.title,
    dependsOn: [],
    isVerificationStep: false,
    retryCount: 0,
    ...patch
  };
}

describe("resolveTurnFollowUp", () => {
  it("does not mistake a completed desktop design check for a plan to implement, and keeps explicit prompts", () => {
    const report = "已完成设计核对，两个组件样式一致。";
    const request = { status: "completed" as const, generatedWorkflow: true, finalAnswer: report,
      nodes: [makeNode({ id: "check", title: "核对样式", status: "completed" }),
        makeNode({ id: "report", title: "交付报告", status: "completed", deliverable: report })] };
    expect(resolveTurnFollowUp(request)).toBeUndefined();
    const suggested = { nextSteps: [{ label: "检查图层", prompt: "只读核对图层和标注", kind: "verify" }] };
    request.nodes[1].deliverable += "\n<!-- ocira:next\n" + JSON.stringify(suggested) + "\n-->";
    expect(resolveTurnFollowUp(request)?.nextSteps).toEqual(suggested.nextSteps);
  });

  it("prefers model-authored ocira:next stage summary and next steps", () => {
    const deliverable = [
      "已完成第一阶段协议层调整。",
      "",
      "<!-- ocira:next",
      JSON.stringify({
        stage: {
          title: "阶段 1：协议层完成",
          completed: ["新增 TurnFollowUpSchema", "扩展 task.finished 字段"],
          remaining: "阶段 2：桌面端与网页端 UI",
          paused: true
        },
        question: "是否继续下一阶段实现桌面端展示？",
        nextSteps: [
          { label: "继续下一阶段（桌面端 UI）", prompt: "继续实现桌面端阶段摘要与下一步提示卡片", kind: "continue" },
          { label: "先补齐协议单测", prompt: "先为 protocol-sdk 的解析与校验补齐单元测试", kind: "verify" }
        ]
      }),
      "-->"
    ].join("\n");

    const followUp = resolveTurnFollowUp({
      status: "completed",
      nodes: [makeNode({ id: "step_1", title: "更新协议", status: "completed", deliverable })],
      sourceNodeId: "step_1",
      finalAnswer: "已完成第一阶段协议层调整。"
    });

    expect(followUp?.stage?.paused).toBe(true);
    expect(followUp?.stage?.title).toBe("阶段 1：协议层完成");
    expect(followUp?.question).toBe("是否继续下一阶段实现桌面端展示？");
    expect(followUp?.nextSteps).toHaveLength(2);
    expect(followUp?.nextSteps[0].label).toBe("继续下一阶段（桌面端 UI）");
  });

  it("synthesizes execution-grounded stage summary and verification prompt when model omits block", () => {
    const followUp = resolveTurnFollowUp({
      status: "completed",
      nodes: [
        makeNode({
          id: "step_1",
          title: "修改任务对话流",
          status: "completed",
          toolLedger: [
            { toolName: "fs_editFile", status: "ok", target: "apps/desktop/src/components/TaskThread.tsx" }
          ]
        })
      ],
      sourceNodeId: "step_1",
      finalAnswer: "已更新 TaskThread 的渲染逻辑。",
      intent: "edit"
    });

    expect(followUp?.stage?.title).toContain("1 个文件");
    expect(followUp?.stage?.completed[0]).toContain("components/TaskThread.tsx");
    expect(followUp?.nextSteps[0].kind).toBe("verify");
    expect(followUp?.nextSteps[0].prompt).toContain("TaskThread.tsx");
  });

  it("returns undefined for waiting_input because user.ask owns the next step", () => {
    const followUp = resolveTurnFollowUp({
      status: "waiting_input",
      nodes: [makeNode({ id: "step_1", title: "澄清需求", status: "completed", requestedUserInput: true })],
      finalAnswer: "请确认方案 A 或 B"
    });
    expect(followUp).toBeUndefined();
  });

  it("returns targeted recovery next steps on failure", () => {
    const followUp = resolveTurnFollowUp({
      status: "failed",
      nodes: [
        makeNode({ id: "step_1", title: "协议更新", status: "completed" }),
        makeNode({ id: "step_2", title: "前端联调", status: "failed", error: "tsc failed" })
      ],
      finalAnswer: ""
    });

    expect(followUp?.stage?.title).toContain("1/2");
    expect(followUp?.nextSteps[0].prompt).toContain("前端联调");
  });

  it("distinguishes planned omissions from dependency skips and avoids offering to undo them in a new turn", () => {
    const nodes = [
      makeNode({ id: "collect", title: "整理数据", status: "completed" }),
      makeNode({ id: "send", title: "发送报告", status: "failed", skipped: true, skippedByUser: true })
    ];
    const request = { generatedWorkflow: true, finalAnswer: "", nodes };
    expect(resolveTurnFollowUp({ ...request, status: "completed" })).toBeUndefined();
    nodes.push(makeNode({ id: "reply", title: "读取回执", status: "failed", skipped: true, dependsOn: ["send"] }));
    const result = resolveTurnFollowUp({ ...request, status: "failed" });
    expect(result?.stage?.remaining).toBe("按你的设置跳过了「发送报告」。因缺少前置结果已跳过「读取回执」");
    expect(result?.nextSteps.map(s => s.kind)).toEqual(["explore"]);
  });

  it("keeps completed work distinct from skipped dependencies after automatic project recovery", () => {
    const result = resolveTurnFollowUp({ status: "failed", generatedWorkflow: true, finalAnswer: "",
      nodes: [
        makeNode({ id: "inspect", title: "检查样式", status: "completed" }),
        makeNode({ id: "source", title: "提取图层", status: "failed", autoSkipped: true, error: "private" }),
        makeNode({ id: "report", title: "生成报告", status: "failed", skipped: true, dependsOn: ["source"] })
      ] });
    expect(result?.stage?.completed).toEqual(["检查样式"]);
    expect(result?.stage?.remaining).toContain("失败后已自动跳过「提取图层」");
    expect(result?.stage?.remaining).toContain("已跳过「生成报告」");
    expect(result?.nextSteps[0].label).toBe("继续未完成的步骤");
    expect(JSON.stringify(result?.nextSteps)).not.toMatch(/private|提取图层/);
  });
});
