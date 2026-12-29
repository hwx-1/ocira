import { execFileSync } from "node:child_process";

export interface Point { x: number; y: number }
export interface MacTarget {
  bundleId: string;
  pid: number;
  width: number;
  height: number;
  window?: Point & { id: number; width: number; height: number };
}

export type MacInput =
  | ({ kind: "click"; button: "left" | "right" | "middle"; clicks: number } & Point)
  | ({ kind: "drag"; toX: number; toY: number } & Point)
  | ({ kind: "move" } & Point)
  | { kind: "scroll"; direction: "up" | "down" | "left" | "right"; amount: number; x?: number; y?: number }
  | { kind: "keys"; code: number; flags: number }
  | { kind: "type"; text: string };

const keyCodes: Record<string, number> = {
  a: 0, s: 1, d: 2, f: 3, h: 4, g: 5, z: 6, x: 7, c: 8, v: 9, b: 11, q: 12, w: 13,
  e: 14, r: 15, y: 16, t: 17, "1": 18, "2": 19, "3": 20, "4": 21, "6": 22, "5": 23,
  "=": 24, "9": 25, "7": 26, "-": 27, "8": 28, "0": 29, "]": 30, o: 31, u: 32, "[": 33,
  i: 34, p: 35, return: 36, enter: 36, l: 37, j: 38, "'": 39, k: 40, ";": 41, "\\": 42,
  ",": 43, "/": 44, n: 45, m: 46, ".": 47, tab: 48, space: 49, "`": 50, delete: 51, backspace: 51,
  escape: 53, esc: 53, f1: 122, f2: 120, f3: 99, f4: 118, f5: 96, f6: 97, f7: 98, f8: 100,
  f9: 101, f10: 109, f11: 103, f12: 111, home: 115, end: 119, pageup: 116, pagedown: 121,
  forwarddelete: 117, left: 123, right: 124, down: 125, up: 126
};
const flags: Record<string, number> = {
  cmd: 1 << 20, command: 1 << 20, meta: 1 << 20, shift: 1 << 17, control: 1 << 18,
  ctrl: 1 << 18, option: 1 << 19, alt: 1 << 19
};

export function parseMacKeys(keys: string): MacInput {
  const parts = keys.toLowerCase().split("+").map(part => part.trim());
  const key = parts.pop()!;
  if (!Object.hasOwn(keyCodes, key)) throw new Error("不支持的按键，请用 cmd+shift+p、return、left 等格式");
  let mask = 0;
  for (const part of parts) {
    if (!Object.hasOwn(flags, part) || (mask & flags[part])) throw new Error("组合键包含未知或重复的修饰键");
    mask |= flags[part];
  }
  return { kind: "keys", code: keyCodes[key], flags: mask };
}

// Use stdin for both the script and JSON literals. Never interpolate user text as code
// or expose it in the process list. JXA exceptions must not echo the script to the UI.
function run<T>(script: string): T {
  try {
    const result = execFileSync("/usr/bin/osascript", ["-l", "JavaScript", "-"], {
      input: script, encoding: "utf8", timeout: 12_000, stdio: ["pipe", "pipe", "pipe"]
    });
    return JSON.parse(result) as T;
  } catch (error) {
    const reason = String((error as { stderr?: string }).stderr ?? "").match(/Error: (.+?) \(-\d+\)/)?.[1];
    throw new Error(reason ?? "macOS 电脑操作失败，请检查辅助功能和屏幕录制权限");
  }
}

const inspect = `
ObjC.import("AppKit");
ObjC.import("CoreGraphics");
ObjC.import("ApplicationServices");
const workspace = $.NSWorkspace.sharedWorkspace;
const front = () => workspace.frontmostApplication;
function windows() {
  const list = $.CGWindowListCopyWindowInfo(17, 0); // on-screen, exclude desktop elements
  return ObjC.deepUnwrap(ObjC.castRefToObject(list));
}
function target() {
  const app = front(), pid = app.processIdentifier;
  const size = $.NSScreen.screens.objectAtIndex(0).frame.size;
  const w = windows().find(row => row.kCGWindowOwnerPID === pid && row.kCGWindowLayer === 0);
  const b = w && w.kCGWindowBounds;
  return {bundleId: app.bundleIdentifier.js, pid: pid, width: size.width, height: size.height,
    window: w && {id: w.kCGWindowNumber, x: b.X, y: b.Y, width: b.Width, height: b.Height}};
}
`;

export const macTarget = (): MacTarget => run(inspect + "JSON.stringify(target())");
export const macCursor = (): Point => run(inspect + "JSON.stringify($.CGEventGetLocation($.CGEventCreate(null)))");
export const macAccessibility = (): boolean => run(inspect + "JSON.stringify($.AXIsProcessTrusted())");
// JXA does not expose this CoreGraphics function without an explicit binding.
// Query the responsible app's current grant without recording a frame or prompting.
export const macScreenRecording = (): boolean => run(`
  ObjC.import("CoreGraphics");
  ObjC.bindFunction("CGPreflightScreenCaptureAccess", ["bool", []]);
  JSON.stringify($.CGPreflightScreenCaptureAccess());
`);

export function activateMacApp(bundleId: string, expectedPid?: number): MacTarget {
  // An approval may have brought Ocira to the foreground. Re-focus only the
  // original process in that case. Only an explicit activate may launch an app.
  if (expectedPid === undefined) {
    execFileSync("/usr/bin/open", ["-b", bundleId], { timeout: 10_000, stdio: "ignore" });
  }
  return run(inspect + `
    const pid = ${expectedPid ?? 0}, id = ${JSON.stringify(bundleId)};
    if (pid) {
      const app = $.NSRunningApplication.runningApplicationWithProcessIdentifier(pid);
      if (!app || app.bundleIdentifier.js !== id || !app.activateWithOptions(2))
        throw Error("无法恢复已审批的应用");
    }
    for (let i=0; i<30 && front().bundleIdentifier.js !== id; ++i) delay(0.1);
    if (front().bundleIdentifier.js !== id) throw Error("目标应用未进入前台");
    JSON.stringify(target());
  `);
}

