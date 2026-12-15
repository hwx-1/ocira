import { afterEach, expect, test, vi } from "vitest";
import { applyWindowChrome, cssColorToRgb, TITLEBAR_OVERLAY } from "./window-chrome";

const setBackgroundColor = vi.hoisted(() => vi.fn().mockResolvedValue(undefined));
vi.mock("@tauri-apps/api/window", () => ({ getCurrentWindow: () => ({ setBackgroundColor }) }));

afterEach(() => {
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

test("解析 hex 短写与长写背景色", () => {
  expect(cssColorToRgb("#123")).toEqual([17, 34, 51]);
  expect(cssColorToRgb("  #1f2e3d ")).toEqual([31, 46, 61]);
});

test("解析 rgb()/rgba() 与 color(srgb) 写法", () => {
  expect(cssColorToRgb("rgb(24, 25, 28)")).toEqual([24, 25, 28]);
  expect(cssColorToRgb("rgba(24, 25, 28, 0.8)")).toEqual([24, 25, 28]);
  expect(cssColorToRgb("color(srgb 0.1 0.2 0.4)")).toEqual([26, 51, 102]);
});

test("不认识的颜色写法交给浏览器规范化，仍不认识则放弃", () => {
  expect(cssColorToRgb("hsl(210 10% 10%)", () => "rgb(23, 26, 29)")).toEqual([23, 26, 29]);
  expect(cssColorToRgb("color-mix(in srgb, black 80%, white)", () => "rgb(51, 51, 51)")).toEqual([51, 51, 51]);
  expect(cssColorToRgb("不是颜色", () => null)).toBeNull();
  expect(cssColorToRgb("", () => null)).toBeNull();
  expect(cssColorToRgb(null)).toBeNull();
});

test("悬浮标题栏下给 <html> 打标记，关闭时不留标记", () => {
  const dataset: Record<string, string> = {};
  vi.stubGlobal("document", { documentElement: { dataset } });

  applyWindowChrome({ overlay: true, background: "#111111" });
  expect(dataset.titlebarOverlay).toBe("true");

  applyWindowChrome({ overlay: false, background: "#111111" });
  expect(dataset.titlebarOverlay).toBeUndefined();
});

test("node / 浏览器预览下不认为是悬浮标题栏", () => {
  expect(TITLEBAR_OVERLAY).toBe(false);
});

test("原生窗口跟随内置深浅主题、切换自定义背景和恢复默认值，同色不重复同步", async () => {
  vi.resetModules();
  vi.stubGlobal("window", { __TAURI_INTERNALS__: {} });
  vi.stubGlobal("navigator", { userAgent: "Macintosh" });
  const root = { dataset: {} };
  vi.stubGlobal("document", { documentElement: root });
  const style = { backgroundColor: "rgb(24, 25, 28)" };
  vi.stubGlobal("getComputedStyle", () => style);
  const { applyWindowChrome: sync } = await import("./window-chrome");

  sync({ background: "" });
  sync({ background: "" });
  expect(root.dataset).toMatchObject({ titlebarOverlay: "true" });
  sync({ background: "#123" });
  style.backgroundColor = "rgb(255, 255, 255)";
  sync({ background: "" });
  expect(setBackgroundColor.mock.calls).toEqual([[[24, 25, 28]], [[17, 34, 51]], [[255, 255, 255]]]);
});
