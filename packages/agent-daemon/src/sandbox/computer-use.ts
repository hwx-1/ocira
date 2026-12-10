import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { tool } from "ai";
import { z } from "zod";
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

type ApprovalRequester = (params: {
  taskId: string;
  riskLevel: "medium" | "high";
  actionType: ComputerActionType;
  summary: string;
  payload: { command?: string };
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

/** 当前前台应用 bundle id；未在白名单里直接拒绝 */
function assertFrontAppAllowed(): string {
  const { computerUse } = engineSettings.get();
  const bundleId = frontAppBundleId();
  if (!computerUse.allowedApps.includes(bundleId)) {
    throw new Error(`当前前台应用未授权: ${bundleId}（在设置页「电脑操控」的白名单里加入）`);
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

export interface ComputerPermissions {
  supported: boolean;
  /** 辅助功能：osascript 读前台应用 / 模拟键鼠都依赖它 */
  accessibility: { ok: boolean; reason?: string };
  /** 屏幕录制：screencapture 依赖它 */
  screenRecording: { ok: boolean; reason?: string };
  frontApp?: string;
}

/**
 * 权限自检（设置页「电脑操控 → 一键测试」）：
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
  workspaceRoot?: string
) {
  const guard = () => {
    if (abortSignal?.aborted) throw new Error("任务已取消");
    assertSupported();
  };
  /** 强制审批：不经人工确认不执行任何动作 */
  const approve = async (actionType: ComputerActionType, summary: string, command: string) => {
    const decision = await requestApproval({
      taskId,
      riskLevel: "high",
      actionType,
      summary,
      payload: { command }
    });
    if (!decision.approved) {
      throw new Error(decision.feedback ? `用户拒绝该动作，并给出意见：${decision.feedback}` : "用户拒绝了该电脑操控动作");
    }
  };

  return {
    "computer.screenshot": tool({
      description:
        "截取当前屏幕，返回文件路径、画面描述与（支持的模型可直接看到的）截图内容。" +
        "需要看画面时先截屏再决定点哪里；画面描述由视觉通道生成，所有模型都能读到。",
      parameters: z.object({ reason: z.string().describe("为什么要截屏") }),
      execute: async ({ reason }) => {
        guard();
        const frontApp = assertFrontAppAllowed();
        await approve("computer.screenshot", `截屏（${frontApp}）: ${reason}`, "screencapture -x");
        const dir = workspaceRoot ? path.join(workspaceRoot, ".myagent-computer") : path.join(os.tmpdir(), "myagent-computer");
        fs.mkdirSync(dir, { recursive: true });
        const file = path.join(dir, `shot-${Date.now()}.png`);
        captureScreen(file);
        const preview = downscaleForModel(file);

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
        reason: z.string().describe("为什么要点这里")
      }),
      execute: async ({ x, y, reason }) => {
        guard();
        const frontApp = assertFrontAppAllowed();
        await approve("computer.click", `点击 (${x}, ${y})（${frontApp}）: ${reason}`, `click at {${Math.round(x)}, ${Math.round(y)}}`);
        osascript(`tell application "System Events" to click at {${Math.round(x)}, ${Math.round(y)}}`);
        return { clicked: { x, y }, frontApp };
      }
    }),

    "computer.type": tool({
      description: "在当前焦点输入框里输入一段文本",
      parameters: z.object({
        text: z.string().describe("要输入的文本"),
        reason: z.string().describe("为什么要输入")
      }),
      execute: async ({ text, reason }) => {
        guard();
        const frontApp = assertFrontAppAllowed();
        await approve("computer.type", `输入文本（${frontApp}）: ${reason}`, `keystroke "${text.slice(0, 60)}"`);
        osascript(`tell application "System Events" to keystroke "${escapeAppleScript(text)}"`);
        return { typed: text.length, frontApp };
      }
    }),

    "computer.keys": tool({
      description:
        "发送组合键，例如 cmd+c、cmd+shift+p、return、escape、tab、up/down/left/right、pagedown、pageup",
      parameters: z.object({
        keys: z.string().describe("按键组合，用 + 连接"),
        reason: z.string().describe("为什么要按这个组合键")
      }),
      execute: async ({ keys, reason }) => {
        guard();
        const frontApp = assertFrontAppAllowed();
        const script = keysScript(keys);
        await approve("computer.keys", `按键 ${keys}（${frontApp}）: ${reason}`, script);
        osascript(`tell application "System Events" to ${script}`);
        return { keys, frontApp };
      }
    }),

    "computer.scroll": tool({
      description: "在当前窗口向上 / 向下滚动（按方向键模拟，amount 为滚动步数）",
      parameters: z.object({
        direction: z.enum(["up", "down"]),
        amount: z.number().int().min(1).max(50).default(5),
        reason: z.string().describe("为什么要滚动")
      }),
      execute: async ({ direction, amount, reason }) => {
        guard();
        const frontApp = assertFrontAppAllowed();
        const code = direction === "up" ? KEY_CODES.up : KEY_CODES.down;
        await approve(
          "computer.scroll",
          `向${direction === "up" ? "上" : "下"}滚动 ${amount} 步（${frontApp}）: ${reason}`,
          `key code ${code} × ${amount}`
        );
        const script = `tell application "System Events" to repeat ${amount} times\nkey code ${code}\nend repeat`;
        osascript(script);
        return { direction, amount, frontApp };
      }
    })
  };
}
