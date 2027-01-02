import { describe, expect, it, vi } from "vitest";
import { DEFAULT_GENERAL_EXPERT_ID, type PlannedDagNode, type TaskCheckReceipt } from "@myagent/protocol-sdk";
import { classifyToolReceipt, toolTargetFromArgs } from "../dependency-handoff.js";
import { assessVerification } from "../verification-evidence.js";
import { normalizePlanRoutes } from "./plan-routing.js";
import { summarizeDagError } from "../dag-failure.js";
import { supplementTools, verificationSupplement } from "./verification-recovery.js";
import { issueCode } from "../../system/task-reliability.js";
import { needsWorkspaceDiff } from "../../intent/verification.js";
import { createOrdinaryToolProfile } from "../tool-profile.js";
import { MultiExpertDagOrchestrator } from "../dag-engine.js";
import { tool } from "ai";
import { z } from "zod";
import os from "node:os";

const pass = "已逐行核对。\n[VERIFY_PASSED]";
const read = classifyToolReceipt("fs_readFile", "src/main.ts", { content: "const n = 1;" });
const diff = classifyToolReceipt("git_diff", toolTargetFromArgs({ root: "app" }),
  { root: "app", diff: "diff --git a/app.ts b/app.ts\n+private code" });
const check = classifyToolReceipt("pty_execCommand", "pnpm test", { exitCode: 0 });
const ok = { key: check.checkKey!, runner: "pnpm", status: "passed" as const, exitCode: 0, digest: "1".repeat(64) };
const step = (title: string, instruction: string, props: Partial<PlannedDagNode> = {}): PlannedDagNode => ({
  id: "step_1", title, instruction, expertId: DEFAULT_GENERAL_EXPERT_ID, dependsOn: [], isVerificationStep: true, ...props
});

