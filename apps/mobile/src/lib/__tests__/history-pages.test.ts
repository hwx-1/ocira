import assert from "node:assert/strict";
import test from "node:test";
import { createHistoryPager } from "../history-pages";

function history() {
  type Page = { rows: number[]; next: number | null };
  const calls: Array<{
    cursor: number | null;
    signal: AbortSignal;
    resolve: (page: Page) => void;
    reject: (error: Error) => void;
  }> = [];
  const pager = createHistoryPager<number, number>((cursor, signal) =>
    new Promise((resolve, reject) => calls.push({ cursor, signal, resolve, reject })), value => value);
  return { ...pager, calls };
}

test("刷新覆盖旧翻页，迟到的数据或失败不覆盖新任务或解锁新请求", async () => {
  for (const failure of [false, true]) {
    const p = history();
    const init = p.load();
    p.calls[0].resolve({ rows: [30], next: 30 });
    await init;
    const older = p.load("older");
    const refresh = p.load();
    assert.equal(p.calls[1].signal.aborted, true);
    await p.load("older");
    await p.load();
    assert.equal(p.calls.length, 3);
    if (failure) p.calls[1].reject(new Error("迟到的网络错误"));
    else p.calls[1].resolve({ rows: [10], next: 10 });
    await older;
    assert.deepEqual(p.snapshot(), { rows: [30], next: 30, busy: "refresh", error: null });
    p.calls[2].resolve({ rows: [60], next: 60 });
    await refresh;
    assert.deepEqual(p.snapshot(), { rows: [60], next: 60, busy: null, error: null });
  }
});

test("切账号或任务后忽略旧会话分页，撤销不是网络错误", async () => {
  const p = history();
  const init = p.load();
  p.calls[0].resolve({ rows: [3], next: 3 });
  await init;
  const older = p.load("older");
  p.cancel();
  const next = p.load();
  p.calls[2].resolve({ rows: [9], next: null });
  await next;
  p.calls[1].reject(new Error("AbortError"));
  await older;
  assert.ok(p.calls[1].signal.aborted);
  assert.deepEqual(p.snapshot(), { rows: [9], next: null, busy: null, error: null });
});

test("首屏失败与空页不同，翻页失败保留记录和游标，重试去重", async () => {
  const p = history();
  let pending = p.load();
  p.calls[0].reject(new Error("断网"));
  await pending;
  assert.deepEqual(p.snapshot().error, { mode: "refresh", message: "断网" });
  pending = p.load();
  p.calls[1].resolve({ rows: [9, 9, 8], next: 8 });
  await pending;
  assert.deepEqual(p.snapshot().rows, [9, 8]);
  pending = p.load("older");
  await p.load("older");
  assert.equal(p.calls.length, 3);
  p.calls[2].reject(new Error("超时"));
  await pending;
  assert.deepEqual(p.snapshot(), { rows: [9, 8], next: 8, busy: null, error: { mode: "older", message: "超时" } });
  pending = p.load("older");
  assert.equal(p.calls[3].cursor, 8);
  p.calls[3].resolve({ rows: [8, 7, 7], next: null });
  await pending;
  await p.load("older");
  assert.equal(p.calls.length, 4);
  assert.deepEqual(p.snapshot(), { rows: [9, 8, 7], next: null, busy: null, error: null });
});

test("服务端原样返回游标不会造成无限重复请求", async () => {
  const p = history();
  const first = p.load();
  p.calls[0].resolve({ rows: [5], next: 5 });
  await first;
  const next = p.load("older");
  p.calls[1].resolve({ rows: [5], next: 5 });
  await next;
  await p.load("older");
  assert.equal(p.calls.length, 2);
  assert.deepEqual(p.snapshot().rows, [5]);
  assert.equal(p.snapshot().error?.mode, "refresh");
});
