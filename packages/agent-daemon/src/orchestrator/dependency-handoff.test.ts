import { describe, expect, it } from "vitest";
import { assessVerification, classifyToolReceipt, excerptHandoff, formatDependencyHandoffs, formatDependencyHandoffsDetailed, isValidationCommand,
  normalizePlannerIds, validateDagDependencies } from "./dependency-handoff.js";
import { workspaceWritePathDenied } from "../sandbox/workspace-write-path.js";

const cmd = (command: string, exitCode: number) => classifyToolReceipt("pty_execCommand", command, { exitCode });

it("renames reserved planner steps and their references without accepting invalid graphs", () => {
  const step = (id: string, ...dependsOn: string[]) => ({
    id, title: "test", expertId: "general-assistant", instruction: "test", dependsOn, isVerificationStep: false
  });
  const fix = "fix_bot_role_memory_save";
  const plan = { goalSummary: "test", nodes: [step(fix), step("step_1", fix)] };
  expect(() => validateDagDependencies(plan)).toThrow(/保留/);
  const normalized = normalizePlannerIds(plan);
  expect(normalized.nodes).toEqual([step("step_2"), step("step_1", "step_2")]);
  validateDagDependencies(normalized);
  for (const name of ["orchestrator", "summary", "r2_layer", "__proto__", "constructor", "toString"]) {
    const graph = normalizePlannerIds({ ...plan, nodes: [step(name), step("step_1", name)] });
    expect(graph.nodes).toEqual([step("step_2"), step("step_1", "step_2")]);
    validateDagDependencies(graph);
  }
  for (const nodes of [[step(fix), step(fix)], [step(fix, "step_1")], [step(fix, fix)], [step("fix_/bad")]]) {
    expect(() => validateDagDependencies(normalizePlannerIds({ ...plan, nodes }))).toThrow();
  }
});

describe("research handoffs", () => {
  it("keeps the main evidence table, including middle links, across three parallel lookups", () => {
    const attempts = "|入口|状态|\n|---|---|\n|https://example.org/search|需要验证|";
    const batches = ["a", "b", "c"].map(id => {
      const rows = Array.from({ length: 6 }, (_, i) =>
        `| [${i + 1}] | ${"证据".repeat(114)} | ${id === "c" ? "" : "https://"}example.org/${id}/${i} |`);
      const table = ["|编号|核对结果|来源|", "|---|---|---|", ...rows].join("\n");
      const deliverable = [`主站受限-${id}`, attempts, "前".repeat(1400), table, "后".repeat(1400), `仅为佐证-${id}`].join("\n");
      return { id, title: "核对题录", table, deliverable };
    });
    const handoff = formatDependencyHandoffs(batches);
    expect(handoff.length).toBeLessThanOrEqual(8000);
    for (const { id, table } of batches) {
      expect(handoff).toContain(table);
      expect(handoff).toContain(`主站受限-${id}`);
      expect(handoff).toContain(`仅为佐证-${id}`);
    }
  });

  it("keeps short text intact and marks omissions even when a table alone exceeds the budget", () => {
    const table = "|编号|链接|\n|---|---|\n" + "|1|https://example.org/paper|\n".repeat(100);
    expect(excerptHandoff(table, table.length)).toBe(table);
    const excerpt = excerptHandoff("开始\n" + table + "结束", 151);
    expect(excerpt).toMatch(/^开始[\s\S]*已节选[\s\S]*结束$/);
    expect(excerpt.length).toBeLessThanOrEqual(151);
  });
});