// Kept separate so the macOS test can inspect real CGEvents without posting them.
export function macInputScript(expected: MacTarget, input: MacInput): string {
  return inspect + `
const expected = ${JSON.stringify(expected)}, a = ${JSON.stringify(input)};
if (!$.AXIsProcessTrusted()) throw Error("请在系统设置中为 Ocira 授予辅助功能权限");
function verify() {
  if (front().processIdentifier !== expected.pid) throw Error("前台应用已切换，已停止操作");
}
if (JSON.stringify(target()) !== JSON.stringify(expected)) throw Error("前台窗口或显示器已变化，请重新观察");
const cursor = $.CGEventGetLocation($.CGEventCreate(null));
const pt = a.x === undefined ? cursor : $.CGPointMake(a.x, a.y);
const post = event => $.CGEventPost($.kCGHIDEventTap, event);
function checkPoint(p, rows) {
  if (!(p.x>=0 && p.y>=0 && p.x<expected.width && p.y<expected.height))
    throw Error("坐标超出主显示器");
  const w = rows.find(row => {
    const b = row.kCGWindowBounds;
    // Dock installs a transparent, full-screen tracking window above ordinary apps.
    // Real Dock icons and menu windows must still block cross-app gestures.
    if (row.kCGWindowLayer === 20 && row.kCGWindowSharingState === 0 &&
        b.X === 0 && b.Y === 0 && b.Width === expected.width && b.Height === expected.height) {
      const owner = $.NSRunningApplication.runningApplicationWithProcessIdentifier(row.kCGWindowOwnerPID);
      if (owner.bundleIdentifier.js === "com.apple.dock") return false;
    }
    return row.kCGWindowAlpha > 0 && p.x>=b.X && p.y>=b.Y && p.x<b.X+b.Width && p.y<b.Y+b.Height;
  });
  if (!w || w.kCGWindowOwnerPID !== expected.pid) throw Error("坐标不在已批准应用的可见区域");
}
if (a.kind === "keys" || a.kind === "type") {
  ObjC.bindFunction("CGEventKeyboardSetUnicodeString", ["void", ["void *", "unsigned long", "void *"]]);
  function key(code, flags, text) {
    verify();
    const down = $.CGEventCreateKeyboardEvent(null,code,true), up = $.CGEventCreateKeyboardEvent(null,code,false);
    $.CGEventSetFlags(down,flags);
    $.CGEventSetFlags(up,flags);
    if (text) {
      const data = $(text).dataUsingEncoding($.NSUTF16LittleEndianStringEncoding);
      $.CGEventKeyboardSetUnicodeString(down,text.length,data.bytes);
      $.CGEventKeyboardSetUnicodeString(up,text.length,data.bytes);
    }
    post(down);
    post(up);
  }
  if (a.kind === "keys") key(a.code,a.flags);
  else {
    let chunk = "";
    for (const c of a.text) {
      if (chunk.length+c.length>20) { key(0,0,chunk); chunk=""; delay(0.01); }
      chunk+=c;
    }
    if (chunk) key(0,0,chunk);
  }
} else {
  const rows = windows();
  checkPoint(pt,rows);
  const path = [];
  if (a.kind === "drag") {
    for (let i=1;i<=24;i++) {
      const p=$.CGPointMake(pt.x+(a.toX-pt.x)*i/24,pt.y+(a.toY-pt.y)*i/24);
      checkPoint(p,rows);
      path.push(p);
    }
  }
  verify();
  const mouse=(type,p,button)=>$.CGEventCreateMouseEvent(null,type,p,button);
  if (a.x !== undefined) post(mouse($.kCGEventMouseMoved,pt,0));
  if (a.kind === "click") {
    const right=a.button==="right", middle=a.button==="middle", btn=right?1:middle?2:0;
    for (let i=1;i<=a.clicks;i++) {
      verify();
      const down=mouse(right?3:middle?25:1,pt,btn), up=mouse(right?4:middle?26:2,pt,btn);
      $.CGEventSetIntegerValueField(down,$.kCGMouseEventClickState,i);
      $.CGEventSetIntegerValueField(up,$.kCGMouseEventClickState,i);
      post(down); post(up);
    }
  } else if (a.kind === "drag") {
    let last=pt;
    post(mouse($.kCGEventLeftMouseDown,pt,0));
    try {
      for (const p of path) {
        delay(0.015);
        verify();
        last=p;
        post(mouse($.kCGEventLeftMouseDragged,p,0));
      }
    } finally { post(mouse($.kCGEventLeftMouseUp,last,0)); }
  } else if (a.kind === "scroll") {
    const vertical=a.direction==="up"?a.amount:a.direction==="down"?-a.amount:0;
    const horizontal=a.direction==="left"?a.amount:a.direction==="right"?-a.amount:0;
    const wheel=$.CGEventCreateScrollWheelEvent(null,$.kCGScrollEventUnitLine,2,vertical,0);
    if (horizontal) $.CGEventSetIntegerValueField(wheel,$.kCGScrollWheelEventDeltaAxis2,horizontal);
    $.CGEventSetLocation(wheel,pt);
    post(wheel);
  }
}
JSON.stringify(true);
`;
}

export function sendMacInput(target: MacTarget, input: MacInput) {
  run(macInputScript(target, input));
}
