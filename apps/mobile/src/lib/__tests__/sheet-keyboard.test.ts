import assert from "node:assert/strict";
import test from "node:test";
import { resolveSheetKeyboardLayout } from "../sheet-keyboard";

const base = {
  platform: "ios",
  keyboardHeight: 0,
  windowHeight: 844,
  baselineWindowHeight: 844,
  insetsBottom: 34
};

test("键盘未弹出时面板保持原样：不上移、底部留安全区、最高 78%", () => {
  const layout = resolveSheetKeyboardLayout(base);
  assert.equal(layout.lift, 0);
  assert.equal(layout.paddingBottom, 34);
  assert.equal(layout.maxHeight, Math.round(844 * 0.78));
});

test("键盘未弹出且无安全区时底部仍留出间距", () => {
  const layout = resolveSheetKeyboardLayout({ ...base, insetsBottom: 0 });
  assert.equal(layout.paddingBottom, 16);
});

test("iOS 键盘弹出时面板整体上移键盘高度，并压缩最大高度避免顶出屏幕", () => {
  const layout = resolveSheetKeyboardLayout({ ...base, keyboardHeight: 336 });
  assert.equal(layout.lift, 336);
  assert.equal(layout.paddingBottom, 12);
  assert.equal(layout.maxHeight, 844 - 336 - 16);
  assert.ok(layout.maxHeight < 844 * 0.78);
});

test("Android 的 Modal 窗口已随键盘收缩时不再重复上移", () => {
  const layout = resolveSheetKeyboardLayout({
    ...base,
    platform: "android",
    keyboardHeight: 300,
    insetsBottom: 0,
    windowHeight: 844 - 300,
    baselineWindowHeight: 844
  });
  assert.equal(layout.lift, 0);
  assert.equal(layout.paddingBottom, 12);
  assert.equal(layout.maxHeight, Math.round((844 - 300) * 0.78));
});

test("Android 窗口未随键盘收缩时按键盘高度补偿上移", () => {
  const layout = resolveSheetKeyboardLayout({
    ...base,
    platform: "android",
    keyboardHeight: 300,
    insetsBottom: 0
  });
  assert.equal(layout.lift, 300);
  assert.equal(layout.maxHeight, 844 - 300 - 16);
});

test("极端小窗口下最大高度有下限，不会压成 0", () => {
  const layout = resolveSheetKeyboardLayout({ ...base, windowHeight: 300, keyboardHeight: 296 });
  assert.equal(layout.lift, 296);
  assert.equal(layout.maxHeight, 240);
});