describe("verification objectives and host receipts", () => {
  it("recognizes a real root-only git.diff response, without persisting contents or certifying empty output", () => {
    expect(diff.evidence).toBe("source-read");
    expect(JSON.stringify(diff)).not.toContain("private code");
    for (const result of [{ diff: "" }, { diff: "工作区干净，暂无未提交变更" }, { error: "no git" }]) {
      expect(classifyToolReceipt("git_diff", undefined, result).evidence).toBeUndefined();
    }
  });

  it.each(["执行静态代码审计", "仅做静态核查。核对文档格式，不声称运行过命令。", "只读检查代码，不修改文件", "对源码进行静态审计，核对实现", "只做只读静态检查，不运行测试", "Review the code changes without running tests"])(
    "accepts a grounded static review for %s", instruction => {
      expect(assessVerification("已核对差异，仅做静态分析。", instruction, [diff])).toEqual({ passed: true, evidence: "static" });
      expect(assessVerification(pass, instruction, [])).toMatchObject({ passed: false });
      expect(assessVerification("[VERIFY_FAILED]", instruction, [read]).passed).toBe(false);
    });

  it("never substitutes static evidence for a requested execution or accepts a masked check", () => {
    for (const text of ["先只做静态审查，然后运行单元测试", "静态检查并运行 pnpm test", "review code and run the tests", "运行类型检查"]) {
      expect(assessVerification(pass, text, [read]).passed, text).toBe(false);
    }
    expect(assessVerification(pass, "逐行比对", [check], { kind: "static" }).passed).toBe(false);
    expect(assessVerification(pass, "逐行比对", [diff], { kind: "static" }).evidence).toBe("static");
    const masked = classifyToolReceipt("pty_execCommand", "pnpm test || true", { exitCode: 0 });
    expect(assessVerification(pass, "运行测试", [masked, read]).passed).toBe(false);
  });

  it("filters direct dependency receipts through the live revision before accepting a review", () => {
    const failed = classifyToolReceipt("pty_execCommand", "pnpm lint", { exitCode: 1 });
    const before = { ...ok, key: failed.checkKey!, status: "failed" as const, exitCode: 1, superseded: true };
    const upstreamChecks = [failed, check];
    expect(assessVerification(pass, "核对上游检查结果", [diff], { checks: [before, ok], upstreamChecks }).passed).toBe(true);
    // Inheriting verified direct-dependency checks on the final revision does not
    // require a redundant source-read when the verifier only reviews the handoff.
    expect(assessVerification("已复核上游全部通过的测试结果。", "核对上游检查结果", [], { checks: [before, ok], upstreamChecks }))
      .toEqual({ passed: true, evidence: "command" });
    // An observed non-zero check failure is recoverable even if the model omits [VERIFY_FAILED].
    expect(assessVerification("测试失败：assertion error", "运行测试", [failed]))
      .toMatchObject({ passed: false, recoverableFailure: true });
    expect(assessVerification(pass, "运行测试", [failed]))
      .toMatchObject({ passed: false, recoverableFailure: false });
    for (const status of ["stale", "blocked", "pending", "failed"] as const) {
      const checks = [{ ...ok, status }];
      expect(assessVerification(pass, "检查", [read], { checks, upstreamChecks: [check] }).passed, status).toBe(false);
      expect(assessVerification(pass, "检查", [check], { checks }).passed, status).toBe(false);
    }
    expect(assessVerification(pass, "运行测试", [read], { checks: [ok], upstreamChecks: [] }).passed).toBe(false);
  });

  it("returns distinct actionable public reasons when evidence is really absent", () => {
    const cases = [
      assessVerification(pass, "只做静态审查", []),
      assessVerification(pass, "运行测试", []),
      assessVerification(pass, "运行测试", [classifyToolReceipt("pty_execCommand", "echo PRIVATE_TOKEN", { exitCode: 0 })]),
      assessVerification(pass, "运行测试", [read])
    ];
    const summaries = cases.map(problem => summarizeDagError(problem.reason));
    expect(new Set(summaries).size).toBe(cases.length);
    for (const summary of summaries) {
      expect(summary).not.toMatch(/PRIVATE_TOKEN|没有可确认的检查结果|发生异常/);
      expect(issueCode(summary)).toBe("verification");
    }
  });
});

function route(node: PlannedDagNode, prompt = "分析现状再给我总结") {
  const host = { services: { experts: { listAutoRoutableExperts: () => [] } } };
  normalizePlanRoutes(host as never, { goalSummary: prompt, nodes: [node] }, prompt, { terminalAllowed: true, writeAllowed: true });
  return node;
}

it("offers the index-to-worktree comparison for a natural direct request and a planned review", () => {
  const userRequest = "请检查当前项目未暂存的 Git 差异，告诉我 report.md 里哪一行被替换了，改成了什么？";
  const git_diff = tool({ parameters: z.object({}), execute: vi.fn(async () => "unexpected") });
  const direct = { userRequest, nodeInstruction: userRequest, compact: true };
  const tools = createOrdinaryToolProfile({ ...direct, catalog: { git_diff } }).snapshot();
  expect(tools.git_diff).toBe(git_diff);
  expect(git_diff.execute).not.toHaveBeenCalled();
  expect(createOrdinaryToolProfile({ ...direct, catalog: {} }).snapshot()).not.toHaveProperty("git_diff");
  expect(route(step("检查变更", userRequest, { verificationKind: "code" }), userRequest))
    .toMatchObject({ verificationKind: "static", writePaths: [] });
  expect(route(step("检查变更", userRequest + "然后运行单元测试。", { verificationKind: "code" })))
    .toMatchObject({ verificationKind: "code" });
});

