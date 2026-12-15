/**
 * 原生窗口外框（macOS 红绿灯 + 标题栏 / 窗口底色）与应用主题统一。
 *
 * Tauri 侧窗口用 `titleBarStyle: "Overlay"` + `hiddenTitle`（见 src-tauri/tauri.conf.json）：
 * 系统标题栏变成覆盖在 webview 之上的透明层，不再有系统绘制的浅色条与「Ocira Desktop Workspace」
 * 标题文字，顶部那条区域完全由应用自己画——侧栏、主面板各自的背景一路铺到窗口最顶端，
 * 红绿灯直接浮在侧栏上（Codex / DeepSeek Harness 同款做法）。
 *
 * 这里负责三件事：
 *  1. 在 <html> 打 `data-titlebar-overlay` → codex.css 给各主面板顶部留出红绿灯的安全高度，
 *     并把 `--titlebar-inset` 按界面缩放（--ui-zoom）折算，缩放后依然贴着红绿灯下沿；
 *  2. 把当前主题的 --bg-main 同步给原生窗口 → 深色主题下启动 / 缩放窗口不再闪白；
 *  3. 约定拖拽区属性：各主面板根元素挂 `data-tauri-drag-region`，由 Tauri 注入的脚本接管，
 *     空白处按住即可拖动窗口（点按钮等可交互元素不会触发拖拽）。
 */

import { getCurrentWindow } from "@tauri-apps/api/window";

const isTauri = typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
const isMacOS = typeof navigator !== "undefined" && /Mac|iPhone|iPad/.test(navigator.userAgent);

/** 原生标题栏是否以透明覆盖层形式浮在 webview 之上（等于 tauri.conf.json 里的 Overlay） */
export const TITLEBAR_OVERLAY = isTauri && isMacOS;

/** 上一次同步给原生窗口的背景色，避免主题没变时反复跨进程调用 */
let appliedBackground: string | null = null;

type RgbTuple = [number, number, number];

function clampChannel(value: number): number {
  return Math.max(0, Math.min(255, Math.round(value)));
}

/** 浏览器规范化后的颜色串 → RGB 三元组（getComputedStyle 可能给 rgb() 或 color(srgb …)） */
function readNormalizedColor(normalized: string): RgbTuple | null {
  const rgb = /rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)/i.exec(normalized);
  if (rgb) return [clampChannel(Number(rgb[1])), clampChannel(Number(rgb[2])), clampChannel(Number(rgb[3]))];
  const srgb = /color\(\s*srgb\s+([\d.]+)\s+([\d.]+)\s+([\d.]+)/i.exec(normalized);
  if (srgb) {
    return [
      clampChannel(Number(srgb[1]) * 255),
      clampChannel(Number(srgb[2]) * 255),
      clampChannel(Number(srgb[3]) * 255)
    ];
  }
  return null;
}

/** 借浏览器把 hsl() / oklch() / color-mix() / 颜色名等写法规范成 rgb()；不认识的写法返回 null */
function normalizeWithDom(value: string): string | null {
  if (typeof document === "undefined" || !document.body) return null;
  const probe = document.createElement("span");
  probe.style.cssText = "position:absolute;visibility:hidden;pointer-events:none";
  probe.style.color = value;
  // 浏览器不认识的颜色写法赋值后仍是空串，直接放弃
  if (!probe.style.color) return null;
  document.body.appendChild(probe);
  const computed = getComputedStyle(probe).color;
  probe.remove();
  return computed || null;
}

/**
 * 把主题里的背景色写法解析成 Tauri 能接受的 [r,g,b]（原生侧只认 hex 或 RGB 数组，
 * 而主题允许任意 CSS 颜色，包括 color-mix()）。
 */
export function cssColorToRgb(
  value: string | null | undefined,
  normalize: (input: string) => string | null = normalizeWithDom
): RgbTuple | null {
  const text = (value ?? "").trim();
  if (!text) return null;
  const hex = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(text);
  if (hex) {
    const digits = hex[1].length === 3 ? hex[1].replace(/./g, (char) => char + char) : hex[1];
    return [
      Number.parseInt(digits.slice(0, 2), 16),
      Number.parseInt(digits.slice(2, 4), 16),
      Number.parseInt(digits.slice(4, 6), 16)
    ];
  }
  const direct = readNormalizedColor(text);
  if (direct) return direct;
  const normalized = normalize(text);
  return normalized ? readNormalizedColor(normalized) : null;
}

/**
 * 主题（--bg-main）变化时调用：给 <html> 打上悬浮标题栏标记，并把窗口底色同步成同一颜色。
 * 仅 macOS 留出标题栏空间，浏览器预览不调用原生接口。
 */
export function applyWindowChrome(options: { overlay?: boolean; background?: string } = {}): void {
  const overlay = options.overlay ?? TITLEBAR_OVERLAY;
  if (typeof document === "undefined") return;
  const root = document.documentElement;
  if (overlay) root.dataset.titlebarOverlay = "true";
  else delete root.dataset.titlebarOverlay;
  if (!isTauri) return;
  // 内置主题的 palette.background 为空；回读 CSS 实际值，恢复默认主题也要覆盖上次的自定义色。
  const rgb = cssColorToRgb(options.background?.trim() || getComputedStyle(root).backgroundColor);
  if (!rgb) return;
  const key = rgb.join(",");
  if (key === appliedBackground) return;
  appliedBackground = key;
  // 窗口底色只影响「webview 还没画出来」的那一瞬间，失败也不该打断主题应用
  void getCurrentWindow()
    .setBackgroundColor(rgb)
    .catch(() => {
      if (appliedBackground === key) appliedBackground = null;
    });
}

/** 仅供测试：清空「已同步过的背景色」记忆 */
export function resetWindowChromeForTests(): void {
  appliedBackground = null;
}
