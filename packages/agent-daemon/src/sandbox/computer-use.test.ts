import fs from "node:fs";
import os from "node:os";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { COMPUTER_TOOL_NAMES, DEFAULT_ENGINE_SETTINGS, expandExpertCapabilities, type ComputerActionType } from "@myagent/protocol-sdk";
import { createComputerUseTools, detectComputerPermissions, testComputerScreenshot, type ComputerActivityEvent } from "./computer-use.js";
import { activateMacApp, macCursor, macScreenRecording, macTarget, sendMacInput, parseMacKeys } from "./computer-macos.js";
import { analyzeImages } from "../model-pool/vision.js";
import { engineSettings } from "../system/settings.js";
import { sanitizeModelToolNames } from "../model-pool/tool-names.js";
import { GENERAL_ASSISTANT_EXPERT } from "../orchestrator/workflow/expert-prompts.js";
import { createOrdinaryToolProfile } from "../orchestrator/tool-profile.js";
import { isComputerRequest } from "../orchestrator/computer-guidance.js";
import { decideApproval } from "./policy.js";

vi.mock("./computer-macos.js", async importOriginal => ({
  ...await importOriginal<typeof import("./computer-macos.js")>(),
  macTarget: vi.fn(), activateMacApp: vi.fn(), sendMacInput: vi.fn(), macCursor: vi.fn(),
  macScreenRecording: vi.fn(), macAccessibility: vi.fn(() => true)
}));
vi.mock("../model-pool/vision.js", () => ({ analyzeImages: vi.fn() }));
vi.mock("node:child_process", async importOriginal => ({
  ...await importOriginal<typeof import("node:child_process")>(),
  execFileSync: (bin: string, args: string[]) => {
    if (bin === "osascript") return JSON.stringify([
      { bundleId: "com.test.Editor", name: "Editor", path: "/private/app" }, { bundleId: "other", name: "private" }
    ]);
    if (bin.endsWith("screencapture")) {
      expect(args).toEqual(["-x", "-o", "-l", "10", expect.stringMatching(/window\.png$/)]);
      return fs.writeFileSync(args.at(-1)!, "image");
    }
    if (bin.endsWith("sips")) {
      if (args.includes("--out")) return fs.writeFileSync(args.at(-1)!, "preview");
      return "pixelWidth: 600\npixelHeight: 400";
    }
    throw Error("Unexpected subprocess");
  }
}));

const app = { bundleId: "com.test.Editor", pid: 42, width: 1440, height: 900,
  window: { id: 10, x: 100, y: 50, width: 1200, height: 800 } };
const model = { preferredModelId: "pinned", strict: true };
const approval = vi.fn<Parameters<typeof createComputerUseTools>[1]>();
const call = { toolCallId: "t", messages: [] };
const events: ComputerActivityEvent[] = [];
let controller: AbortController;
let settings = structuredClone(DEFAULT_ENGINE_SETTINGS);
const grant = { approved: true, humanReviewed: true } as const;
function build(trustedLocal = () => true) {
  return createComputerUseTools("task", approval, controller.signal, model, event => events.push(event),
    { live: () => true, trustedLocal });
}
const invoke = (name: ComputerActionType, args: object = {}) => build()[name].execute!(args, call);

beforeEach(() => {
  events.length = 0;
  controller = new AbortController();
  vi.spyOn(os, "platform").mockReturnValue("darwin");
  settings = structuredClone(DEFAULT_ENGINE_SETTINGS);
  settings.computerUse = { enabled: true, allowAnyApp: false, allowedApps: [app.bundleId], screenshotMaxEdge: 1280 };
  vi.spyOn(engineSettings, "get").mockImplementation(() => settings);
  vi.mocked(macTarget).mockReturnValue(app);
  vi.mocked(macScreenRecording).mockReturnValue(true);
  vi.mocked(macCursor).mockReturnValue({ x: 101, y: 200 });
  vi.mocked(activateMacApp).mockReturnValue(app);
  approval.mockResolvedValue(grant);
});
afterEach(() => { vi.restoreAllMocks(); vi.resetAllMocks(); });

