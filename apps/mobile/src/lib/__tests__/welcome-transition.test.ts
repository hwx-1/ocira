import assert from "node:assert/strict";
import test from "node:test";
import { WELCOME_COPY, WELCOME_LETTERING } from "../welcome-lettering";
import { createWelcomeClock, dismissWelcome, INITIAL_WELCOME, syncWelcomeAccount, WELCOME_END, WELCOME_HOLD_UNTIL, WELCOME_PLAY_LIMIT, WELCOME_REDUCED_END, WELCOME_STEPS } from "../welcome-transition";

test("冷启动或新登录欢迎，刷新同一账号不会重播，退出重登会重播", () => {
  const first = syncWelcomeAccount(INITIAL_WELCOME, "a");
  assert.equal(first.dismissed, false);
  const settled = dismissWelcome(first, "a");
  assert.equal(syncWelcomeAccount(settled, "a"), settled);
  assert.equal(syncWelcomeAccount(syncWelcomeAccount(settled, null), "a").dismissed, false);
});
test("旧账号动画回调不会关闭新账号欢迎动画", () => {
  const b = syncWelcomeAccount(INITIAL_WELCOME, "b");
  assert.equal(dismissWelcome(b, "a"), b);
});
test("准确三行排版与收笔后留白", () => {
  assert.deepEqual(WELCOME_LETTERING.map((line) => line.word), ["welcome", "to", "orica"]);
  assert.equal(WELCOME_COPY, WELCOME_LETTERING.map((line) => line.word).join(" "));
  for (const row of WELCOME_STEPS) assert.ok(row.start + row.draw + row.marks < WELCOME_HOLD_UNTIL);
  assert.ok(WELCOME_END > WELCOME_HOLD_UNTIL);
});

function frameDriver(t: import("node:test").TestContext) {
  const frames = new Map<number, (now: number) => void>();
  let id = 0;
  const previous = [globalThis.requestAnimationFrame, globalThis.cancelAnimationFrame] as const;
  t.mock.timers.enable({ apis: ["setTimeout"] });
  globalThis.requestAnimationFrame = (fn) => {
    frames.set(++id, fn);
    return id;
  };
  globalThis.cancelAnimationFrame = (key) => { frames.delete(key); };
  t.after(() => {
    [globalThis.requestAnimationFrame, globalThis.cancelAnimationFrame] = previous;
  });
  return {
    step(now: number) {
      const callbacks = [...frames.values()];
      frames.clear();
      callbacks.forEach((cb) => cb(now));
    },
    pending() { return frames.size; }
  };
}

test("模块、路由与布局等待不消耗笔画时间；慢帧不断词，切后台再回前台续播", (t) => {
  const frames = frameDriver(t);
  const clock = createWelcomeClock();
  const samples: number[] = [];
  let finished = 0;
  const play = () => clock.play(false, (ms) => samples.push(ms), () => { finished++; });
  t.mock.timers.tick(2_900);
  const pause = play();
  frames.step(2_900);
  frames.step(2_916);
  assert.deepEqual(samples, [0, 16]);
  frames.step(4_916);
  const before = samples.at(-1)!;
  assert.ok(before > 16 && before < WELCOME_STEPS[1].start);
  pause();
  assert.equal(frames.pending(), 0);
  t.mock.timers.tick(30_000);
  assert.equal(finished, 0);
  play();
  frames.step(34_916);
  assert.equal(samples.at(-1), before);
  for (let ms = 16; ms < WELCOME_END - before; ms += 16) frames.step(34_916 + ms);
  assert.equal(finished, 0);
  frames.step(34_916 + WELCOME_END - before);
  assert.equal(samples.at(-1), WELCOME_END);
  assert.equal(frames.pending(), 0);
  t.mock.timers.tick(WELCOME_PLAY_LIMIT);
  assert.equal(finished, 1);
});

test("减弱动态效果仅静态停留；中途开启后即使再切换也不重绘", (t) => {
  const frames = frameDriver(t);
  const clock = createWelcomeClock();
  let finished = 0;
  const play = (reduced: boolean) => clock.play(reduced, () => assert.fail("不应播放笔画"), () => { finished++; });
  const pause = play(true);
  frames.step(0);
  frames.step(50);
  pause();
  play(false);
  frames.step(5000);
  for (let ms = 50; ms < WELCOME_REDUCED_END - 50; ms += 50) frames.step(5000 + ms);
  assert.equal(finished, 0);
  frames.step(5000 + WELCOME_REDUCED_END - 50);
  assert.equal(finished, 1);
});

test("跳过会清理帧和兜底；丢失所有帧也只会退出一次", (t) => {
  const frames = frameDriver(t);
  let finished = 0;
  const play = () => createWelcomeClock().play(false, () => assert.fail("不应绘制"), () => { finished++; });
  const skip = play();
  skip();
  t.mock.timers.tick(WELCOME_PLAY_LIMIT);
  assert.equal(finished, 0);
  play();
  t.mock.timers.tick(WELCOME_PLAY_LIMIT);
  assert.equal(frames.pending(), 0);
  assert.equal(finished, 1);
});
