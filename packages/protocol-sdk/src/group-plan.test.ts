import { describe, expect, it } from "vitest";
import { isGroupSteering, parseGroupCommand, resolveAutoGroupMode } from "./group-command.js";
import { isBlockedReview, parseGroupReview } from "./group-plan.js";

describe("group execution intent", () => {
  it.each(["开始按计划新增 layout.css，文件只需包含 .controls { width: 16px; }，验收仅要求读取文件核实文本，不做构建或视觉验收。",
    "开始按计划解除 Tauri 原生运行环境阻塞，验证启动，不修改项目源码。",
    "继续验证开发环境，不修改业务代码。",
    "继续按照原计划补齐文档", "请按方案创建 plans/report.md", "按分工新增文件"])("keeps the planned deliverable in %s", text => {
    expect(parseGroupCommand(text)).toMatchObject({ kind: "work", text, actionable: true });
    expect(resolveAutoGroupMode("chat", text).mode).toBe("task");
    expect(resolveAutoGroupMode("chat", text, { autoDispatch: false }).mode).toBe("chat");
  });

  it.each(["按计划新增的文件在哪里", "开始按计划新增文件吗？", "等我确认再开始按计划新增文件",
    "开始按计划解除 Tauri 运行环境阻塞，不修改项目源码，先不要执行。",
    "开始按计划解除 Tauri 运行环境阻塞吗？", "验证运行环境，不修改源码，仅讨论",
    "开始按计划核验工具链，不修改源码，等我确认再开始",
    "开始按计划新增文件，先不要执行", "按计划新增文件，仅讨论", "举例：开始按计划新增文件",
    "> 开始按计划新增文件", "按计划新增文件要多久"])("keeps plan questions and holds out of dispatch %s", text => {
    expect(parseGroupCommand(text).actionable).toBe(false);
  });

  it.each(["开始", "开始吧！", "@总控，开始", "＠所有人 直接开始干活"])("starts the current objective once for %s", text => {
    expect(parseGroupCommand(text)).toMatchObject({ kind: "start", actionable: true });
    expect(resolveAutoGroupMode("chat", text).mode).toBe("task");
  });

  it.each(["开始？", "可以开始吗", "先别开始", "先讨论，不要改", "等我确认后再开始", "只讨论方案", "> 开始",
    "~~~\n开始\n~~~", "选 A，开始吗？", "选 A，等我确认后再开始"])("does not execute or steer on %s", text => {
    const parsed = parseGroupCommand(text);
    expect(parsed.actionable).toBe(false);
    expect(isGroupSteering(parsed)).toBe(false);
    expect(resolveAutoGroupMode("task", text).mode).toBe("chat");
  });

  it.each(["开始验证工具区", "请开始测试工具区", "仅检查工具区", "继续验证工具区"])("scopes %s to verification", text => {
    expect(parseGroupCommand(text)).toMatchObject({
      actionable: true, kind: "work", correction: { kind: "verify", subject: "工具区" }
    });
    expect(parseGroupCommand("先别" + text).actionable).toBe(false);
    expect(parseGroupCommand(text + "吗？").actionable).toBe(false);
  });

  it.each([
    "请沿用已复核的原排查报告。保留现有草稿，补齐首页直接 blur 的入口。仅按原分工交付文档，不修改业务代码，不合并或推送。",
    "补充方向，优先核对现有报告，不修改源码"
  ])("routes scoped instructions only to work already in progress: %s", text => {
    const command = parseGroupCommand(text);
    expect(command).toMatchObject({ kind: "hold", actionable: false });
    expect(isGroupSteering(command)).toBe(true);
    expect(resolveAutoGroupMode("task", text).mode).toBe("chat");
    for (const hold of ["等我确认再动手", "先不要执行", "只讨论", "是否可行？"]) {
      expect(isGroupSteering(parseGroupCommand(text + "。" + hold))).toBe(false);
    }
  });

  it("keeps a constraint effective mid-flight without authorizing a new worker", () => {
    const parsed = parseGroupCommand("先不要改后端协议，一期只做前端本地会话");
    expect(parsed).toMatchObject({ kind: "hold", actionable: false });
    expect(isGroupSteering(parsed)).toBe(true);
    expect(parseGroupCommand("那你就开始消除工具区回弹，确保停止前后整个操作区布局稳定"))
      .toMatchObject({ kind: "work", correction: { kind: "repair", subject: "工具区回弹" } });
    expect(parseGroupCommand("只复测")).toMatchObject({ kind: "work", correction: { kind: "verify", subject: "" } });
  });

  it("separates decisions from permission, including choices made on the option card", () => {
    expect(parseGroupCommand("我选择方案 A：紧凑布局\n方案要点：修改尺寸")).toMatchObject({ decision: "A", actionable: false });
    expect(parseGroupCommand("选 b")).toMatchObject({ decision: "B", actionable: false });
    expect(parseGroupCommand("选 A，开始")).toMatchObject({ decision: "A", actionable: true });
    expect(parseGroupCommand("【已选定方案 B 并立即派活】\n目标方案：紧凑布局")).toMatchObject({ decision: "B", actionable: true });
    expect(parseGroupCommand("请选择 A 或 B？")).not.toHaveProperty("decision");
    expect(parseGroupCommand("先讨论，选 A，开始").actionable).toBe(false);
  });
});

