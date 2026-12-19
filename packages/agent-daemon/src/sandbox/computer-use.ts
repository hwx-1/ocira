import { execFile, execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
import { tool } from "ai";
import { z } from "zod";
import type { InstalledAppInfo } from "@myagent/protocol-sdk";
import { analyzeImages } from "../model-pool/vision.js";
import { engineSettings } from "../system/settings.js";
import type { ApprovalDecision } from "./approvals.js";

/**
 * 电脑操控（设置页「电脑操控」）：让模型在**已授权应用**里截屏 / 点击 / 输入 / 按键 / 滚动。
 * 安全边界（缺一不可）：
 * - 设置页开关默认关闭；关闭时所有工具直接报错；
 * - 只允许 settings.computerUse.allowedApps 里的 bundle id（当前前台应用），未授权应用直接拒绝；
 * - 每个动作都强制走人工审批（审批策略「从不询问」也不放行），审批卡片可取消；
 * - 只支持 macOS：screencapture + osascript System Events；其他平台返回 unsupported。
 * 需要系统「辅助功能」与「屏幕录制」权限，缺失时 osascript / screencapture 会失败并把原因回传给模型。
 * 截屏会同时产出：落盘原图、给模型看的缩略 JPEG、视觉通道生成的画面描述（所有模型通道都看得到）。
 */

export type ComputerActionType =
  | "computer.screenshot"
  | "computer.click"
  | "computer.type"
  | "computer.keys"
  | "computer.scroll";

export interface ComputerActivityEvent {
  type: "computer.action";
  taskId: string;
  actionId: string;
  actionType: ComputerActionType;
  status: "awaiting_approval" | "running" | "completed" | "failed";
  frontApp: string;
  summary: string;
  reason?: string;
  x?: number;
  y?: number;
  text?: string;
  keys?: string;
  direction?: "up" | "down";
  amount?: number;
  logicalWidth?: number;
  logicalHeight?: number;
  screenshotDataUrl?: string;
  description?: string;
  error?: string;
  timestamp: number;
}

type ApprovalRequester = (params: {
  taskId: string;
  riskLevel: "medium" | "high";
  actionType: ComputerActionType;
  summary: string;
  payload: {
    command?: string;
    frontApp?: string;
    x?: number;
    y?: number;
    text?: string;
    keys?: string;
    direction?: "up" | "down";
    amount?: number;
    reason?: string;
    source?: "agent" | "remote";
  };
}) => Promise<ApprovalDecision>;

/** macOS 虚拟键码（System Events key code） */
const KEY_CODES: Record<string, number> = {
  return: 36,
  enter: 36,
  tab: 48,
  space: 49,
  delete: 51,
  escape: 53,
  left: 123,
  right: 124,
  down: 125,
  up: 126,
  pagedown: 121,
  pageup: 116,
  home: 115,
  end: 119
};

const MODIFIERS: Record<string, string> = {
  cmd: "command down",
  command: "command down",
  meta: "command down",
  ctrl: "control down",
  control: "control down",
  alt: "option down",
  option: "option down",
  shift: "shift down"
};

function osascript(script: string, timeoutMs = 15_000): string {
  return execFileSync("osascript", ["-e", script], { encoding: "utf8", timeout: timeoutMs }).trim();
}

function escapeAppleScript(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

function assertSupported() {
  if (os.platform() !== "darwin") throw new Error("电脑操控目前只支持 macOS");
  if (!engineSettings.get().computerUse.enabled) {
    throw new Error("电脑操控未启用：请先在设置页「电脑操控」里打开开关并配置授权应用");
  }
}

/** 当前前台应用 bundle id（只读查询；设置页用它「添加当前应用」） */
export function frontAppBundleId(): string {
  if (os.platform() !== "darwin") throw new Error("电脑操控目前只支持 macOS");
  let bundleId = "";
  try {
    bundleId = osascript(
      'tell application "System Events" to get bundle identifier of first application process whose frontmost is true'
    );
  } catch (err) {
    throw new Error(`无法识别前台应用（可能缺少「辅助功能」权限）: ${String(err).slice(0, 200)}`);
  }
  if (!bundleId) throw new Error("无法识别前台应用（可能缺少「辅助功能」权限）");
  return bundleId;
}

/** 当前前台应用 bundle id；未开启任意应用且未在白名单里时直接拒绝 */
function assertFrontAppAllowed(): string {
  const { computerUse } = engineSettings.get();
  const bundleId = frontAppBundleId();
  if (!computerUse.allowAnyApp && !computerUse.allowedApps.includes(bundleId)) {
    throw new Error(`当前前台应用未授权: ${bundleId}（在设置页「电脑操控」的白名单里加入，或开启允许任意应用）`);
  }
  return bundleId;
}

/** 解析 "cmd+shift+p" → System Events 语句 */
function keysScript(keys: string): string {
  const parts = keys
    .toLowerCase()
    .split("+")
    .map((part) => part.trim())
    .filter(Boolean);
  if (parts.length === 0) throw new Error("按键不能为空");
  const target = parts[parts.length - 1];
  const modifiers = parts
    .slice(0, -1)
    .map((part) => MODIFIERS[part])
    .filter(Boolean);
  const using = modifiers.length > 0 ? ` using {${modifiers.join(", ")}}` : "";
  const code = KEY_CODES[target];
  if (code !== undefined) return `key code ${code}${using}`;
  if (target.length !== 1) throw new Error(`不支持的按键: ${target}`);
  return `keystroke "${escapeAppleScript(target)}"${using}`;
}

/** 截屏落盘；失败时把「屏幕录制」权限缺失作为首要原因回传 */
function captureScreen(file: string) {
  try {
    execFileSync("screencapture", ["-x", file], { timeout: 20_000 });
  } catch (err) {
    throw new Error(`截屏失败（可能缺少「屏幕录制」权限）: ${String(err).slice(0, 200)}`);
  }
  if (!fs.existsSync(file) || fs.statSync(file).size === 0) {
    throw new Error("截屏失败（可能缺少「屏幕录制」权限）：没有生成有效图片");
  }
}

/** 缩一份给模型看的 JPEG（长边 1280），避免整屏 retina PNG 撑爆上下文 */
function downscaleForModel(src: string, maxEdge = 1280): string {
  const out = src.replace(/\.png$/, ".preview.jpg");
  try {
    execFileSync("sips", ["-Z", String(maxEdge), "-s", "format", "jpeg", src, "--out", out], { timeout: 20_000 });
  } catch (err) {
    throw new Error(`截图缩放失败: ${String(err).slice(0, 200)}`);
  }
  return out;
}

export interface RemoteScreenSnapshot {
  dataUrl: string;
  width: number;
  height: number;
  logicalWidth: number;
  logicalHeight: number;
  frontApp: string;
  capturedAt: number;
}

export interface RemoteComputerRequest {
  reason?: string;
  x?: number;
  y?: number;
  button?: "left" | "right";
  clicks?: 1 | 2;
  text?: string;
  keys?: string;
  direction?: "up" | "down";
  amount?: number;
}

/** 桌面主显示器的逻辑坐标尺寸（与 Retina 像素尺寸分离） */
export function mainDisplayLogicalSize(): { width: number; height: number } {
  try {
    const output = execFileSync(
      "osascript",
      [
        "-l",
        "JavaScript",
        "-e",
        'ObjC.import("AppKit"); const f = $.NSScreen.mainScreen.frame; JSON.stringify({width:f.size.width,height:f.size.height});'
      ],
      { encoding: "utf8", timeout: 10_000 }
    );
    const parsed = JSON.parse(output.trim()) as { width?: number; height?: number };
    const width = Math.round(Number(parsed.width));
    const height = Math.round(Number(parsed.height));
    if (width > 0 && height > 0) return { width, height };
  } catch {
    // 退化到 Finder 的桌面 bounds；仍失败则明确报错，不猜测 Retina 缩放比。
  }
  const bounds = osascript('tell application "Finder" to get bounds of window of desktop', 10_000);
  const parts = bounds.split(",").map((value) => Number(value.trim()));
  if (parts.length === 4 && parts.every(Number.isFinite)) {
    const width = Math.round(parts[2] - parts[0]);
    const height = Math.round(parts[3] - parts[1]);
    if (width > 0 && height > 0) return { width, height };
  }
  throw new Error("无法读取桌面逻辑尺寸（可能缺少辅助功能权限），已阻止坐标点击");
}

function imagePixelSize(file: string): { width: number; height: number } {
  const output = execFileSync("sips", ["-g", "pixelWidth", "-g", "pixelHeight", file], {
    encoding: "utf8",
    timeout: 10_000
  });
  const width = Number(/pixelWidth:\s*(\d+)/.exec(output)?.[1] ?? 0);
  const height = Number(/pixelHeight:\s*(\d+)/.exec(output)?.[1] ?? 0);
  if (!width || !height) throw new Error("无法读取截图尺寸");
  return { width, height };
}

/** 异步截屏帧（用于实时桌面流，不阻塞事件循环）；仍强制校验电脑操控开关与前台应用白名单 */
let cachedLogicalSize: { width: number; height: number; at: number } | null = null;
const LOGICAL_SIZE_TTL_MS = 10_000;

function getLogicalSizeCached(): { width: number; height: number } {
  const now = Date.now();
  if (cachedLogicalSize && now - cachedLogicalSize.at < LOGICAL_SIZE_TTL_MS) {
    return { width: cachedLogicalSize.width, height: cachedLogicalSize.height };
  }
  const size = mainDisplayLogicalSize();
  cachedLogicalSize = { ...size, at: now };
  return size;
}

export async function captureRemoteScreenFrameAsync(opts: {
  maxEdge?: number;
  quality?: number;
} = {}): Promise<RemoteScreenSnapshot> {
  assertSupported();
  const frontApp = assertFrontAppAllowed();
  const maxEdge = Math.max(640, Math.min(1600, Math.round(opts.maxEdge ?? 1024)));
  const quality = Math.max(35, Math.min(80, Math.round(opts.quality ?? 55)));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "myagent-live-screen-"));
  const raw = path.join(dir, "raw.jpg");
  const scaled = path.join(dir, "frame.jpg");
  try {
    await execFileAsync("screencapture", ["-x", "-t", "jpg", raw], { timeout: 12_000 });
    await execFileAsync(
      "sips",
      ["-Z", String(maxEdge), "-s", "format", "jpeg", "-s", "formatOptions", String(quality), raw, "--out", scaled],
      { timeout: 12_000 }
    );
    const buffer = await fs.promises.readFile(scaled);
    if (buffer.length === 0 || buffer.length > 4 * 1024 * 1024) {
      throw new Error("实时帧尺寸异常");
    }
    const { stdout } = await execFileAsync("sips", ["-g", "pixelWidth", "-g", "pixelHeight", scaled], {
      encoding: "utf8",
      timeout: 6_000
    });
    const width = Number(/pixelWidth:\s*(\d+)/.exec(stdout)?.[1] ?? 0);
    const height = Number(/pixelHeight:\s*(\d+)/.exec(stdout)?.[1] ?? 0);
    if (!width || !height) throw new Error("无法读取实时帧尺寸");
    const logical = getLogicalSizeCached();
    return {
      dataUrl: `data:image/jpeg;base64,${buffer.toString("base64")}`,
      width,
      height,
      logicalWidth: logical.width,
      logicalHeight: logical.height,
      frontApp,
      capturedAt: Date.now()
    };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function performMouseClick(x: number, y: number, button: "left" | "right", clicks: 1 | 2): void {
  if (button === "left" && clicks === 1) {
    osascript(`tell application "System Events" to click at {${x}, ${y}}`);
    return;
  }
  const downType = button === "right" ? "$.kCGEventRightMouseDown" : "$.kCGEventLeftMouseDown";
  const upType = button === "right" ? "$.kCGEventRightMouseUp" : "$.kCGEventLeftMouseUp";
  const btn = button === "right" ? "$.kCGMouseButtonRight" : "$.kCGMouseButtonLeft";
  const jxa = [
    'ObjC.import("CoreGraphics");',
    `const pt = $.CGPointMake(${x}, ${y});`,
    `for (let c = 1; c <= ${clicks}; c++) {`,
    `  const d = $.CGEventCreateMouseEvent(null, ${downType}, pt, ${btn});`,
    `  const u = $.CGEventCreateMouseEvent(null, ${upType}, pt, ${btn});`,
    "  $.CGEventSetIntegerValueField(d, $.kCGMouseEventClickState, c);",
    "  $.CGEventSetIntegerValueField(u, $.kCGMouseEventClickState, c);",
    "  $.CGEventPost($.kCGHIDEventTap, d);",
    "  $.CGEventPost($.kCGHIDEventTap, u);",
    "}"
  ].join(" ");
  execFileSync("osascript", ["-l", "JavaScript", "-e", jxa], { encoding: "utf8", timeout: 10_000 });
}

/**
 * 手机远程操控执行：
 * - 单步审批模式：传入 expectedFrontApp，执行前核对前台应用未切换；
 * - 会话级授权模式：expectedFrontApp 为 undefined，仍强制检查开关与前台应用白名单。
 */
export function executeRemoteComputerAction(
  action: ComputerActionType,
  request: RemoteComputerRequest,
  expectedFrontApp?: string
): RemoteScreenSnapshot | { executed: true; frontApp: string; [key: string]: unknown } {
  assertSupported();
  const frontApp = assertFrontAppAllowed();
  if (expectedFrontApp && frontApp !== expectedFrontApp) {
    throw new Error(`审批后前台应用已切换为 ${frontApp}，本次动作未执行，请重新发起并确认`);
  }
  const reason = String(request.reason ?? "手机远程操作").slice(0, 300);

  if (action === "computer.screenshot") {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "myagent-remote-screen-"));
    const raw = path.join(dir, "screen.png");
    const preview = path.join(dir, "screen.jpg");
    try {
      captureScreen(raw);
      execFileSync(
        "sips",
        ["-Z", "1600", "-s", "format", "jpeg", "-s", "formatOptions", "65", raw, "--out", preview],
        { timeout: 20_000 }
      );
      const buffer = fs.readFileSync(preview);
      if (buffer.length > 6 * 1024 * 1024) throw new Error("截图过大，请重试或降低屏幕分辨率");
      const { width, height } = imagePixelSize(preview);
      const logical = mainDisplayLogicalSize();
      return {
        dataUrl: `data:image/jpeg;base64,${buffer.toString("base64")}`,
        width,
        height,
        logicalWidth: logical.width,
        logicalHeight: logical.height,
        frontApp,
        capturedAt: Date.now()
      };
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }

  if (action === "computer.click") {
    const x = Math.round(Number(request.x));
    const y = Math.round(Number(request.y));
    const button = request.button === "right" ? "right" : "left";
    const clicks = request.clicks === 2 ? 2 : 1;
    const logical = getLogicalSizeCached();
    if (!Number.isFinite(x) || !Number.isFinite(y) || x < 0 || y < 0 || x >= logical.width || y >= logical.height) {
      throw new Error(`点击坐标超出主显示器范围（0..${logical.width - 1}, 0..${logical.height - 1}）`);
    }
    performMouseClick(x, y, button, clicks);
    return { executed: true, frontApp, x, y, button, clicks, reason };
  }

  if (action === "computer.type") {
    const text = String(request.text ?? "");
    if (!text || text.length > 2000) throw new Error("输入文本长度必须为 1..2000 个字符");
    osascript(`tell application "System Events" to keystroke "${escapeAppleScript(text)}"`);
    return { executed: true, frontApp, typed: text.length, reason };
  }

  if (action === "computer.keys") {
    const keys = String(request.keys ?? "").trim().toLowerCase();
    if (!keys || keys.length > 80) throw new Error("按键组合不能为空且不能超过 80 个字符");
    const script = keysScript(keys);
    osascript(`tell application "System Events" to ${script}`);
    return { executed: true, frontApp, keys, reason };
  }

  if (action === "computer.scroll") {
    const direction = request.direction === "up" ? "up" : request.direction === "down" ? "down" : null;
    const amount = Math.round(Number(request.amount ?? 5));
    if (!direction || !Number.isInteger(amount) || amount < 1 || amount > 50) {
      throw new Error("滚动方向或步数非法（1..50）");
    }
    const code = direction === "up" ? KEY_CODES.up : KEY_CODES.down;
    const script = `tell application "System Events" to repeat ${amount} times\nkey code ${code}\nend repeat`;
    osascript(script);
    return { executed: true, frontApp, direction, amount, reason };
  }

  throw new Error(`不支持的远程电脑动作: ${action}`);
}

/** 发起审批前的只读检查：返回当前授权前台应用，不截图、不执行动作 */
export function prepareRemoteComputerAction(): { frontApp: string } {
  assertSupported();
  return { frontApp: assertFrontAppAllowed() };
}

export interface ComputerPermissions {
  supported: boolean;
  /** 辅助功能：osascript 读前台应用 / 模拟键鼠都依赖它 */
  accessibility: { ok: boolean; reason?: string };
  /** 屏幕录制：screencapture 依赖它 */
  screenRecording: { ok: boolean; reason?: string };
  frontApp?: string;
}

/** 列出当前运行中的桌面应用与已安装应用（macOS） */
export function listInstalledApps(): InstalledAppInfo[] {
  if (os.platform() !== "darwin") return [];
  const byBundleId = new Map<string, InstalledAppInfo>();

  // 1. 运行中的常规 GUI 应用（activationPolicy === 0）
  try {
    const jxa = [
      'ObjC.import("AppKit");',
      "const apps = $.NSWorkspace.sharedWorkspace.runningApplications;",
      "const out = [];",
      "for (let i = 0; i < apps.count; i++) {",
      "  const a = apps.objectAtIndex(i);",
      "  if (a.activationPolicy !== 0) continue;",
      "  const bid = a.bundleIdentifier ? a.bundleIdentifier.js : '';",
      "  const name = a.localizedName ? a.localizedName.js : bid;",
      "  const p = a.bundleURL ? a.bundleURL.path.js : '';",
      "  if (bid) out.push({ name, bundleId: bid, running: true, path: p || undefined });",
      "}",
      "JSON.stringify(out);"
    ].join(" ");
    const raw = execFileSync("osascript", ["-l", "JavaScript", "-e", jxa], { encoding: "utf8", timeout: 10_000 }).trim();
    const running = JSON.parse(raw) as InstalledAppInfo[];
    for (const app of running) {
      if (app.bundleId) byBundleId.set(app.bundleId, app);
    }
  } catch {
    // 忽略运行列表失败，继续扫描磁盘应用
  }

  // 2. 常见应用目录扫描（一层深度，避免全盘递归卡顿）
  const dirs = ["/Applications", "/System/Applications", path.join(os.homedir(), "Applications")];
  for (const dir of dirs) {
    let entries: fs.Dirent[] = [];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.name.endsWith(".app")) continue;
      const appPath = path.join(dir, entry.name);
      const plistPath = path.join(appPath, "Contents", "Info.plist");
      if (!fs.existsSync(plistPath)) continue;
      try {
        const jsonStr = execFileSync("plutil", ["-convert", "json", "-o", "-", plistPath], {
          encoding: "utf8",
          timeout: 3_000
        });
        const plist = JSON.parse(jsonStr) as {
          CFBundleIdentifier?: string;
          CFBundleDisplayName?: string;
          CFBundleName?: string;
        };
        const bundleId = plist.CFBundleIdentifier?.trim();
        if (!bundleId) continue;
        const name = (plist.CFBundleDisplayName || plist.CFBundleName || entry.name.replace(/\.app$/, "")).trim();
        const existing = byBundleId.get(bundleId);
        if (existing) {
          if (!existing.path) existing.path = appPath;
        } else {
          byBundleId.set(bundleId, { name, bundleId, running: false, path: appPath });
        }
      } catch {
        // 跳过无法解析的 plist
      }
    }
  }

  return [...byBundleId.values()].sort((a, b) => {
    if (a.running !== b.running) return a.running ? -1 : 1;
    return a.name.localeCompare(b.name);
  });
}

