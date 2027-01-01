import { tool } from "ai";
import { z } from "zod";
import { expect, it, vi } from "vitest";
import { sessionProbeStep, standaloneNodeProbe } from "../../intent/terminal-request.js";
import { assessVerification, classifyToolReceipt, extractVerificationMarker, type ToolLedgerEntry } from "../dependency-handoff.js";
import { independentVersionQuery, operationProblems } from "../operation-evidence.js";
import type { RuntimeDagNode } from "./contracts.js";
import type { PreparedWorkflow } from "./prepare.js";
import { checkAfterFileRetry } from "./delivery.js";
import { requestLocalSetup } from "./outcome-report.js";
import { measuredNodeVersion, observedSessionSetup, pendingNvmSetup, supplementTools, verificationSupplement } from "./verification-recovery.js";

const target = "在全新 shell 中验证默认 Node 版本 v24.14.0";
const cmd = "zsh -lic 'node -v'";

it("retains a requested document review after a file-only recovery without repeating a command", () => {
  const name = "plans/investigation.md";
  const writer: RuntimeDagNode = { id: "writer", expertId: "general-assistant", title:"补齐报告", instruction:"",
    status: "completed", retryCount: 0, dependsOn: [], deliveryOnly: true, isVerificationStep: false, writePaths: [name],
    toolLedger: [classifyToolReceipt("fs_writeFile", name, { status: "applied" })] };
  const testReview = (end: string, opts: Partial<PreparedWorkflow> = {}) => checkAfterFileRetry({
    roundRecord: { rawPrompt: "新增 " + name + " 排查报告，" + end }, explicitEdit: true,
    turn: { policy: { limits: {} } }, allSystemTools: { "pty.execCommand": {} }, nid: (id: string) => id,
    ...opts
  } as PreparedWorkflow, [writer]);
  expect(testReview("检查格式并交付。")).toMatchObject({ isVerificationStep: true, writePaths: [], dependsOn: ["writer"] });
  expect(testReview("运行 pnpm format:check")).toMatchObject({ requestedCommand: "pnpm format:check" });
  for (const end of ["仅交付", "不要运行 pnpm format:check", "运行 pnpm publish", "运行 pnpm lint --fix",
    "运行 pnpm format:check && pnpm test", "示例，运行 pnpm test", "运行 pnpm test\n终端输出"]) {
    expect(testReview(end), end).toBeUndefined();
  }
  expect(testReview("运行 pnpm test", { coordinatedStep: true })).toBeUndefined();
  writer.toolLedger!.push(classifyToolReceipt("fs_readFile", name, {content: "# Reviewed"}));
  expect(testReview("检查格式并交付。")).toBeUndefined();
  writer.toolLedger!.push(classifyToolReceipt("pty_execCommand", "pnpm test", { exitCode: 0 }));
  expect(testReview("运行 pnpm test")).toBeUndefined();
});
const run = (command: string, output = "", exitCode = 0) =>
  classifyToolReceipt("pty_execCommand", command, { output, exitCode });
const verify = (ledger: ToolLedgerEntry[], opts: Partial<RuntimeDagNode> = {}, instruction = target): RuntimeDagNode => ({
  id: "check", title: instruction, instruction, expertId: "general-assistant", dependsOn: [],
  isVerificationStep: true, status: "running", retryCount: 0, verificationKind: "operation",
  toolEventsObservable: true, toolLedger: ledger, ...opts
});
function supplement(node: RuntimeDagNode, output = "[VERIFY_FAILED]", edited = false) {
  const verdict = assessVerification(output, node.instruction, node.toolLedger ?? [], { kind: node.verificationKind });
  return verificationSupplement(node, node.instruction, verdict, extractVerificationMarker(output), () => true, edited);
}
const pass = (instruction: string, entry: ToolLedgerEntry) =>
  assessVerification("[VERIFY_PASSED]", instruction, [entry], { kind: "operation" });