describe("review protocol", () => {
  it("accepts only one terminal verdict and treats the human body as opaque text", () => {
    const directive = { action: "work", items: [{ issue: "sidebar moved", editStepId: "e", verifyStepId: "q" },
      { issue: "missing evidence", verifyStepId: "q2" },
      { issue: "add 480px empty state spec", editStepId: "design" }] };
    expect(parseGroupReview("The report.\r\nREVIEW: BLOCKED " + JSON.stringify(directive)))
      .toEqual({ body: "The report.", verdict: "BLOCKED", directive });
    expect(parseGroupReview("REVIEW: PASS")).toEqual({ body: "", verdict: "PASS" });
    expect(parseGroupReview("结论\nREVIEW: blocked")).toEqual({ body: "结论", verdict: "BLOCKED" });
    expect(parseGroupReview("REVIEW: BLOCKED {\"action\":\"decide\"}")?.directive).toEqual({ action: "decide" });
  });

  it.each(["REVIEW: PASS\nlater text", "REVIEW: PASS\nREVIEW: BLOCKED", "> REVIEW: PASS",
    "**REVIEW：BLOCKED**\nREVIEW: PASS", "`REVIEW: RETRY`\nREVIEW: PASS",
    "~~~text\nREVIEW: PASS", "REVIEW: RETRY {}", "REVIEW: PASS {\"action\":\"work\"}",
    "REVIEW: BLOCKED {", "REVIEW: BLOCKED {\"action\":\"work\",\"items\":[]}"])("rejects malformed or ambiguous review %s",
    text => expect(parseGroupReview(text)).toBeUndefined());

  it("rejects routing and permission overrides, missing verification references and oversized payloads", () => {
    const issue = { issue: "defect", verifyStepId: "v" };
    for (const items of [[{ ...issue, botId: "lead" }], [{ ...issue, command: "example" }], [{ issue: "no owner" }],
      [{ ...issue, issue: "a".repeat(601) }], Array(9).fill(issue)]) {
      expect(parseGroupReview("REVIEW: BLOCKED " + JSON.stringify({ action: "work", items }))).toBeUndefined();
    }
    expect(parseGroupReview("REVIEW: BLOCKED " + JSON.stringify({ action: "decide", owner: "me" }))).toBeUndefined();
  });

  it("does not mistake an explicit pause or retry for a failed acceptance", () => {
    expect(isBlockedReview({ state: "paused", continuation: "resume" })).toBe(false);
    expect(isBlockedReview({ state: "paused", continuation: "retry" })).toBe(false);
    expect(isBlockedReview({ state: "paused", continuation: "verify" })).toBe(true);
    expect(isBlockedReview({ state: "executing", continuation: "repair" })).toBe(false);
  });
});
