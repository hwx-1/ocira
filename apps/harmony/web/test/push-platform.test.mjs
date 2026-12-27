import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { buildSync } from "esbuild";

function renderer(enabled, response) {
  const code = buildSync({
    entryPoints: [fileURLToPath(new URL("../src/notifications/push-platform.ts", import.meta.url))],
    bundle: true, write: false, format: "cjs",
    define: { __HARMONY_PUSH__: String(enabled), __HARMONY_VERSION__: '"test"', "process.env.NODE_ENV": '"production"' }
  }).outputFiles[0].text;
  const calls = [];
  const window = { ociraNative: { invoke(raw) {
    const { id, method } = JSON.parse(raw);
    calls.push(method);
    window.__ociraResolve(id, !!response, response);
  } } };
  const module = { exports: {} };
  new Function("module", "window", code)(module, window);
  return { calls, platform: module.exports.pushPlatform };
}

test("local-only Harmony builds never request a Push Kit token", async () => {
  const { calls, platform } = renderer(false, "unused");
  assert.match((await platform.fetchToken()).message, /鸿蒙离线推送/);
  assert.deepEqual(calls, []);
});

test("Harmony requests the system token and keeps online notifications if unavailable", async () => {
  const { calls, platform } = renderer(true, " system-token ");
  assert.deepEqual(await platform.fetchToken(), { token: "system-token", message: null });
  assert.deepEqual(calls, ["notification.token"]);
  const unavailable = renderer(true, null);
  assert.match((await unavailable.platform.fetchToken()).message, /仍可使用在线通知/);
  assert.deepEqual(unavailable.calls, ["notification.token"]);
});