it("permits one unresolved nvm lookup only before the independent check, without overrides", () => {
  const setter = "nvm alias default 24";
  const miss = classifyToolReceipt("pty_execCommand", setter, { exitCode: 127, shellRetry: true });
  const initial = verify([miss], { id: "set", requestedCommand: setter, sessionCheckId: "check" });
  const probe = verify([], { status: "pending", dependsOn: ["set"], nodeProbe: target });
  const pending = (patch: Partial<RuntimeDagNode> = {}, edited = false) =>
    pendingNvmSetup({ ...initial, ...patch }, new Map([["set", initial], ["check", probe]]), edited);
  expect(pending()).toBe(true);
  expect(pending({}, true)).toBe(false);
  for (const patch of [{ steered: true }, { inspectOnly: true }, { pendingEffects: new Set(["tool"]) },
    { requestedCommand: "nvm install 24" }, { requestedCommand: "nvm alias default 24 && echo done" },
    { toolLedger: [miss, run(setter)] }, { toolLedger: [run(setter, "", 127)] },
    { toolLedger: [run(setter, "", 126)] }, { toolLedger: [run(setter, "", 1)] }]) {
    expect(pending(patch)).toBe(false);
  }
  probe.skippedByUser = true;
  expect(pending()).toBe(false);
});

it("distinguishes an observed setter from a version assertion and requires a pending dependent probe", () => {
  const setter = "./configure.sh";
  const ok = run(setter, "configured");
  const setup = verify([ok], { id: "set", requestedCommand: setter, sessionCheckId: "check" }, "执行 " + setter);
  const check = verify([], { status: "pending", dependsOn: ["set"], sessionSetter: setter });
  const observed = (patch: Partial<RuntimeDagNode> = {}, probe: Partial<RuntimeDagNode> = {}, edited = false) => {
    const step = { ...setup, ...patch };
    return observedSessionSetup(step, new Map([["set", step], ["check", { ...check, ...probe }]]), edited);
  };
  expect(observed()).toBe(true);
  expect(observed({ toolLedger: [classifyToolReceipt("fs_readFile", setter, { content: "echo 24" }), ok] })).toBe(true);
  expect(observed({ sessionCheckId: undefined })).toBe(false);
  expect(observed({ steered: true })).toBe(false);
  expect(observed({}, {}, true)).toBe(false);
  expect(observed({ pendingEffects: new Set(["missing"]) })).toBe(false);
  for (const ledger of [[], [run("other")], [run(setter, "failed", 1)], [run(setter, "HTTP 401", 9)],
    [classifyToolReceipt("pty_execCommand", setter, { status: "rejected" })],
    [classifyToolReceipt("pty_execCommand", setter, { status: "running", jobId: "job" })],
    [run("other", "", 7), ok], [classifyToolReceipt("fs_writeFile", "a", { status: "applied" }), ok]]) {
    expect(observed({ toolLedger: ledger })).toBe(false);
  }
  for (const patch of [{ skippedByUser: true }, { dependsOn: [] }, { instruction: "汇总" },
    { sessionSetter: "./other.sh" }, { isVerificationStep: false }]) expect(observed({}, patch)).toBe(false);
  expect(assessVerification("[VERIFY_FAILED]", "执行 " + setter, [ok], { kind: "operation" }).passed).toBe(false);
});

it("binds Node to the requested shell and actual binary, including colored version output", () => {
  for (const text of [target, "在全新 shell 中验证默认 Node 版本，确认是 v24.14.0。",
    "全新 shell 验证默认 Node 版本", "新终端确认 Node.js 默认版本", "verify Node version in a fresh shell"]) {
    expect(sessionProbeStep(text), text).toBe(true);
    expect(standaloneNodeProbe(text), text).toBe(true);
    expect(pass(text, run(cmd, "\x1b[32mv24.14.0\x1b[0m\n")).passed).toBe(true);
  }
  for (const query of ["npm -v", "zsh -lic 'pnpm --version'", "nvm alias default 24", "PATH=/tmp node -v",
    "zsh -lic 'node -v; echo v24.14.0'", "node -v || true"]) {
    expect(independentVersionQuery(query, target), query).toBe(false);
    expect(pass(target, run(query, "v24.14.0")).passed).toBe(false);
  }
  expect(pass(target, run(cmd, "v22.2.0\ndefault -> v24.14.0")).reason).toBe(operationProblems.mismatch);
  expect(pass("新终端验证 Node 版本", run("node -v", "v24.14.0")).passed).toBe(false);
  expect(pass("新的非交互登录 shell 验证 Node 版本", run(cmd, "v24.14.0")).passed).toBe(false);
  expect(sessionProbeStep(target + "，然后执行 pnpm test")).toBe(false);
  for (const text of [target + "并安装依赖", target + "，再验证另一个项目", "说明如何" + target]) {
    expect(standaloneNodeProbe(text)).toBe(false);
  }
});