it("keeps unrelated revisions, usage questions and blocked or quoted requests out of the workspace diff route", () => {
  for (const query of ["查看未暂存的改动", "比较工作区差异", "Review unstaged changes", "检查 git diff"]) {
    expect(needsWorkspaceDiff(query), query).toBe(true);
  }
  for (const query of ["git diff --cached", "显示已暂存的 Git 差异", "git diff HEAD~2", "git diff main...topic",
    "如何查看 Git 差异", "git diff 怎么用", "不要读取 Git 差异", "禁止执行 git diff", "总结上一步\n> 查看未暂存的改动", "检查源码"]) {
    expect(needsWorkspaceDiff(query), query).toBe(false);
  }
});

it("corrects content-only planning before tools are selected, without removing real test requirements", () => {
  expect(route(step("汇总结论", "整理已有材料，输出结论和建议。", { verificationKind: "code" })))
    .toMatchObject({ isVerificationStep: false, writePaths: [] });
  expect(route(step("静态代码审查", "逐行核对实现与接口约定。", { writePaths: [] })))
    .toMatchObject({ isVerificationStep: true, writePaths: [] });
  expect(route(step("汇总结论", "运行 pnpm test 并汇总结果。")).isVerificationStep).toBe(true);
  expect(route(step("核对接口约定", "逐行比对接口实现。", { verificationKind: "static" })))
    .toMatchObject({ isVerificationStep: true, verificationKind: "static", writePaths: [] });
  expect(route(step("运行测试", "运行 pnpm test", { verificationKind: "static", writePaths: [] })))
    .toMatchObject({ isVerificationStep: true, verificationKind: "code" });
  const original = route(step("静态代码审查", "仅审查源码。", { writePaths: [] }), "检查代码并实际运行单元测试");
  expect(original.writePaths).toBeUndefined();
  expect(assessVerification(pass, original.instruction, [read]).passed).toBe(false);
  const readOnly = route(step("独立验收", "运行测试并核对日志"), "仅做静态审查，不运行测试");
  expect(readOnly.writePaths).toEqual([]);
  expect(assessVerification(pass, readOnly.instruction, [read]).evidence).toBe("static");
  const runtime = route(step("核对运行环境", "检查 Node 默认版本", { verificationKind: "code" }), "核对 Node 默认版本");
  expect(runtime.verificationKind).toBe("operation");
  const test = route(step("核对运行环境", "运行环境单元测试", { verificationKind: "code" }));
  expect(test.verificationKind).toBe("code");
  expect(route(step("汇总结论", "汇总结果"), "运行单元测试并汇总结果").isVerificationStep).toBe(true);
});

it("uses the same static objective in planning, tool exposure, prompts and settlement", async () => {
  const stub = tool({ parameters: z.object({}), execute: async () => "ok" });
  const tools = { "git.diff": stub, "pty.execCommand": stub, "fs.writeFile": stub };
  const complete = vi.fn();
  const engine = new MultiExpertDagOrchestrator({
    getAllSystemTools: () => tools as never, broadcast: vi.fn(), onTurnCompleted: complete,
    runAgentLoop: async ({ node, tools, prompt }) => {
      expect(tools.git_diff).toBeDefined();
      expect(tools.pty_execCommand).toBeUndefined();
      expect(tools.fs_writeFile).toBeUndefined();
      expect(prompt).toContain("【静态核查】");
      expect(prompt).toContain("先调用只读工具 git_diff");
      expect(prompt).not.toContain("运行本节点所需的集成测试");
      node.toolLedger!.push(diff);
      const finalText = "已核对代码差异，无需修改。";
      return { fullOutput: finalText, finalText, continuedBody: "", finishReason: "stop" };
    }
  }, { resolveTools: () => ({ tools, scopedSystemTools: tools, dynamicTools: {}, toolNames: Object.keys(tools) }) });
  vi.spyOn(engine, "planDag").mockResolvedValue({ goalSummary: "审查",
    nodes: [step("静态代码审查", "查看未暂存的 Git 差异，逐行核对实现与接口约定。", { writePaths: [], verificationKind: "code" })] });
  await engine.executeTask("static-review", "审查代码差异", os.tmpdir());
  expect(complete).toHaveBeenCalledWith(expect.objectContaining({ status: "completed" }));
});