test("one catalog covers general, precise expert, selector and compact routing without widening scopes", async () => {
  for (const text of [...COMPUTER_TOOL_NAMES, "打开计算器", "在备忘录输入你好", "press cmd+a", "check the cursor position"]) {
    expect(isComputerRequest(text), text).toBe(true);
  }
  expect(isComputerRequest("解释这个项目的组件结构")).toBe(false);
  expect(expandExpertCapabilities(["computer"])).toEqual(COMPUTER_TOOL_NAMES);
  expect(GENERAL_ASSISTANT_EXPERT.allowedTools).toEqual(expect.arrayContaining([...COMPUTER_TOOL_NAMES]));
  const catalog = sanitizeModelToolNames(build())!;
  const keys = COMPUTER_TOOL_NAMES.map(k => k.replace(".", "_"));
  expect(Object.keys(catalog)).toEqual(keys);
  for (const compact of [true, false]) {
    const profile = createOrdinaryToolProfile({ compact, catalog, userRequest: "用电脑操控拖动并输入", nodeInstruction: "" });
    expect(Object.keys(profile.snapshot())).toEqual(expect.arrayContaining(keys));
    const only = createOrdinaryToolProfile({ compact, catalog: { computer_type: catalog.computer_type }, userRequest: "检查", nodeInstruction: "" });
    await only.snapshot().tools_select.execute!({ profile: "computer" }, call);
    expect(Object.keys(only.snapshot())).toEqual(["computer_type", "tools_select"]);
    only.steer(["只读检查。"]);
    expect(only.snapshot()).not.toHaveProperty("computer_type");
  }
  settings.approval.policy = "never";
  for (const actionType of COMPUTER_TOOL_NAMES) expect(decideApproval({ actionType }).decision).toBe("ask");
  expect(approval).not.toHaveBeenCalled();
});

test.each(["manual", "local-auto", "never"] as const)("all commands respect the local approval preset: %s", async policy => {
  const auto = policy !== "manual";
  if (auto) {
    settings.sandbox.mode = "full-access";
    settings.approval.policy = policy;
    approval.mockResolvedValue({ approved: true, autoLocal: true });
  }
  const point = { x: 200, y: 110 };
  const cases = {
    "computer.apps": {}, "computer.activate": { bundleId: app.bundleId }, "computer.screenshot": {},
    "computer.cursor": {}, "computer.move": point, "computer.click": { ...point, button: "right", clicks: 2 },
    "computer.drag": { ...point, toX: 330, toY: 180 }, "computer.type": { text: "秘密\n🎯" },
    "computer.keys": { keys: "cmd+shift+p" }, "computer.scroll": { ...point, direction: "left", amount: 9 },
    "computer.wait": { ms: 100 }
  };
  vi.mocked(analyzeImages).mockResolvedValue("窗口中心 (700, 450)");
  for (const name of COMPUTER_TOOL_NAMES) {
    const result = await invoke(name, cases[name]);
    expect(result).not.toHaveProperty("error");
    expect(approval).toHaveBeenLastCalledWith(expect.objectContaining({
      taskId: "task", actionType: name, riskLevel: "high", desktopOnly: true, requireHuman: !auto,
      payload: expect.objectContaining(cases[name])
    }));
    expect(events.filter(e => e.actionType === name).map(e => e.status)).toEqual(
      [...(auto ? [] : ["awaiting_approval"]), "running", ...(name === "computer.screenshot" ? ["running"] : []), "completed"]
    );
    if (name === "computer.apps") expect(JSON.stringify(result)).not.toMatch(/other|private|path/);
    if (name === "computer.screenshot") {
      expect(result).toMatchObject({ description: "窗口中心 (700, 450)", window: app.window, image: { width: 600, height: 400 } });
      const [[images, prompt, signal, selection]] = vi.mocked(analyzeImages).mock.calls;
      expect(prompt).toContain("(100,50)");
      expect(selection).toEqual(model);
      expect(signal).toBe(controller.signal);
      expect(fs.existsSync(images[0].filePath)).toBe(false);
    }
  }
  expect(approval).toHaveBeenCalledTimes(COMPUTER_TOOL_NAMES.length);
  expect(sendMacInput).toHaveBeenCalledTimes(6);
  expect(sendMacInput).toHaveBeenCalledWith(app, { kind: "click", ...cases["computer.click"] });
  expect(sendMacInput).toHaveBeenCalledWith(app, { kind: "scroll", ...cases["computer.scroll"] });
  expect(sendMacInput).toHaveBeenCalledWith(app, { kind: "keys", code: 35, flags: (1 << 20) | (1 << 17) });
  expect(JSON.stringify(events)).not.toMatch(/秘密|cmd\+shift/);
  expect(events.filter(e => e.screenshotDataUrl)).toHaveLength(1);
});

