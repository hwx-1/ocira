import assert from "node:assert/strict";
import test from "node:test";
import { coversBottom, dockDisplacement, keyboardMovement, keyboardPadding } from "../src/navigation/keyboard-inset";

test("a transition target cannot preempt the visible frame, including when reversing a drag", () => {
  const height = { value: 0 };
  const callbacks: Partial<Record<"onStart" | "onMove" | "onInteractive" | "onEnd", (event: { height: number }) => void>> =
    keyboardMovement(height);
  const send = (type: keyof typeof callbacks, next: number) => {
    callbacks[type]?.({ height: next });
    return height.value;
  };
  assert.deepEqual([
    send("onStart", 319), send("onMove", 64), send("onMove", 270), send("onEnd", 319),
    send("onInteractive", 195), send("onStart", 319), send("onMove", 246), send("onEnd", 319),
    send("onStart", 353), send("onEnd", 353), send("onStart", 0), send("onMove", 88), send("onEnd", 0)
  ], [0, 64, 270, 319, 195, 195, 246, 319, 319, 353, 353, 88, 0]);
});

test("native keyboard follows frame changes, interactive cancellation and the home indicator", () => {
  const frames = [0, 90, 318, 353, 262, 204, 262, 34, 0];
  assert.deepEqual(frames.map(y => keyboardPadding(y, 34)), [0, 56, 284, 319, 228, 170, 228, 0, 0]);
  assert.equal(keyboardPadding(262, 0), 262);
  assert.equal(keyboardPadding(-4, 0), 0);
});

test("the home composer stays still until the keyboard actually reaches the dock", () => {
  for (const dock of [60, 83.5, 96]) {
    for (const h of [0, 12, 50, 83.5, 120, 318, 306, 268, 318, 178, 40, 1, 0]) {
      const gap = dock - dockDisplacement(h, dock) + keyboardPadding(h, 0);
      assert.equal(gap, Math.max(h, dock));
    }
  }
});

test("floating and split iPad keyboards do not move the whole conversation", () => {
  assert.equal(coversBottom(768, 1024, { width: 322, height: 262, screenY: 630 }), false);
  assert.equal(coversBottom(768, 1024, { width: 768, height: 322, screenY: 511 }), false);
  assert.equal(coversBottom(768, 1024, { width: 322, height: 262, screenY: 762 }), false);
  assert.equal(coversBottom(768, 1024, { width: 768, height: 322, screenY: 702 }), true);
  assert.equal(coversBottom(393, 852, { width: 393, height: 318, screenY: 852 }), true);
});