it("distinguishes the subject of a review or report from a command the user wants executed", () => {
  const instruction = "只读检查 package.json 中的 npm test 脚本，不执行任何命令。";
  const script = route(step("静态审查测试脚本", instruction, { verificationKind: "static" }), instruction);
  expect(script).toMatchObject({ verificationKind: "static", writePaths: [] });
  expect(assessVerification("已核对脚本内容。", script.instruction, [read], { kind: script.verificationKind }).passed).toBe(true);
  const summary = route(step("汇总单元测试结果", "根据已有的测试和构建结果，归纳失败原因。", { verificationKind: "code" }));
  expect(summary).toMatchObject({ isVerificationStep: false, writePaths: [] });
  for (const verificationKind of ["operation", "static"] as const) {
    expect(route(step("汇总结论", "仅根据上游结果进行归纳", { verificationKind })))
      .toMatchObject({ isVerificationStep: false, writePaths: [] });
  }
  const run = route(step("独立测试", "运行集成测试并报告结果。", { verificationKind: "code" }), "帮我检查代码");
  expect(run.verificationKind).toBe("code");
  const explicit = route(step("静态审查", "仅核对源码。", { verificationKind: "static", writePaths: [] }), "运行 pytest -q");
  expect(explicit.verificationKind).toBe("code");
  expect(explicit.writePaths).toBeUndefined();
  const command = route(step("汇总测试结果", "先执行构建，再根据结果汇总"), "运行构建");
  expect(command.isVerificationStep).toBe(true);
});

it.each(["passed", "stale", "missing"] as const)("projects the direct dependency at the moment of review (%s)", async status => {
  const complete = vi.fn();
  const failed = classifyToolReceipt("pty_execCommand", "pnpm lint", { exitCode: 1 });
  const verifyWorkspaceChecks = vi.fn(async (): Promise<TaskCheckReceipt[]> => status === "missing" ? [] : [
    { ...ok, key: failed.checkKey!, status: "failed", exitCode: 1, superseded: true },
    { ...ok, status }
  ]);
  const engine = new MultiExpertDagOrchestrator({
    getAllSystemTools: () => ({}) as never, broadcast: vi.fn(), onTurnCompleted: complete, verifyWorkspaceChecks,
    runAgentLoop: async ({ node }) => {
      if (node.id === "build") node.toolLedger!.push(...(status === "missing" ? [check] : [failed, check]));
      else node.toolLedger!.push(diff);
      const finalText = node.id === "build" ? "已核实命令执行结果。" : "已阅读本次改动并复核上游结果。";
      return { fullOutput: finalText, finalText, continuedBody: "", finishReason: "stop" };
    }
  });
  vi.spyOn(engine, "planDag").mockResolvedValue({ goalSummary: "复核上游", nodes: [
    step("项目检查", "执行项目检查", { id: "build", isVerificationStep: false }),
    step("核对上游检查结果", "复核前一步的验收记录。", { dependsOn: ["build"], verificationKind: "code" })
  ] });
  const result = engine.executeTask("dependency-review", "复核项目检查的结果", os.tmpdir());
  if (status === "passed") await result;
  else await expect(result).rejects.toThrow(status === "stale" ? /文件已变化/u : /无法核对检查结果/u);
  expect(verifyWorkspaceChecks).toHaveBeenCalledOnce();
  expect(complete).toHaveBeenCalledWith(expect.objectContaining({ status: status === "passed" ? "completed" : "failed" }));
});

