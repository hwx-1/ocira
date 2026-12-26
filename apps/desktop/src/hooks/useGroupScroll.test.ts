import { afterEach, expect, it, vi } from "vitest";
import { followGroupContent } from "./useGroupScroll";

afterEach(() => vi.unstubAllGlobals());

it("stops following on the first upward gesture, including inside the old 80px threshold", () => {
  let resize = () => {};
  const disconnect = vi.fn();
  vi.stubGlobal("ResizeObserver", class {
    constructor(cb: () => void) { resize = cb; }
    observe() {}
    disconnect = disconnect;
  });
  const el = Object.assign(new EventTarget(), { scrollTop: 0, clientHeight: 300, scrollHeight: 700 });
  const pins: boolean[] = [];
  const node = el as unknown as HTMLElement;
  const control = followGroupContent(node, node, true, pin => pins.push(pin));
  expect(el.scrollTop).toBe(400);
  el.dispatchEvent(Object.assign(new Event("wheel"), { deltaY: -3 }));
  el.scrollHeight = 710;
  resize();
  expect(el.scrollTop).toBe(400);
  el.scrollTop = 397;
  el.dispatchEvent(new Event("scroll"));
  el.scrollHeight = 900;
  resize();
  expect(el.scrollTop).toBe(397);
  el.scrollTop = 600;
  el.dispatchEvent(new Event("scroll"));
  el.scrollHeight = 1300;
  resize();
  expect(el.scrollTop).toBe(1000);
  el.scrollTop = 955;
  el.dispatchEvent(new Event("scroll"));
  control.jump();
  expect(control.dispose()).toEqual({ pinned: true, top: 1000 });
  expect(pins).toEqual([false, true, false, true]);
  expect(disconnect).toHaveBeenCalledOnce();
});
