import { execFileSync } from "node:child_process";
import { expect, test } from "vitest";
import { macInputScript, parseMacKeys, type MacInput } from "./computer-macos.js";

interface EventRecord {
  type: number;
  flags: number;
  code: number;
  text: string;
  clicks: number;
  horizontal: number;
  vertical: number;
  point: { x: number; y: number };
}

// Run the actual JXA event construction with a synthetic front window. Never
// require accessibility privileges, listen to the keyboard or post an event.
function record(input: MacInput): EventRecord[] {
  const target = { bundleId: "com.example.Fixture", pid: 123, width: 800, height: 600 };
  const raw = macInputScript(target, input);
  const script = `
    ObjC.import("AppKit");
    ObjC.import("CoreGraphics");
    function front() { return { processIdentifier: 123 }; }
    function target() { return expected; }
    function windows() {
      return [{ kCGWindowOwnerPID: 123, kCGWindowAlpha: 1,
        kCGWindowBounds: { X: 10, Y: 10, Width: 500, Height: 400 } }];
    }
    const events = [];
    function post(event) {
      const field = key => Number($.CGEventGetIntegerValueField(event, key));
      events.push({ type: $.CGEventGetType(event), flags: Number($.CGEventGetFlags(event)),
        code: field($.kCGKeyboardEventKeycode), point: $.CGEventGetLocation(event),
        text: a.kind === "type" ? $.NSEvent.eventWithCGEvent(event).characters.js : "",
        clicks: field($.kCGMouseEventClickState), vertical: field($.kCGScrollWheelEventDeltaAxis1),
        horizontal: field($.kCGScrollWheelEventDeltaAxis2) });
    }
  ` + raw.slice(raw.indexOf("const expected = "))
    .replace("$.AXIsProcessTrusted()", "true")
    .replace("const post = event => $.CGEventPost($.kCGHIDEventTap, event);", "")
    .replace("JSON.stringify(true);", "JSON.stringify(events);");
  expect(script).not.toContain("CGEventPost");
  return JSON.parse(execFileSync("/usr/bin/osascript", ["-l", "JavaScript", "-"], {
    input: script, encoding: "utf8", stdio: "pipe", timeout: 5000
  }));
}

test.skipIf(process.platform !== "darwin")("macOS creates Unicode and modified key events without posting", () => {
  const text = "中文输入\n" + "x".repeat(14) + "😀\"\\";
  const typed = record({ kind: "type", text });
  expect(typed.map(e => e.type)).toEqual([10, 11, 10, 11]);
  expect(typed.filter(e => e.type === 10).map(e => e.text).join("")).toEqual(text);
  const shortcut = record(parseMacKeys("cmd+shift+p"));
  expect(shortcut.map(e => [e.type, e.code, e.flags])).toEqual([[10, 35, 1179648], [11, 35, 1179648]]);
});

test.skipIf(process.platform !== "darwin")("macOS creates pointer, drag and two-axis wheel events without posting", () => {
  const point = { x: 80, y: 100 };
  expect(record({ kind: "move", ...point })).toMatchObject([{ type: 5, point }]);
  const double = record({ kind: "click", ...point, button: "right", clicks: 2 });
  expect(double.slice(1).map(e => [e.type, e.clicks])).toEqual([[3, 1], [4, 1], [3, 2], [4, 2]]);
  const drag = record({ kind: "drag", ...point, toX: 200, toY: 125 });
  expect(drag.map(e => e.type)).toEqual([5, 1, ...Array(24).fill(6), 2]);
  expect(drag.at(-1)?.point).toEqual({ x: 200, y: 125 });
  expect(record({ kind: "scroll", ...point, direction: "left", amount: 5 }).at(-1))
    .toMatchObject({ type: 22, horizontal: 5, vertical: 0 });
  expect(record({ kind: "scroll", ...point, direction: "down", amount: 7 }).at(-1))
    .toMatchObject({ type: 22, vertical: -7, horizontal: 0 });
  expect(() => record({ kind: "move", x: 600, y: 100 })).toThrow(/可见区域/);
}, 12_000);