it("only uses a measured Node version for a single matching question and clean receipt", () => {
  const check = (ledger: ToolLedgerEntry[], prompt = target, patch: Partial<RuntimeDagNode> = {}) =>
    measuredNodeVersion(verify(ledger, { nodeProbe: target, ...patch }), prompt, false);
  const actual = run(cmd, "v24.14.0\n");
  expect(check([actual])).toBe("v24.14.0");
  expect(check([actual], "在全新 shell 中验证默认 Node 版本")).toBe("v24.14.0");
  expect(check([actual], "执行 nvm alias default 24，使新终端默认使用 v24.14.0")).toBe("v24.14.0");
  expect(check([actual], target + "，再执行项目测试")).toBeUndefined();
  expect(check([actual], target, { steered: true })).toBeUndefined();
  expect(check([actual], target, { nodeProbe: "非交互登录 shell 中检查 Node 版本" })).toBeUndefined();
  for (const receipts of [[run(cmd, "v22.2.0")], [run(cmd, "v24.14.0\nv22.2.0")],
    [run("echo v24.14.0", "v24.14.0")], [run(cmd, "v24.14.0", 1)], [run("test", "", 1), actual],
    [run("node -v", "v24.14.0")], [run("pnpm -v", "v24.14.0")], [JSON.parse(JSON.stringify(actual))]]) {
    expect(check(receipts, target, { nodeProbe: "在新终端核对 Node 版本" })).toBeUndefined();
  }
});

it("supplements a missing probe, then re-evaluates only the observed result", () => {
  expect(supplement(verify([]))?.kind).toBe("version");
  expect(supplement(verify([run(cmd, "v24.14.0")]))?.kind).toBe("report");
  expect(supplement(verify([run(cmd, "v22.2.0")]))).toBeUndefined();
  expect(supplement(verify([run("pnpm test")], { verificationKind: "code" }, "运行项目测试"), "通过")).toBeUndefined();
  expect(supplement(verify([], { verificationKind: "code" }, "运行项目测试"))?.kind).toBe("check");
  expect(supplement(verify([], { requestedCommand: "./apply" }, "执行 ./apply"))?.kind).toBe("invocation");
  expect(supplement(verify([run("pnpm test", "", 1)], { verificationKind: "code" }, "运行项目测试"))).toBeUndefined();
});

it("recovers a discarded shell guess only for the bound configuration script", () => {
  const criteria = "在新终端核对默认版本 v24.14.0";
  const scoped = { sessionSetter: "./configure.sh" };
  const rejected = (code: string) => classifyToolReceipt("pty.execCommand", "zsh --version",
    { status: "rejected", code, exitCode: -1 });
  const outside = rejected("COMMAND_SCOPE");
  expect(supplement(verify([outside], scoped, criteria))).toMatchObject({ kind: "version" });
  expect(supplement(verify([], scoped, criteria))?.hint).toContain("./configure.sh");
  expect(supplement(verify([outside], {}, criteria))).toBeUndefined();
  expect(supplement(verify([rejected("USER_REJECTED")], scoped, criteria))).toBeUndefined();
  expect(supplement(verify([run("tool -v", "v22.0.0")], scoped, criteria))).toBeUndefined();
  expect(supplement(verify([run("tool -v", "", 1)], scoped, criteria))).toBeUndefined();
  for (const command of ["./configure.sh --version", "zsh -lic './configure.sh -v'", "bash --version"]) {
    expect(independentVersionQuery(command, criteria, scoped.sessionSetter)).toBe(false);
  }
  expect(independentVersionQuery("zsh -lic 'node -v'", criteria, scoped.sessionSetter)).toBe(true);
  expect(independentVersionQuery("node -v", criteria, scoped.sessionSetter)).toBe(false);
});

