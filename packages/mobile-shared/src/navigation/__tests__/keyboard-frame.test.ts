import assert from "node:assert/strict";
import test from "node:test";
import { keyboardOverlap, nearEnd } from "../keyboard-frame";

test("iPhone task and group threads reserve the home indicator only once", () => {
  const frame = { height: 337, screenY: 515, width: 393 };
  assert.equal(keyboardOverlap(852, 393, 34, frame), 303);
  assert.equal(keyboardOverlap(852, 393, 0, frame), 337);
  assert.equal(keyboardOverlap(667, 375, 0, { height: 260 }), 260);
});
test("keyboard changes, interactive dismissal and floating keyboards", () => {
  const measure = (y: number) => keyboardOverlap(852, 393, 34, { height: 353, screenY: y });
  assert.deepEqual([499, 550, 790, 852].map(measure), [319, 268, 28, 0]);
  assert.equal(keyboardOverlap(852, 393, 34), 0);
  assert.equal(keyboardOverlap(1024, 768, 20, { width: 320, height: 270, screenY: 590 }), 0);
  assert.equal(keyboardOverlap(1024, 768, 20, { width: 768, height: 270, screenY: 510 }), 0);
});
test("a viewport resize alone must not be treated as scrolling away from the latest message", () => {
  assert.equal(nearEnd(1200, 650, 550, 64), true);
  assert.equal(nearEnd(1200, 347, 853, 64), true);
  assert.equal(nearEnd(1200, 347, 510, 64), false);
  assert.equal(nearEnd(75, 347, 0, 64), true);
});