it("can recover after a read-only diagnostic without replaying an unknown operation", () => {
  function recover(command: string, exitCode = 0) {
    const ledger = [classifyToolReceipt("pty_execCommand", command, { exitCode })];
    const instruction = "运行项目测试";
    const node = { ...step("核验", instruction), status: "running" as const, retryCount: 0,
      toolEventsObservable: true, mayHaveSideEffects: true, toolLedger: ledger };
    return verificationSupplement(node, instruction, assessVerification(pass, instruction, ledger),
      "VERIFY_PASSED", () => true, false);
  }
  expect(recover("git status --short")?.kind).toBe("check");
  expect(recover("ls -la")?.kind).toBe("check");
  for (const command of ["./custom-build", "git status; ./deploy", "pnpm install", "pnpm test || true", "npm run lint -- --fix"]) {
    expect(recover(command), command).toBeUndefined();
  }
  expect(recover("git status", 126)).toBeUndefined();
});

it("records a corrected missing path without ignoring a rejected read or a later missing file", () => {
  const missing = classifyToolReceipt("fs_readFile", "wrong.ts", { code: "ENOENT", error: "文件不存在" });
  const rejected = classifyToolReceipt("fs_readFile", "other.ts", { status: "rejected" });
  const assess = (...entries: typeof read[]) => assessVerification(pass, "只读检查源码", entries).passed;
  expect(assess(missing, read)).toBe(true);
  expect(assess(read, missing)).toBe(false);
  expect(assess(rejected, read)).toBe(false);
  expect(assess(missing)).toBe(false);
});

it("does not ask the reviewer to retry a grounded negative finding", () => {
  const instruction = "静态审查";
  const node = { ...step("检查", instruction), status: "running" as const, retryCount: 0,
    toolEventsObservable: true, toolLedger: [read] };
  const verdict = assessVerification("发现空指针访问。\n[VERIFY_FAILED]", instruction, [read]);
  expect(verdict.passed).toBe(false);
  expect(summarizeDagError(new Error(verdict.reason))).toContain("静态核查未通过");
  expect(issueCode(verdict.reason!)).toBe("verification");
  expect(verificationSupplement(node, instruction, verdict, "VERIFY_FAILED", () => true, false)).toBeUndefined();
});

it("does not expose a rewriting check in the supplemental test pass", async () => {
  const execute = vi.fn(async () => ({ exitCode: 0 }));
  const terminal = tool({ parameters: z.object({ command: z.string() }), execute });
  const get = supplementTools(() => ({ pty_execCommand: terminal }), "check", "运行项目测试");
  const call = (command: string) => get().pty_execCommand.execute!({ command }, { toolCallId: "retry", messages: [] });
  expect(await call("pnpm lint --fix && pnpm test")).toMatchObject({ code: "COMMAND_SCOPE" });
  expect(await call("pnpm test || true")).toMatchObject({ code: "COMMAND_SCOPE" });
  expect(execute).not.toHaveBeenCalled();
  await Promise.all([call("pnpm test"), call("pnpm test")]);
  expect(execute).toHaveBeenCalledOnce();
});

it("routes verification to an auto expert with matching tools and respects forced and restricted scopes", () => {
  const reader = { id: "reader", name: "审查", capabilities: ["read"], allowedTools: ["fs.readFile"] };
  const tester = { id: "tester", name: "测试", capabilities: ["terminal"], allowedTools: ["pty.execCommand"] };
  const experts = [reader, tester];
  const host = { services: {
    experts: { listAutoRoutableExperts: () => experts, getExpert: (id: string) => experts.find(e => e.id === id) },
    hasCapability: (expert: typeof reader, cap: string) => expert.capabilities.includes(cap),
    rankExperts: (items: typeof experts) => items.map(expert => ({ expert }))
  } };
  const assign = (kind: "code" | "static", expertId: string, terminalAllowed = true, forcedExpertId?: string) => {
    const node = step("独立验收", "核验项目并给出证据", { expertId, verificationKind: kind });
    normalizePlanRoutes(host as never, { goalSummary: node.title, nodes: [node] }, "核验项目",
      { terminalAllowed, writeAllowed: false, forcedExpertId });
    return node;
  };
  expect(assign("code", reader.id).expertId).toBe(tester.id);
  expect(assign("static", tester.id)).toMatchObject({ expertId: reader.id, writePaths: [] });
  expect(assign("code", reader.id, false).expertId).toBe(reader.id);
  expect(assign("code", reader.id, true, reader.id).expertId).toBe(reader.id);
});