it("never retries rejected, failed, mutated, steered, edited or unobservable operations", () => {
  const rejected = classifyToolReceipt("pty.execCommand", cmd, { status: "rejected", exitCode: -1 });
  const pending = classifyToolReceipt("pty.execCommand", cmd, { status: "running", jobId: "live" });
  for (const node of [verify([rejected]), verify([pending]), verify([run(cmd, "missing", 127)]),
    verify([], { steered: true }), verify([], { requestedUserInput: true }), verify([], { inspectOnly: true }),
    verify([], { pendingEffects: new Set(["lost"]) }), verify([], { mayHaveSideEffects: true }),
    verify([], { toolEventsObservable: false }), verify([run("pnpm install", "HTTP 401", 1)])]) {
    expect(supplement(node)).toBeUndefined();
  }
  expect(supplement(verify([]), "[VERIFY_FAILED]", true)).toBeUndefined();
});

it("limits a supplemental report to questions and a version check to one independent probe", async () => {
  const execute = vi.fn(async () => ({ exitCode: 0 }));
  const entry = tool({ parameters: z.object({ command: z.string() }), execute });
  let allowed = true;
  const get = (): Record<string, typeof entry> => allowed
    ? { pty_execCommand: entry, fs_writeFile: entry, user_ask: entry, agent_create: entry, mcp_send: entry } : {};
  const report = supplementTools(get, "report", target);
  expect(Object.keys(report())).toEqual(["user_ask"]);
  const probe = supplementTools(get, "version", target);
  const call = (command: string) => probe().pty_execCommand.execute!({ command }, { toolCallId: "1", messages: [] });
  expect(await call("nvm alias default 24")).toMatchObject({ code: "COMMAND_SCOPE" });
  await Promise.all([call(cmd), call(cmd)]);
  expect(execute).toHaveBeenCalledOnce();
  allowed = false;
  expect(probe()).toEqual({});
  expect(report()).toEqual({});
});

it("recognizes registry authentication even if another probe finished later, without logging tokens", () => {
  const failure = run("pnpm install", "ERR_PNPM_FETCH_401 No authorization header was set PRIVATE_TOKEN", 1);
  const node = verify([failure, run("node -v", "v24.14.0")]);
  requestLocalSetup(node);
  expect(node.waitingForSetup).toBe(true);
  expect(node.askedQuestionsText).toMatch(/HTTP 401.*认证头/);
  expect(JSON.stringify(node.inputSections)).not.toContain("PRIVATE_TOKEN");
  const fixed = verify([failure, run("pnpm install")]);
  requestLocalSetup(fixed);
  expect(fixed.requestedUserInput).toBeUndefined();
  const retry = verify([failure, run("pnpm install 2>&1")], { requestedCommand: "pnpm install" });
  requestLocalSetup(retry);
  expect(retry.requestedUserInput).toBeUndefined();
});

it("does not substitute a different passing command or an upstream check for an explicit request", () => {
  const runExact = (entries: ToolLedgerEntry[]) =>
    assessVerification("已运行\n[VERIFY_PASSED]", "运行 npm test", entries, {
      kind: "code", requestedCommand: "npm test", upstreamChecks: [run("npm test")]
    });
  expect(runExact([run("pnpm typecheck")]).passed).toBe(false);
  expect(runExact([]).passed).toBe(false);
  expect(runExact([run("npm test || true")]).passed).toBe(false);
  expect(runExact([run("npm test")])).toMatchObject({ passed: true, evidence: "command" });
  expect(runExact([run("zsh -lic 'npm test'")]).passed).toBe(true);
  expect(runExact([run("npm test", "error", 7)])).toMatchObject({ passed: false });
});

