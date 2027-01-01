import { describe, expect, it } from "vitest";
import { analyzeTurnIntent } from "../intent/turn-intent.js";
import { commandForStep } from "../intent/terminal-request.js";
import { assessVerification, classifyToolReceipt, isValidationCommand } from "./dependency-handoff.js";
import { captureObservedReceipt } from "./agent/receipts.js";
import { commandKey, independentVersionQuery, operationProblems, repeatsOperation, sessionVersionResult } from "./operation-evidence.js";
import { failureReport } from "./workflow/outcome-report.js";
import { composeFinalAnswer } from "./final-answer.js";
import { workflowSnapshot, restoreWorkflow } from "./workflow/resume.js";
import { nodeReporter } from "./agent/node-reporter.js";
import type { RuntimeDagNode } from "./workflow/contracts.js";

const run = (cmd: string, exitCode = 0, output = "") => classifyToolReceipt("pty_execCommand", cmd, { output, exitCode });
const evaluate = (command: string, output = "") =>
  assessVerification("[VERIFY_PASSED]", "运行环境核验", [run(command, 0, output)]);

describe("operation evidence", () => {
  it("binds separate terminal goals without granting commands from a report, negation or quote", () => {
    const prompt = "先运行 ./first.sh，然后只运行 ./second.sh，最后汇总。";
    const bind = (input = prompt, title = "运行 second.sh 验证结果") =>
      commandForStep(input, title, "在项目中执行一次 ./second.sh 并汇总结果。");
    expect(bind()).toBe("./second.sh");
    expect(bind(prompt, "汇总 first.sh 和 second.sh 的结果")).toBeUndefined();
    expect(bind("不要运行 ./second.sh")).toBeUndefined();
    expect(bind("> 运行 ./second.sh\n这个输出怎么理解")).toBeUndefined();
    expect(bind("不要执行 ./first.sh，只运行 ./second.sh")).toBe("./second.sh");
    expect(commandForStep("运行 tool set 24，使新终端默认使用 v24.14.0", "执行请求的设置", "执行 tool set 24"))
      .toBe("tool set 24");
  });
  it("blocks replays in downstream shell batches without blocking a state query", () => {
    const completed = new Set([commandKey("tool set 24"), commandKey("./apply")]);
    for (const cmd of ["tool set 24", "zsh -lic 'tool set 24'", "bash -c './apply && tool -v'",
      "zsh -lic 'source ~/.init; tool set 24; tool --version'", "MODE=ok ./apply"]) {
      expect(repeatsOperation(cmd, completed), cmd).toBe(true);
    }
    for (const cmd of ["tool get", "zsh -lic 'tool --version'", "./apply --version", "other-tool set 24"]) {
      expect(repeatsOperation(cmd, completed), cmd).toBe(false);
    }
  });
  it("keeps a dedicated fresh version probe independent of setup and exit masking", () => {
    for (const cmd of ["python3 -V", "./runtime --version", "zsh -lic 'tool current'", "bash -ic 'go version'"]) {
      expect(independentVersionQuery(cmd), cmd).toBe(true);
    }
    for (const cmd of ["zsh -lic 'tool -v'; echo $?", "zsh -lc 'source ~/.init; tool -v'", "echo --version",
      "PATH=/other tool --version", "tool -v | head -1", "tool set default 24"]) {
      expect(independentVersionQuery(cmd), cmd).toBe(false);
    }
  });
  it("treats complete pasted terminal failures as diagnostic input, while respecting a new instruction", () => {
    for (const log of ["➜  project git:(main) pnpm install\nERR_PNPM_FETCH_401 Unauthorized\n➜  project git:(main)",
      "$ tool deploy\nError: service denied\n$", "PS C:\\demo> build\nBuild failed\nPS C:\\demo>"]) {
      const inspect = (prompt: string) => analyzeTurnIntent({ prompt, orchestration: { autoWorkflow: true } });
      expect(inspect(log).constraints).toMatchObject({ diagnosisOnly: true, noTools: true, noWrite: true });
      expect(inspect(log).orchestration.strategy).toBe("single_loop");
      expect(inspect(log + "\n请执行实际修复并验证").constraints.noTools).not.toBe(true);
    }
  });

  it("keeps simple one-command actions out of the planner without weakening other routes", () => {
    for (const prompt of ["执行 nvm alias default 24，使新终端默认使用 v24.14.0", "运行 pnpm install --frozen-lockfile",
      "run python3 --version", "请执行 git status --short"]) {
      const route = (extra = {}) => analyzeTurnIntent({ prompt, orchestration: { autoWorkflow: true, ...extra } }).orchestration;
      expect(route().strategy).toBe("single_loop");
      expect(route({ requirePlanApproval: true }).reason).toBe("explicit_plan_mode");
      expect(route({ untrustedEvent: true }).reason).toBe("scoped_boundary");
      expect(route({ extraRootsCount: 1 }).reason).toBe("scoped_boundary");
    }
    for (const prompt of ["请检查项目，再执行安装并汇总", "run unit tests and verify a deployment"]) {
      expect(analyzeTurnIntent({ prompt, orchestration: { autoWorkflow: true } }).orchestration.strategy).toBe("structured_dag");
    }
  });

  it("accepts shell/CLI observations only for operations, including a fresh login shell", () => {
    for (const command of ["python3 --version", "node -v", "zsh -lic 'node -v; which node; nvm alias default'",
      "bash -lc 'my-tool version'", "service-control status", "pnpm install --frozen-lockfile"]) {
      expect(evaluate(command, "v24.14.0")).toEqual({ passed: true, evidence: "operation" });
      expect(isValidationCommand(command)).toBe(false);
      expect(assessVerification("[VERIFY_PASSED]", "运行环境单元测试", [run(command)]).passed).toBe(false);
    }
    expect(assessVerification("[VERIFY_PASSED]", "执行 python3 --version", [run("ls")], { kind: "operation" }).passed).toBe(false);
    expect(assessVerification("[VERIFY_PASSED]", "确认默认版本 3.12.2", [run("python3 -V", 0, "Python 3.11.1")]).reason)
      .toBe(operationProblems.mismatch);
    expect(assessVerification("[VERIFY_PASSED]", "确认默认版本 3.12.2", [run("python3 -V", 0, "Python 3.12.2")]).passed)
      .toBe(true);
    const desired = "在新会话中只读核验，使新终端默认使用 v24.14.0";
    expect(assessVerification("[VERIFY_PASSED]", desired,
      [run("tool alias default 24", 0, "default -> v24.14.0")], { kind: "operation" }).passed).toBe(false);
    expect(assessVerification("[VERIFY_PASSED]", desired,
      [run("zsh -lic 'node -v; which node; nvm alias default'", 0, "v24.14.0")], { kind: "operation" }).passed).toBe(true);
    const correct = run("zsh -lic 'node -v'", 0, "v24.14.0");
    const wrong = run("zsh -lic 'node -v; which node; nvm alias default'", 0,
      "v20.1.2\n/opt/bin/node\ndefault -> v24.14.0");
    const denied = classifyToolReceipt("pty_execCommand", "other-shell --version", { status: "rejected", exitCode: -1 });
    expect(sessionVersionResult([correct], desired)).toBe("match");
    expect(sessionVersionResult([correct], desired + "，并检查服务状态")).toBeUndefined();
    expect(sessionVersionResult([wrong], desired)).toBe("mismatch");
    expect(sessionVersionResult([run("node -v", 0, "")], desired)).toBeUndefined();
    expect(assessVerification("[VERIFY_FAILED]", desired, [wrong, denied], { kind: "operation" }).reason)
      .toBe(operationProblems.mismatch);
    expect(assessVerification("[VERIFY_PASSED]", desired, [correct, wrong], { kind: "operation" }).passed).toBe(false);
    expect(assessVerification("[VERIFY_PASSED]", desired, [correct, denied], { kind: "operation" }).passed).toBe(true);
    expect(assessVerification("[VERIFY_PASSED]", desired, [wrong, denied], { kind: "operation" }).passed).toBe(false);
  });

  it("matches the final action across transports without attributing an unrelated failure to a missing command", () => {
    const verify = (...entries: ReturnType<typeof run>[]) =>
      assessVerification("已核对。", "执行 tool check", entries, { kind: "operation" });
    expect(verify(run("ls no-such-file", 1)).reason).toBe(operationProblems.unknown);
    expect(verify(run("tool check", 1), run("tool check 2>&1"), run("rg absent", 1)).passed).toBe(true);
    expect(verify(run("tool check"), run("tool check 2>&1", 7)).reason).toContain("退出码 7");
  });

  it("rejects forged success, missing exit, pending jobs, stale failures and non-executed probes", () => {
    for (const mask of ["true", "echo v24.14.0", "printf ok", "tool check || true", "tool check; echo ok",
      "bash -lc 'tool check || true'", "node -v | tail -1", "tool check --dry-run", "npm test --help"]) {
      expect(evaluate(mask, "v24.14.0").passed, mask).toBe(false);
    }
    const jobs = new Map<string, string>();
    const pending = captureObservedReceipt("pty_execCommand", "tool check", { jobId: "t", status: "running" }, jobs);
    const done = captureObservedReceipt("job_status", "t", { status: "completed", exitCode: 0 }, jobs);
    const pass = (...entries: ReturnType<typeof run>[]) => assessVerification("[VERIFY_PASSED]", "核对命令结果", entries).passed;
    expect(pass(pending)).toBe(false);
    expect(pass(pending, run("tool list"))).toBe(false);
    expect(pass(pending, run("tool check"))).toBe(false);
    const other = captureObservedReceipt("pty_execCommand", "tool check", { jobId: "t2", status: "running" }, jobs);
    expect(pass(pending, other, done)).toBe(false);
    expect(pass(pending, done)).toBe(true);
    expect(pass(run("tool check", 2), run("tool list"))).toBe(false);
    expect(pass(run("tool check", 2), run("tool check"))).toBe(true);
    expect(pass(classifyToolReceipt("pty_execCommand", "tool check", {}))).toBe(false);
    expect(pass(classifyToolReceipt("pty_execCommand", "tool check", { exitCode: -1, status: "rejected" }))).toBe(false);
    expect(assessVerification("已完成", "核对命令结果", [done]).passed).toBe(true);
    expect(assessVerification("已完成", "核对命令结果", []).passed).toBe(false);
  });

  it("requires evidence of the intended action and keeps explicit code checks strict", () => {
    const pass = "[VERIFY_PASSED]";
    expect(assessVerification(pass, "确认运行时版本", [run("ls", 0, "v24.14.0")]).passed).toBe(false);
    expect(assessVerification(pass, "运行服务状态检查", [run("service status")], { kind: "code" }).passed).toBe(false);
    expect(assessVerification(pass, "运行单元测试", [run("service status")], { kind: "operation" }).passed).toBe(false);
    expect(assessVerification(pass, "执行 pwd", [run("pwd")], { kind: "operation" }).passed).toBe(true);
    const outside = classifyToolReceipt("pty_execCommand", "tool start; echo ok",
      { status: "rejected", code: "COMMAND_SCOPE", exitCode: -1 });
    expect(assessVerification(pass, "执行 tool start", [outside], { kind: "operation" }).reason).toBe(operationProblems.scope);
    expect(assessVerification(pass, "执行 tool start", [run("tool start"), outside], { kind: "operation" }).passed).toBe(true);
    expect(assessVerification(pass, "执行 tool start", [run("tool start", 9), outside], { kind: "operation" }).reason).toContain("退出码 9");
    expect(assessVerification(pass, "执行 tool start", [run("tool start", 127), run("ls")],
      { kind: "operation" }).reason).toBe(operationProblems.unavailable);
    const failure = run("pnpm install", 1, "ERR_PNPM_FETCH_401\nNo authorization header was set");
    expect(failure.terminal).toMatchObject({ issue: "authorization", httpStatus: 401, missingAuthorization: true });
    expect(assessVerification(pass, "核对安装", [failure, run("ls")]).passed).toBe(false);
    expect(composeFinalAnswer([
      { id: "setup", dependsOn: [], status: "completed", deliverable: "已设置" },
      { id: "verify", dependsOn: ["setup"], status: "completed", isVerificationStep: true,
        verification: "operation", deliverable: "新终端已核实具体版本。" }
    ]).sourceNodeId).toBe("verify");
  });

  it("does not replay a missing tool result even if the same node has other receipts", () => {
    const node: RuntimeDagNode = { id: "apply", title: "操作", instruction: "核对交付", expertId: "general-assistant",
      isVerificationStep: false, dependsOn: [], status: "failed", retryCount: 0, toolLedger: [] };
    const observer = nodeReporter({ node, taskId: "t", expert: { id: "general-assistant" },
      broadcast: () => undefined });
    observer.call!("pty_execCommand", { command: "./apply" }, "apply");
    observer.call!("fs_readFile", { filePath: "note" }, "read");
    observer.result!("read", classifyToolReceipt("fs_readFile", "note", { content: "ok" }));
    const snapshot = workflowSnapshot([node])!;
    expect(snapshot.steps[0].state).toBe("uncertain");
    expect(restoreWorkflow([{ ...snapshot.steps[0], plan: node }], 1, "继续", false).uncertain).toEqual(["apply"]);
    observer.result!("apply", run("./apply", 127));
    expect(workflowSnapshot([node])?.steps[0].state).toBe("failed");
    expect(workflowSnapshot([{ ...node, inspectOnly: true }])?.steps[0].state).toBe("uncertain");
    expect(workflowSnapshot([{ ...node, steered: true }])).toBeUndefined();
  });

  it("does not reissue a successful command when its final model reply was lost", () => {
    const node: RuntimeDagNode = { id: "apply", title: "执行配置", instruction: "执行 ./configure",
      expertId: "general-assistant", dependsOn: [], status: "failed", retryCount: 0,
      requestedCommand: "./configure", isVerificationStep: true, verificationKind: "operation",
      mayHaveSideEffects: true, toolLedger: [run("./configure")] };
    const snapshot = workflowSnapshot([node])!;
    expect(snapshot.steps).toEqual([{ id: "apply", state: "uncertain" }]);
    expect(restoreWorkflow([{ ...snapshot.steps[0], plan: node }], 1, node.instruction, false).uncertain).toEqual(["apply"]);
  });

  it("does not blame a superseded PATH probe for a later verification failure", () => {
    const failed: RuntimeDagNode = { id: "check", title: "测试", expertId: "general-assistant", dependsOn: [],
      instruction: "运行测试", isVerificationStep: true, status: "failed", retryCount: 0,
      toolLedger: [run("node -v", 127)], error: "没有观察到通过的验证命令或符合要求的静态检查" };
    expect(failureReport([failed], failed)).toContain("127");
    failed.toolLedger!.push(run("cd apps/ios && node --import tsx --test test/*.test.ts"));
    expect(failureReport([failed], failed)).not.toContain("127");
    failed.toolLedger!.push(run("pnpm ios:typecheck", 127));
    expect(failureReport([failed], failed)).toContain("127");
  });

  it("reports concrete failures without passing provider payloads, argv or secrets into history", () => {
    const secret = "private-marker";
    const command = "registry install --token " + secret;
    const denied = run(command, 1, "HTTP 401 Unauthorized\nNo authorization header was set for the request.\n" + secret);
    const wrapped = run(command + "; tail -40 log", 0, "ERR_PNPM_FETCH_401 Unauthorized - 401");
    for (const receipt of [denied, wrapped]) {
      expect(assessVerification("[VERIFY_FAILED]", "核对安装", [receipt])).toMatchObject({
        passed: false, recoverableFailure: false, reason: operationProblems.authorization });
      const failed: RuntimeDagNode = { id: "test", title: "测试", expertId: "general-assistant", dependsOn: [],
        instruction: "", isVerificationStep: true, status: "failed", output: "已安装 " + secret, retryCount: 0,
        toolLedger: [receipt], error: operationProblems.authorization };
      const report = failureReport([failed], failed);
      expect(report).toContain("认证");
      expect(report + JSON.stringify(receipt)).not.toMatch(/private-marker|已安装|--token/u);
    }
    expect(assessVerification("[VERIFY_FAILED]", "核对工作环境", [run("tool", 127)]).reason).toContain("127");
    expect(assessVerification("[VERIFY_FAILED]", "检查安装", [run("tool install", 9)]).reason).toContain("退出码 9");
  });
});