test("only a live trusted local call may consume an automatic decision", async () => {
  settings.sandbox.mode = "full-access";
  settings.approval.policy = "local-auto";
  approval.mockResolvedValue({ approved: true, autoLocal: true });
  const input = { text: "private" };
  expect(await build(() => false)["computer.type"].execute!(input, call)).toHaveProperty("isError", true);
  expect(approval).toHaveBeenLastCalledWith(expect.objectContaining({ requireHuman: true }));
  approval.mockImplementationOnce(async () => {
    settings.approval.policy = "always";
    return { approved: true, autoLocal: true };
  });
  expect(await invoke("computer.type", input)).toHaveProperty("isError", true);
  expect(await invoke("computer.type", input)).toHaveProperty("isError", true);
  settings.approval.policy = "local-auto";
  settings.computerUse.allowedApps = [];
  expect(await invoke("computer.type", input)).toHaveProperty("isError", true);
  expect(approval).toHaveBeenCalledTimes(3);
  expect(sendMacInput).not.toHaveBeenCalled();
});

test("a revoked screen grant stops capture before a prompt, a preview or a model call", async () => {
  vi.mocked(macScreenRecording).mockReturnValue(false);
  expect(detectComputerPermissions().screenRecording).toMatchObject({ ok: false, reason: expect.stringContaining("重新授权") });
  expect(() => testComputerScreenshot()).toThrow("重新授权");
  expect(await invoke("computer.screenshot")).toMatchObject({ isError: true, error: expect.stringContaining("屏幕录制") });
  expect(events).toEqual([expect.objectContaining({ status: "failed", failureCode: "screen_recording" })]);
  expect(approval).not.toHaveBeenCalled();
  expect(analyzeImages).not.toHaveBeenCalled();
});

test("focus drift after activation never redirects capture or typing, even with any-app access", async () => {
  settings.sandbox.mode = "full-access";
  settings.approval.policy = "never";
  settings.computerUse.allowAnyApp = true;
  approval.mockResolvedValue({ approved: true, autoLocal: true });
  const tools = build();
  await tools["computer.activate"].execute!({ bundleId: app.bundleId }, call);
  vi.mocked(macTarget).mockReturnValue({ ...app, bundleId: "com.myagent.desktop", pid: 48 });
  expect(await tools["computer.screenshot"].execute!({}, call)).toHaveProperty("isError", true);
  expect(await tools["computer.type"].execute!({ text: "secret" }, call)).toHaveProperty("isError", true);
  expect(events.slice(-2).map(e => e.failureCode)).toEqual(["target_changed", "target_changed"]);
  expect(activateMacApp).toHaveBeenCalledTimes(1);
  expect(analyzeImages).not.toHaveBeenCalled();
  expect(sendMacInput).not.toHaveBeenCalled();
  expect(JSON.stringify(events)).not.toContain("secret");
});

test("reading and scrolling use the pointer before the approval dialog moves it", async () => {
  const original = { x: 403, y: 207 };
  approval.mockImplementation(async ({ payload }) => {
    expect(payload).toMatchObject(original);
    vi.mocked(macCursor).mockReturnValue({ x: 800, y: 700 });
    return grant;
  });
  vi.mocked(macCursor).mockReturnValue(original);
  expect(await invoke("computer.cursor")).toMatchObject(original);
  vi.mocked(macCursor).mockReturnValue(original);
  expect(await invoke("computer.scroll", { direction: "down" })).toMatchObject(original);
  expect(sendMacInput).toHaveBeenCalledWith(app, { kind: "scroll", direction: "down", amount: 5, ...original });
});