it("delivers an explicitly requested authentication diagnosis only for a confirmed and bound failure", async () => {
  const { confirmedAuthReport, diagnosticProbe } = await import("./outcome-report.js");
  const prompt = "检查当前项目并运行 ./probe.sh 核验服务状态或认证阻塞事实，汇总诊断结论与本机处理步骤。";
  const probe = verify([], {}, "运行 ./probe.sh 核验安装结果或阻塞事实");
  const report = verify([], { id: "report", title: "汇总诊断结论与用户动作清单并交付", dependsOn: [probe.id] }, "分析前置执行结果并给出下一步");
  const bound = new Map([[probe.id, "./probe.sh"]]);
  expect(diagnosticProbe(prompt, [probe,report], bound)).toEqual({ probe, reports:[report] });
  const summary = verify([], { id:"summary", title:"生成服务诊断与本地处理建议汇总", dependsOn:[report.id] },
    "综合上面两步，生成一份诊断结论和具体操作建议（如手动执行服务命令、检查环境变量、重启服务等）。");
  expect(diagnosticProbe(prompt, [probe, report, summary], bound)).toEqual({ probe, reports:[report, summary] });
  expect(diagnosticProbe(prompt, [probe, { ...report, instruction:"汇总服务状态（运行/阻塞）及建议的本机处理步骤（如检查环境变量、重启服务）。" }], bound)).toBeDefined();
  const intervention = { ...report, title: "分析 probe.sh 输出结果并生成诊断结论",
    instruction: "结论需明确是否需要用户在本机进行干预（如重新配置环境、重启服务、检查网络等）" };
  expect(diagnosticProbe(prompt, [probe, intervention], bound)).toBeDefined();
  expect(diagnosticProbe(prompt + "然后重启服务。", [probe, intervention], bound)).toBeUndefined();
  for (const suffix of ["。重启服务。", "。再运行 ./other.sh", "。保存 report.md"]) {
    expect(diagnosticProbe(prompt, [probe, { ...intervention, instruction: intervention.instruction + suffix }], bound)).toBeUndefined();
  }
  expect(diagnosticProbe(prompt, [probe, report, { ...summary, dependsOn: [] }], bound)).toBeUndefined();
  expect(diagnosticProbe(prompt, [probe, report, { ...summary, instruction:"执行 npm test" }], bound)).toBeUndefined();
  expect(diagnosticProbe(prompt, [probe, report, { ...summary, instruction:"生成 report.md" }], bound)).toBeUndefined();
  expect(diagnosticProbe(prompt + " 再运行 ./another.sh", [probe, report], bound)).toBeUndefined();
  expect(diagnosticProbe("运行 ./probe.sh", [probe], bound)).toBeUndefined();
  expect(diagnosticProbe(prompt+"并修复权限问题", [probe,report], bound)).toBeUndefined();
  expect(diagnosticProbe(prompt, [probe, { ...report, writePaths: ["fix.sh"] }], bound)).toBeUndefined();
  expect(diagnosticProbe(prompt, [probe, { ...report, instruction: "执行提交命令" }], bound)).toBeUndefined();
  const fail = run("./probe.sh", "HTTP 401 Unauthorized, missing authorization header private-key", 9);
  const node = verify([fail], {diagnoseAuth:true, requestedCommand:"./probe.sh"});
  expect(confirmedAuthReport(node)).toContain("401");
  expect(confirmedAuthReport(node)).not.toContain("private-key");
  expect(confirmedAuthReport({ ...node, requestedCommand: "./other.sh" })).toBeUndefined();
  expect(confirmedAuthReport({ ...node, toolLedger: [run("./probe.sh", "HTTP 401", 0)] })).toBeUndefined();
  expect(confirmedAuthReport({ ...node, toolLedger: [fail, run("npm install")] })).toBeUndefined();
  expect(confirmedAuthReport({ ...node, toolLedger: [run("./probe.sh", "login", 1)] })).toBeUndefined();
});

it("requires actual evidence of an explicitly named native launch and rejects a version-only claim", () => {
  const options = { kind:"operation" as const, requestedCommand: "pnpm desktop:dev" };
  const assess = (entries:ToolLedgerEntry[])=>assessVerification("[VERIFY_PASSED]", "核验运行环境",entries,options);
  expect(assess([]).passed).toBe(false);
  expect(assess([run("cargo --version","cargo 1.90.0")]).passed).toBe(false);
  expect(assess([run("pnpm desktop:dev", "failed", 1)]).passed).toBe(false);
  expect(assess([run("pnpm desktop:dev")]).passed).toBe(true);
});