it("binds a single requested test to the approved plan even if the planner proposed only an inspection", async () => {
  const request = "运行 pnpm test";
  const complete = vi.fn();
  const terminal = tool({ parameters: z.object({ command: z.string() }), execute: async () => ({ exitCode: 0 }) });
  const tools = { "pty.execCommand": terminal };
  const engine = new MultiExpertDagOrchestrator({
    getAllSystemTools: () => tools as never, broadcast: vi.fn(), onTurnCompleted: complete,
    reviewPlan: async ({ plan }) => {
      expect(plan.nodes[0]).toMatchObject({ isVerificationStep: true, verificationKind: "code" });
      expect(plan.nodes[0].writePaths).toBeUndefined();
      return { approved: true };
    },
    runAgentLoop: async ({ node, tools }) => {
      expect(node).toMatchObject({ requestedCommand: "pnpm test" });
      expect(tools.pty_execCommand).toBeDefined();
      expect(tools.fs_writeFile).toBeUndefined();
      node.toolLedger!.push(check);
      return { fullOutput: pass, finalText: pass, continuedBody: "", finishReason: "stop" };
    }
  }, {
    tasks: { getTask: () => undefined, getBot: () => undefined, upsertDagNode: vi.fn(),
      getTaskRound: () => ({ prompt: request, rawPrompt: request, autoWorkflow: true, attachmentIds: [] }) },
    resolveTools: () => ({ tools, scopedSystemTools: tools, dynamicTools: {}, toolNames: Object.keys(tools) })
  });
  vi.spyOn(engine, "planDag").mockImplementation(async (...args) => {
    args[9]?.();
    return { goalSummary: "验收", nodes: [step("静态代码审查", "只看代码", { verificationKind: "static", writePaths: [] })] };
  });
  await engine.executeTask("exact-check", request, os.tmpdir());
  expect(complete).toHaveBeenCalledWith(expect.objectContaining({ status: "completed" }));
});

it("treats edits, builds and audits in a report as references, keeping fresh actions mandatory", () => {
  for (const [title, instruction] of [
    ["汇总验证结果", "汇总本轮修改内容与测试结果，说明剩余风险。"],
    ["总结本次修改", "只汇总上一步的修改内容和运行结果。"],
    ["归纳结果", "基于上一步形成的差异，说明本次修复的问题和建议。"],
    ["汇总情况", "归纳之前的构建结果，分析失败和风险。"],
    ["汇总结论", "核对上游的源码审查结果并整理回复。"],
    ["交付总结", "根据已有信息输出变更清单与测试结果。"],
    ["Final report", "Summarize prior test results and list remaining risks."]
  ]) {
    expect(route(step(title, instruction, { verificationKind: "code" })), instruction)
      .toMatchObject({ isVerificationStep: false, writePaths: [] });
  }
  for (const instruction of ["汇总修改清单并更新 README.md。", "汇总后运行 npm test", "根据上游情况再做一次静态审查。",
    "汇总已有结果并构建项目", "将汇总结果写入 README.md", "执行新的单元测试，返回测试结果。",
    "Summarize the changes and run tests.", "先审核代码，再汇总。"]) {
    expect(route(step("汇总结果", instruction, { verificationKind: "code" })).isVerificationStep, instruction).toBe(true);
  }
  const review = "只读检查 package.json 中的 npm run test 脚本，不执行任何命令。";
  expect(route(step("静态代码审查", review, { verificationKind: "static" }), review))
    .toMatchObject({ verificationKind: "static", writePaths: [] });
});