test("invalid parameters, disabled settings and unauthorized apps never reach approval or native input", async () => {
  for (const [name, args] of [
    ["computer.keys", { keys: "unknown+a" }], ["computer.click", { x: 1440, y: 1 }],
    ["computer.drag", { x: 3, y: 2, toX: 4, toY: 900 }], ["computer.scroll", { x: 1, direction: "up" }],
    ["computer.activate", { bundleId: "com.test.Other" }], ["computer.type", { text: "a".repeat(2001) }]
  ] as const) expect(await invoke(name, args)).toHaveProperty("isError", true);
  expect(() => parseMacKeys("cmd++p")).toThrow();
  expect(() => parseMacKeys("constructor+x")).toThrow();
  settings.computerUse.allowedApps = [];
  expect(await invoke("computer.screenshot")).toHaveProperty("isError", true);
  settings.computerUse.enabled = false;
  expect(await invoke("computer.apps")).toHaveProperty("isError", true);
  expect(approval).not.toHaveBeenCalled();
  expect(sendMacInput).not.toHaveBeenCalled();
});

test("refusal, permission revocation, app changes and cancelled execution fail closed", async () => {
  const type = () => invoke("computer.type", { text: "hello" });
  approval.mockResolvedValueOnce({ approved: false, feedback: "stop" });
  expect(await type()).toMatchObject({ error: expect.stringContaining("stop") });
  approval.mockImplementationOnce(async () => { settings.computerUse.enabled = false; return grant; });
  expect(await type()).toHaveProperty("isError", true);
  settings.computerUse.enabled = true;
  approval.mockImplementationOnce(async () => { settings.computerUse.allowedApps = []; return grant; });
  expect(await type()).toHaveProperty("isError", true);
  settings.computerUse.allowedApps = [app.bundleId];
  for (const next of [{ ...app, pid: 56 }, { ...app, window: { ...app.window, id: 11 } }]) {
    vi.mocked(macTarget).mockReturnValueOnce(app).mockReturnValueOnce(next);
    expect(await type()).toHaveProperty("isError", true);
  }
  approval.mockImplementationOnce(async () => { controller.abort(); return grant; });
  await expect(type()).rejects.toThrow();
  expect(events.filter(e => e.status === "failed")).toHaveLength(6);
  expect(sendMacInput).not.toHaveBeenCalled();
  expect(activateMacApp).not.toHaveBeenCalled();
});

test("vision failure cleans up temporary files and never turns a failed observation into success", async () => {
  vi.mocked(analyzeImages).mockRejectedValueOnce(new Error("视觉模型不可用"));
  expect(await invoke("computer.screenshot")).toEqual({ isError: true, error: "视觉模型不可用" });
  const image = vi.mocked(analyzeImages).mock.calls[0][0][0];
  expect(fs.existsSync(image.filePath)).toBe(false);
  expect(events.at(-1)).toMatchObject({ status: "failed", failureCode: "vision_failed" });
  expect(events.at(-1)).not.toHaveProperty("screenshotDataUrl");
});

test("only the approval host can trigger restoration of the original application, failures are terminal", async () => {
  vi.mocked(macTarget).mockReturnValueOnce(app).mockReturnValueOnce({ ...app, bundleId: "com.myagent.desktop", pid: 48 });
  vi.mocked(sendMacInput).mockImplementationOnce(() => { throw Error("no AX permission"); });
  expect(await invoke("computer.keys", { keys: "return" })).toMatchObject({ error: "no AX permission" });
  expect(activateMacApp).toHaveBeenCalledWith(app.bundleId, app.pid);
  expect(events.at(-1)?.status).toBe("failed");
});

test("parallel tool calls cannot race an approval or queue an unobserved click", async () => {
  const first = invoke("computer.move", { x: 1, y: 5 });
  expect(await invoke("computer.keys", { keys: "return" })).toHaveProperty("isError", true);
  await first;
  expect(approval).toHaveBeenCalledTimes(1);
});
