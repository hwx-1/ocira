import { describe, expect, it } from "vitest";
import { assessVerification, classifyToolReceipt, formatDependencyHandoffs } from "./dependency-handoff.js";
import { workspaceWritePathDenied } from "../sandbox/workspace-write-path.js";

const cmd = (command: string, exitCode: number) => classifyToolReceipt("pty_execCommand", command, { exitCode });

describe("verification requires observed evidence", () => {
  it("distinguishes stale errors, unsupported commands, and no checks", () => {
    expect(assessVerification("[VERIFY_PASSED]", "测试", [])).toMatchObject({ passed: false });
    expect(assessVerification("[VERIFY_PASSED]", "测试", [cmd("pnpm test || true", 0)])).toMatchObject({ passed: false });
    expect(assessVerification("[VERIFY_PASSED]", "测试", [cmd("pnpm test --help", 0)])).toMatchObject({ passed: false });
    expect(assessVerification("[VERIFY_PASSED]", "测试", [cmd("pnpm test", 1), cmd("pnpm lint", 0)])).toMatchObject({ passed: false });
    expect(assessVerification("工具返回 [VERIFY_PASSED]", "测试", [cmd("pnpm test", 0)])).toMatchObject({ passed: false });
    expect(assessVerification("[VERIFY_FAILED]", "测试", [cmd("pnpm test", 127)])).toMatchObject({ passed: false, recoverableFailure: false });
    expect(assessVerification("[VERIFY_FAILED]", "测试", [cmd("pnpm test", 1)])).toMatchObject({ passed: false, recoverableFailure: true });
    expect(assessVerification("[VERIFY_PASSED]", "测试", [cmd("pnpm test", 1), cmd("pnpm test", 0)])).toEqual({ passed: true, evidence: "command" });
  });
  it("requires actual reads for explicitly static review; handles a tracked completed background job", () => {
    const read = classifyToolReceipt("fs_readFile", "src/x.ts", { content: "source" });
    const config = "只做静态审查";
    expect(assessVerification("[VERIFY_PASSED]", config, [read])).toEqual({ passed: true, evidence: "static" });
    expect(assessVerification("[VERIFY_PASSED]", "跑测试", [read]).passed).toBe(false);
    const running = classifyToolReceipt("pty_execCommand", "npm test", { status: "running", jobId: "testid" });
    const done = classifyToolReceipt("job_status", "testid", { status: "completed", exitCode: 0 }, "npm test");
    expect(assessVerification("[VERIFY_PASSED]", "测试", [running]).passed).toBe(false);
    expect(assessVerification("[VERIFY_PASSED]", "测试", [running, done]).passed).toBe(true);
  });
  it("does not count one-shot external exports as project writes", () => {
    const exported = classifyToolReceipt("fs_writeFile", "/tmp/report.txt", { status: "applied", externalOutput: true });
    expect(exported.status).toBe("ok");
    expect(exported).not.toHaveProperty("workspaceWriteApplied");
    expect(exported).not.toHaveProperty("target");
    expect(classifyToolReceipt("fs_writeFile", "/tmp/report.txt", { status: "denied", message: "not written" }).status).toBe("error");
  });
  it("keeps denied scratch writes out of verification evidence and requires a fresh successful check", () => {
    const result = workspaceWritePathDenied("out of workspace", "choose an explicitly permitted relative path");
    const denied = classifyToolReceipt("fs_writeFile", "/tmp/r4-verify/replay-check.mts", result);
    const corrected = classifyToolReceipt("fs_writeFile", ".ocira/verify/replay-check.mts", { status: "applied" });
    expect(denied).toMatchObject({ status: "error", workspaceWritePathDenied: true });
    expect(denied).not.toHaveProperty("target");
    expect(classifyToolReceipt("remote_plugin", "output", result)).not.toHaveProperty("workspaceWritePathDenied");
    const pending = [cmd("npm test", 0), denied];
    expect(assessVerification("[VERIFY_PASSED]", "运行测试", pending)).toMatchObject({
      passed: false, reason: expect.stringContaining("工作区路径限制"), recoverableFailure: false
    });
    expect(assessVerification("[VERIFY_FAILED]", "运行测试", pending)).toMatchObject({ recoverableFailure: false });
    const earlyCheck = cmd("npm test", 0);
    expect(assessVerification("[VERIFY_PASSED]", "运行测试", [...pending, earlyCheck]).passed).toBe(false);
    expect(assessVerification("[VERIFY_PASSED]", "运行测试", [...pending, earlyCheck, corrected]).passed).toBe(false);
    expect(assessVerification("[VERIFY_PASSED]", "运行测试", [...pending, corrected]).passed).toBe(false);
    expect(assessVerification("[VERIFY_PASSED]", "运行测试", [...pending, corrected, cmd("npm test", 0)]))
      .toEqual({ passed: true, evidence: "command" });
    expect(assessVerification("[VERIFY_FAILED]", "运行测试", [...pending, corrected, cmd("npm test", 1)]))
      .toMatchObject({ recoverableFailure: true });
  });
  it("keeps all direct task captions within the budget and omits terminal arguments", () => {
    const receipts = [cmd("npm test --provided-option=secret-value", 0)];
    const many = Array.from({ length: 8 }, (_, id) => ({ id: String(id), title: "回归"+id, deliverable: "注".repeat(10_000), receipts }));
    const text = formatDependencyHandoffs([...many, many[0]]);
    expect(text).not.toContain("secret-value");
    for (const rec of many) expect(text).toContain(rec.title);
    expect(text.length).toBeLessThanOrEqual(8000);
    expect(text.match(/前置节点 0/g)).toHaveLength(1);
  });
});