/** 设置页「测试截屏」：直接截取一张缩略预览图用于验证屏幕录制权限与清晰度 */
export function testComputerScreenshot(): RemoteScreenSnapshot {
  if (os.platform() !== "darwin") throw new Error("电脑操控目前只支持 macOS");
  let frontApp = "";
  try {
    frontApp = frontAppBundleId();
  } catch {
    frontApp = "";
  }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "myagent-test-shot-"));
  const raw = path.join(dir, "screen.png");
  const preview = path.join(dir, "preview.jpg");
  try {
    captureScreen(raw);
    execFileSync("sips", ["-Z", "960", "-s", "format", "jpeg", "-s", "formatOptions", "65", raw, "--out", preview], {
      timeout: 20_000
    });
    const buffer = fs.readFileSync(preview);
    const { width, height } = imagePixelSize(preview);
    let logical = { width, height };
    try {
      logical = mainDisplayLogicalSize();
    } catch {
      // 无辅助功能权限时仍可展示截屏结果
    }
    return {
      dataUrl: `data:image/jpeg;base64,${buffer.toString("base64")}`,
      width,
      height,
      logicalWidth: logical.width,
      logicalHeight: logical.height,
      frontApp,
      capturedAt: Date.now()
    };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/** 权限自检（设置页「电脑操控 → 一键测试」）：
 * 直接跑一遍真实探针（读前台应用 + 截一张图），把失败原因原样回传，
 * 而不是让用户等到模型真的调用工具时才发现没授权。
 */
export function detectComputerPermissions(): ComputerPermissions {
  if (os.platform() !== "darwin") {
    const reason = "电脑操控目前只支持 macOS";
    return { supported: false, accessibility: { ok: false, reason }, screenRecording: { ok: false, reason } };
  }
  let accessibility: ComputerPermissions["accessibility"];
  let frontApp: string | undefined;
  try {
    frontApp = frontAppBundleId();
    accessibility = { ok: true };
  } catch (err) {
    accessibility = { ok: false, reason: err instanceof Error ? err.message : String(err) };
  }

  let screenRecording: ComputerPermissions["screenRecording"];
  const probe = path.join(os.tmpdir(), `myagent-perm-${Date.now()}.png`);
  try {
    execFileSync("screencapture", ["-x", probe], { timeout: 20_000 });
    const size = fs.existsSync(probe) ? fs.statSync(probe).size : 0;
    if (size === 0) throw new Error("没有生成有效图片");
    screenRecording = { ok: true };
  } catch (err) {
    screenRecording = {
      ok: false,
      reason: `截屏失败（可能缺少「屏幕录制」权限）: ${(err instanceof Error ? err.message : String(err)).slice(0, 200)}`
    };
  } finally {
    fs.rmSync(probe, { force: true });
  }
  return { supported: true, accessibility, screenRecording, frontApp };
}

export function createComputerUseTools(
  taskId: string,
  requestApproval: ApprovalRequester,
  abortSignal?: AbortSignal,
  workspaceRoot?: string,
  onActivity?: (event: ComputerActivityEvent) => void
) {
  let actionSeq = 0;
  const nextActionId = () => `ca_${Date.now().toString(36)}_${++actionSeq}`;
  const getLogicalSize = () => {
    try {
      return mainDisplayLogicalSize();
    } catch {
      return { width: 1440, height: 900 };
    }
  };
  const tryCapturePreviewDataUrl = (): string | undefined => {
    try {
      const snap = testComputerScreenshot();
      return snap.dataUrl;
    } catch {
      return undefined;
    }
  };
  const emit = (ev: Omit<ComputerActivityEvent, "type" | "taskId" | "timestamp">) => {
    onActivity?.({ type: "computer.action", taskId, timestamp: Date.now(), ...ev });
  };
  const guard = () => {
    if (abortSignal?.aborted) throw new Error("任务已取消");
    assertSupported();
  };
  /** 强制审批：不经人工确认不执行任何动作 */
  const approve = async (
    actionId: string,
    actionType: ComputerActionType,
    summary: string,
    command: string,
    meta: {
      frontApp: string;
      reason?: string;
      x?: number;
      y?: number;
      text?: string;
      keys?: string;
      direction?: "up" | "down";
      amount?: number;
      logicalWidth?: number;
      logicalHeight?: number;
    }
  ) => {
    emit({ actionId, actionType, status: "awaiting_approval", summary, ...meta });
    const decision = await requestApproval({
      taskId,
      riskLevel: "high",
      actionType,
      summary,
      payload: {
        command,
        frontApp: meta.frontApp,
        x: meta.x,
        y: meta.y,
        text: meta.text,
        keys: meta.keys,
        direction: meta.direction,
        amount: meta.amount,
        reason: meta.reason,
        source: "agent"
      }
    });
    if (!decision.approved) {
      const msg = decision.feedback ? `用户拒绝该动作，并给出意见：${decision.feedback}` : "用户拒绝了该电脑操控动作";
      emit({ actionId, actionType, status: "failed", summary, error: msg, ...meta });
      throw new Error(msg);
    }
    emit({ actionId, actionType, status: "running", summary, ...meta });
  };

  return {
    "computer.screenshot": tool({
      description:
        "截取当前屏幕，返回文件路径、画面描述与（支持的模型可直接看到的）截图内容。" +
        "需要看画面时先截屏再决定点哪里；画面描述由视觉通道生成，所有模型都能读到。",
      parameters: z.object({ reason: z.string().optional().default("查看当前屏幕").describe("为什么要截屏（可选）") }),
      execute: async ({ reason: rawReason }) => {
        const reason = rawReason?.trim() || "查看当前屏幕";
        guard();
        const frontApp = assertFrontAppAllowed();
        const actionId = nextActionId();
        const logical = getLogicalSize();
        const summary = `截屏（${frontApp}）: ${reason}`;
        await approve(actionId, "computer.screenshot", summary, "screencapture -x", {
          frontApp,
          reason,
          logicalWidth: logical.width,
          logicalHeight: logical.height
        });
        const dir = workspaceRoot ? path.join(workspaceRoot, ".myagent-computer") : path.join(os.tmpdir(), "myagent-computer");
        fs.mkdirSync(dir, { recursive: true });
        const file = path.join(dir, `shot-${Date.now()}.png`);
        captureScreen(file);
        const preview = downscaleForModel(file, engineSettings.get().computerUse.screenshotMaxEdge);
        const screenshotDataUrl = `data:image/jpeg;base64,${fs.readFileSync(preview).toString("base64")}`;

        // 截屏完成后立刻推送预览帧到小窗，不必等视觉模型分析结束
        emit({
          actionId,
          actionType: "computer.screenshot",
          status: "running",
          frontApp,
          summary,
          reason,
          logicalWidth: logical.width,
          logicalHeight: logical.height,
          screenshotDataUrl
        });

        // 画面描述：OpenAI 兼容通道会把工具结果当纯 JSON 传回模型（丢掉图片），
        // 这段文字是所有通道都看得到的画面信息；失败时明确说明原因而不是静默返回空画面。
        let description = "";
        let visionError: string | undefined;
        try {
          description = await analyzeImages(
            [{ filePath: preview, mimeType: "image/jpeg", name: "screen.jpg" }],
            `截屏原因：${reason}。请描述屏幕上当前可见的窗口、界面元素与关键内容，并指出可点击区域的大致坐标。`,
            abortSignal
          );
        } catch (err) {
          visionError = `视觉通道不可用，模型看不到画面: ${(err instanceof Error ? err.message : String(err)).slice(0, 200)}`;
        }
        emit({
          actionId,
          actionType: "computer.screenshot",
          status: "completed",
          frontApp,
          summary,
          reason,
          logicalWidth: logical.width,
          logicalHeight: logical.height,
          screenshotDataUrl,
          description
        });
        return { filePath: file, previewPath: preview, bytes: fs.statSync(file).size, frontApp, description, visionError };
      },
      // 支持「工具结果带图」的模型（Anthropic 等）直接拿到截图；其余通道靠上面的 description
      experimental_toToolResultContent: (result: { previewPath: string; description: string; visionError?: string }) => {
        const { previewPath, ...rest } = result;
        return [
          { type: "text" as const, text: JSON.stringify(rest) },
          { type: "image" as const, data: fs.readFileSync(previewPath).toString("base64"), mimeType: "image/jpeg" }
        ];
      }
    }),

    "computer.click": tool({
      description: "在屏幕坐标 (x, y) 处点击鼠标左键（逻辑像素，原点在左上角）",
      parameters: z.object({
        x: z.number().describe("横坐标"),
        y: z.number().describe("纵坐标"),
        reason: z.string().optional().default("点击界面元素").describe("为什么要点这里（可选）")
      }),
      execute: async ({ x, y, reason: rawReason }) => {
        const reason = rawReason?.trim() || "点击界面元素";
        guard();
        const frontApp = assertFrontAppAllowed();
        const actionId = nextActionId();
        const logical = getLogicalSize();
        const summary = `点击 (${Math.round(x)}, ${Math.round(y)})（${frontApp}）: ${reason}`;
        const meta = { frontApp, reason, x, y, logicalWidth: logical.width, logicalHeight: logical.height };
        await approve(actionId, "computer.click", summary, `click at {${Math.round(x)}, ${Math.round(y)}}`, meta);
        osascript(`tell application "System Events" to click at {${Math.round(x)}, ${Math.round(y)}}`);
        emit({
          actionId,
          actionType: "computer.click",
          status: "completed",
          summary,
          ...meta,
          screenshotDataUrl: tryCapturePreviewDataUrl()
        });
        return { clicked: { x, y }, frontApp };
      }
    }),

    "computer.type": tool({
      description: "在当前焦点输入框里输入一段文本",
      parameters: z.object({
        text: z.string().describe("要输入的文本"),
        reason: z.string().optional().default("输入文本").describe("为什么要输入（可选）")
      }),
      execute: async ({ text, reason: rawReason }) => {
        const reason = rawReason?.trim() || "输入文本";
        guard();
        const frontApp = assertFrontAppAllowed();
        const actionId = nextActionId();
        const logical = getLogicalSize();
        const summary = `输入文本（${frontApp}）: ${reason}`;
        const meta = { frontApp, reason, text, logicalWidth: logical.width, logicalHeight: logical.height };
        await approve(actionId, "computer.type", summary, `keystroke "${text.slice(0, 60)}"`, meta);
        osascript(`tell application "System Events" to keystroke "${escapeAppleScript(text)}"`);
        emit({
          actionId,
          actionType: "computer.type",
          status: "completed",
          summary,
          ...meta,
          screenshotDataUrl: tryCapturePreviewDataUrl()
        });
        return { typed: text.length, frontApp };
      }
    }),

    "computer.keys": tool({
      description:
        "发送组合键，例如 cmd+c、cmd+shift+p、return、escape、tab、up/down/left/right、pagedown、pageup",
      parameters: z.object({
        keys: z.string().describe("按键组合，用 + 连接"),
        reason: z.string().optional().default("发送组合键").describe("为什么要按这个组合键（可选）")
      }),
      execute: async ({ keys, reason: rawReason }) => {
        const reason = rawReason?.trim() || "发送组合键";
        guard();
        const frontApp = assertFrontAppAllowed();
        const actionId = nextActionId();
        const logical = getLogicalSize();
        const script = keysScript(keys);
        const summary = `按键 ${keys}（${frontApp}）: ${reason}`;
        const meta = { frontApp, reason, keys, logicalWidth: logical.width, logicalHeight: logical.height };
        await approve(actionId, "computer.keys", summary, script, meta);
        osascript(`tell application "System Events" to ${script}`);
        emit({
          actionId,
          actionType: "computer.keys",
          status: "completed",
          summary,
          ...meta,
          screenshotDataUrl: tryCapturePreviewDataUrl()
        });
        return { keys, frontApp };
      }
    }),

    "computer.scroll": tool({
      description: "在当前窗口向上 / 向下滚动（按方向键模拟，amount 为滚动步数）",
      parameters: z.object({
        direction: z.enum(["up", "down"]),
        amount: z.number().int().min(1).max(50).default(5),
        reason: z.string().optional().default("滚动窗口").describe("为什么要滚动（可选）")
      }),
      execute: async ({ direction, amount, reason: rawReason }) => {
        const reason = rawReason?.trim() || "滚动窗口";
        guard();
        const frontApp = assertFrontAppAllowed();
        const actionId = nextActionId();
        const logical = getLogicalSize();
        const code = direction === "up" ? KEY_CODES.up : KEY_CODES.down;
        const summary = `向${direction === "up" ? "上" : "下"}滚动 ${amount} 步（${frontApp}）: ${reason}`;
        const meta = { frontApp, reason, direction, amount, logicalWidth: logical.width, logicalHeight: logical.height };
        await approve(actionId, "computer.scroll", summary, `key code ${code} × ${amount}`, meta);
        const script = `tell application "System Events" to repeat ${amount} times\nkey code ${code}\nend repeat`;
        osascript(script);
        emit({
          actionId,
          actionType: "computer.scroll",
          status: "completed",
          summary,
          ...meta,
          screenshotDataUrl: tryCapturePreviewDataUrl()
        });
        return { direction, amount, frontApp };
      }
    })
  };
}