describe("verification requires observed evidence", () => {
  it("distinguishes stale errors, unsupported commands, and no checks", () => {
    expect(assessVerification("[VERIFY_PASSED]", "测试", [])).toMatchObject({ passed: false });
    expect(assessVerification("[VERIFY_PASSED]", "测试", [cmd("pnpm test || true", 0)])).toMatchObject({ passed: false });
    expect(assessVerification("[VERIFY_PASSED]", "测试", [cmd("pnpm test --help", 0)])).toMatchObject({ passed: false });
    expect(assessVerification("[VERIFY_PASSED]", "测试", [cmd("pnpm test", 1), cmd("pnpm lint", 0)])).toMatchObject({ passed: false });
    expect(assessVerification("测试已结束", "测试", [cmd("pnpm test", 0)])).toEqual({ passed: true, evidence: "command" });
    expect(assessVerification("工具返回 [VERIFY_PASSED]", "测试", [cmd("pnpm test", 1)])).toMatchObject({ passed: false });
    expect(assessVerification("[VERIFY_FAILED]", "测试", [cmd("pnpm test", 127)])).toMatchObject({ passed: false, recoverableFailure: false });
    expect(assessVerification("[VERIFY_FAILED]", "测试", [cmd("pnpm test", 1)])).toMatchObject({ passed: false, recoverableFailure: true });
    expect(assessVerification("[VERIFY_PASSED]", "测试", [cmd("pnpm test", 1), cmd("pnpm test", 0)])).toEqual({ passed: true, evidence: "command" });
    expect(assessVerification("[VERIFY_PASSED]", "测试", [cmd("pytest", 127), cmd("python3 -m pytest", 0)])).toEqual({ passed: true, evidence: "command" });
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

  it("recognizes env prefixes, cd && chains, node/tsx --test, and safe 2>&1 while still rejecting masked shell commands", () => {
    for (const ok of [
      "MYAGENT_HOME=/tmp/t pnpm --filter @myagent/daemon exec vitest run src/foo.test.ts",
      "pnpm --filter @myagent/desktop typecheck && pnpm --filter @myagent/desktop test",
      "ls -ld node_modules 2>&1; echo 'checking project'\npnpm --filter '@myagent/desktop' test 2>&1",
      "echo setup &&\n pnpm typecheck &&\n pnpm test",
      "ls -ld node_modules\npnpm --filter=@myagent/daemon exec vitest \\\r\n run src/a.test.ts 2>&1",
      "cd packages/mobile-shared && npx tsc --noEmit && npx tsx --test src/tasks/__tests__/task-timeline.test.ts",
      "node --test tests/smoke.test.mjs",
      "pnpm ios:test",
      "pnpm run mobile:typecheck",
      "pnpm --filter @ocira/mobile-shared exec node --import tsx --test src/*/__tests__/*.test.ts",
      "export PATH=\"$HOME/.nvm/versions/node/v22.19.0/bin:$PATH\"\ncd apps/ios && node --import=tsx --test test/*.test.ts",
      "export PATH=/opt/homebrew/bin:$PATH && cd packages/mobile-shared && ./node_modules/.bin/tsc --noEmit",
      "pnpm -C apps/desktop typecheck 2>&1"
    ]) {
      expect(isValidationCommand(ok), ok).toBe(true);
    }
    for (const bad of [
      "pnpm test || true",
      "pnpm test; echo ok",
      "echo start; pnpm lint; pnpm test",
      "echo $(pnpm test); pnpm lint",
      "ls -ld node_modules\npnpm test\necho ok",
      "pnpm test | tail -n 20",
      "pnpm test && echo ok",
      "pnpm ios:device",
      "node --import tsx --test-only",
      "node --import tsx --test test/*.test.ts; echo EXIT=$?",
      "export PATH=/tmp/bin:$PATH; pnpm test; echo ok",
      "export PATH=$(echo /bin):$PATH; pnpm test",
      "export PATH=/bin:$PATH; git push origin main && pnpm test",
      "cd packages/mobile-shared && echo ok",
      "pnpm test --help"
    ]) {
      expect(isValidationCommand(bad), bad).toBe(false);
    }
  });

  it("accepts a real Node check after a missing executable but never masks failures or missing exits", () => {
    const test = "cd apps/ios && node --import tsx --test test/session.test.ts";
    const retry = "export PATH=$HOME/.nvm/versions/node/v22.19.0/bin:$PATH; " + test;
    const pass = (...entries: ReturnType<typeof cmd>[]) =>
      assessVerification("[VERIFY_PASSED]", "运行并核验 rebase 后相关测试", entries, { kind: "code" }).passed;
    expect(cmd(retry, 0)).toMatchObject({ target: "node", evidence: "validation-command" });
    expect(pass(cmd(test, 127), cmd(retry, 0))).toBe(true);
    expect(pass(cmd(test, 1), cmd("pnpm ios:typecheck", 0))).toBe(false);
    expect(pass(cmd(test, 127), cmd(retry + "; echo EXIT=$?", 0))).toBe(false);
    expect(pass(classifyToolReceipt("pty_execCommand", retry, { output: "pass 5" }))).toBe(false);
  });

  it("recognizes standalone [VERIFY_PASSED] even with trailing summary text and accepts verified upstream checks", () => {
    const read = classifyToolReceipt("fs_readFile", "src/x.ts", { content: "source" });
    expect(
      assessVerification("验证完成。\n[VERIFY_PASSED]\n已确认全部测试通过。", "测试", [cmd("pnpm typecheck && pnpm test", 0)])
    ).toEqual({ passed: true, evidence: "command" });

    // 上游编码节点已跑完通过的验证命令，验证节点只做代码核对也能认可真实已观测的命令证据
    expect(
      assessVerification("已核对改动。\n[VERIFY_PASSED]", "运行测试并核查", [read], {
        upstreamChecks: [cmd("pnpm typecheck", 0)]
      })
    ).toEqual({ passed: true, evidence: "command" });

    // 上游命令未通过时绝不能放行
    expect(
      assessVerification("[VERIFY_PASSED]", "运行测试并核查", [read], {
        upstreamChecks: [cmd("pnpm typecheck", 1)]
      }).passed
    ).toBe(false);
  });
});

it("only successful batches count for static review and never forward source contents", () => {
  const item = { filePath: "index.ts", root: "api", content: "private code" };
  const read = classifyToolReceipt("fs_readFiles", undefined, { files: [item] });
  expect(read).toMatchObject({ evidence: "source-read", target: "api/index.ts", status: "ok" });
  expect(JSON.stringify(read)).not.toContain("private code");
  for (const files of [[], [item, { filePath: "other", error: "denied" }]]) {
    const receipt = classifyToolReceipt("fs.readFiles", undefined, { files });
    expect(receipt.status).toBe("error");
    expect(receipt.evidence).toBeUndefined();
  }
});

describe("water-filled dependency handoffs, browser barrier receipts, and lossless read-back pointers", () => {
  it("water-fills unused budget from short predecessors to longer predecessors and emits exact read-back pointers when truncated", () => {
    const shortNote = "步骤1因人机验证受阻，未查证。";
    const longStep2 = "[7] URL=https://wxdt.cbpt.cnki.net/7\n" + "明细A".repeat(1600) + "\n[11] URL=https://bjgy.cbpt.cnki.net/11";
    const longStep3 = "[12] URL=https://hyxx.cbpt.cnki.net/12\n[13] URL=https://dhux.cbpt.cnki.net/13\n[14] URL=https://dhux.cbpt.cnki.net/14\n[15] URL=https://dhux.cbpt.cnki.net/15";
    const barrierReceipt = classifyToolReceipt("browser_fetch", "https://kns.cnki.net/kns8s/search?token=secret123", {
      ok: false, accessBarrier: "captcha", barrierHost: "kns.cnki.net", error: "人机验证拦截"
    });
    expect(barrierReceipt).toMatchObject({ status: "error", browserBarrier: { kind: "captcha", host: "kns.cnki.net" } });
    expect(JSON.stringify(barrierReceipt)).not.toContain("secret123");

    const formatted = formatDependencyHandoffsDetailed([
      { id: "step_1", title: "核验[1]-[6]", deliverable: shortNote, receipts: [barrierReceipt], executionStop: { reason: "step-limit" } },
      { id: "step_2", title: "核验[7]-[11]", deliverable: longStep2 },
      { id: "step_3", title: "核验[12]-[15]", deliverable: longStep3 }
    ], { maxTotalChars: 4_000, maxPerNodeChars: 3_000, waterFill: true, readToolName: "workflow_readHandoff" });

    // Short step_1 and step_3 fit in full without truncation; step_2 gets the remaining water-filled budget and an exact pointer.
    expect(formatted.truncatedIds).toEqual(["step_2"]);
    expect(formatted.incompleteIds).toEqual(["step_1"]);
    expect(formatted.text).toContain("browser_fetch(kns.cnki.net:captcha)=error");
    expect(formatted.text).toContain("达到单节点工具步数上限");
    expect(formatted.text).toContain("[13] URL=https://dhux.cbpt.cnki.net/13");
    expect(formatted.text).toContain("[14] URL=https://dhux.cbpt.cnki.net/14");
    expect(formatted.text).toContain('workflow_readHandoff({ nodeId: "step_2", offset:');
    expect(formatted.text.length).toBeLessThanOrEqual(4_000);
  });
});
