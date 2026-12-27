import assert from "node:assert/strict";
import { test } from "node:test";
import { aspectFitRect, screenPointToDesktop } from "../screen-coordinates";

const shot = { width: 2560, height: 1440, logicalWidth: 1280, logicalHeight: 720 };

test("aspectFitRect 在宽屏容器中上下留白并居中", () => {
  const rect = aspectFitRect({ width: 400, height: 800 }, { width: 16, height: 9 })!;
  assert.ok(rect);
  assert.equal(rect.width, 400);
  assert.equal(rect.height, 225);
  assert.equal(rect.x, 0);
  assert.equal(rect.y, 287.5);
});

test("图片左上角与右下角映射到桌面逻辑边界", () => {
  const container = { width: 400, height: 800 };
  assert.deepEqual(screenPointToDesktop({ x: 0, y: 287.5 }, container, shot), { x: 0, y: 0 });
  assert.deepEqual(screenPointToDesktop({ x: 400, y: 512.5 }, container, shot), { x: 1279, y: 719 });
});

test("Retina 像素尺寸不影响逻辑坐标，中心保持中心", () => {
  const point = screenPointToDesktop({ x: 200, y: 400 }, { width: 400, height: 800 }, shot);
  assert.deepEqual(point, { x: 640, y: 360 });
});

test("点击留白、非法尺寸和图片外区域返回 null", () => {
  const container = { width: 400, height: 800 };
  assert.equal(screenPointToDesktop({ x: 200, y: 100 }, container, shot), null);
  assert.equal(screenPointToDesktop({ x: -1, y: 400 }, container, shot), null);
  assert.equal(screenPointToDesktop({ x: 10, y: 10 }, { width: 0, height: 0 }, shot), null);
});

test("竖屏图片在横向容器中左右留白也能正确映射", () => {
  const portrait = { width: 1170, height: 2532, logicalWidth: 390, logicalHeight: 844 };
  const rect = aspectFitRect({ width: 800, height: 400 }, portrait)!;
  assert.ok(rect.x > 0);
  assert.equal(rect.height, 400);
  const center = screenPointToDesktop({ x: 400, y: 200 }, { width: 800, height: 400 }, portrait);
  assert.deepEqual(center, { x: 195, y: 422 });
});