it("compares the latest matching operation across wrappers without a textual password", () => {
  const target = "pnpm install --frozen-lockfile";
  const evaluate = (...results: ReturnType<typeof run>[]) => assessVerification("本轮已核对安装结果", "安装依赖", results,
    { kind: "operation", requestedCommand: target });
  const auth = run(target, 1, "ERR_PNPM_FETCH_401");
  for (const wrapper of ["cd app && " + target + " 2>&1", "zsh -lic '" + target + "'",
    "set -o pipefail; " + target + " 2>&1 | tee build.log", "echo setup && " + target + " > build.log 2>&1"]) {
    const passed = run(wrapper);
    expect(evaluate(auth, passed, run("ls $(which tool) 2>/dev/null", 2))).toEqual({ passed: true, evidence: "operation" });
    expect(evaluate(passed, auth, run("ls")).reason).toBe(operationProblems.authorization);
    expect(evaluate(passed, run(wrapper, 5)).reason).toContain("退出码 5");
  }
  for (const invalid of [target + " | tail -1", target + "; true", "echo " + target, "pnpm install", "pnpm --version"]) {
    expect(evaluate(run(invalid)).passed).toBe(false);
  }
});

it("uses the actual action behind a diagnostic prefix and never a quoted example", () => {
  expect(evaluate("echo setup && pnpm install").passed).toBe(true);
  expect(evaluate("ls -ld node_modules && pnpm install").passed).toBe(true);
  for (const text of ["tool list # && pnpm install", "tool list 'x && pnpm install && tool list y'"]) {
    expect(assessVerification("已核对", "执行 pnpm install", [run(text)], { kind: "operation" }).passed).toBe(false);
  }
});
