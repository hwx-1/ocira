import assert from "node:assert/strict";
import test from "node:test";
import { loginCodeTicket, loginDigits, loginEmail, retrySeconds, withLoginTimeout, oauthBrowserLifecycle } from "../login-flow";

test("邮箱匹配服务端规范，保留别名并拒绝不完整、超长地址", () => {
  assert.equal(loginEmail("  User+Work@Example.TEST "), "user+work@example.test");
  for (const invalid of ["", "a b@example.test", "abc@", "a@@b.c", "a@host", "a".repeat(250) + "@x.test"]) {
    assert.equal(loginEmail(invalid), null);
  }
});

test("验证码可以粘贴带空格、短横线或全角的六位数字，保留前导零", () => {
  assert.equal(loginDigits("０２３-４５６"), "023456");
  assert.equal(loginDigits("12 34 56"), "123456");
  assert.equal(loginDigits("abc0"), "0");
  assert.equal(loginDigits("12345678"), "123456");
});

test("同一邮箱重开面板沿用冷却，换地址或网关不沿用；后台返回按真实时钟结算", () => {
  const ticket = loginCodeTicket("a@example.test", 10_000);
  assert.equal(retrySeconds(ticket, " A@EXAMPLE.TEST ", 10_000), 60);
  assert.equal(retrySeconds(ticket, "other@example.test", 10_001), 0);
  assert.equal(retrySeconds(null, ticket.email, 10_002), 0);
  assert.equal(retrySeconds(ticket, ticket.email, 69_999), 1);
  assert.equal(retrySeconds(ticket, ticket.email, 70_000), 0);
  assert.equal(retrySeconds(ticket, ticket.email, 200_000), 0);
  assert.deepEqual(Object.keys(ticket).sort(), ["email", "resendAt"]);
});

test("登录网络请求超时中止，保留业务错误和成功结果", async () => {
  await assert.rejects(
    withLoginTimeout((signal) => new Promise((_, reject) => {
      signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
    }), 10),
    /连接超时/
  );
  await assert.rejects(withLoginTimeout(() => new Promise(() => undefined), 10), /连接超时/);
  const target = new Error("验证码错误");
  await assert.rejects(withLoginTimeout(async () => { throw target; }), (error) => error === target);
  assert.equal(await withLoginTimeout(async () => "ok"), "ok");
});

test("Android Custom Tabs final poll starts only after returning to the app", () => {
  const initial = { leftApp: false, returnDeadline: null };
  assert.equal(oauthBrowserLifecycle(initial, "active", 1000), initial);
  const opened = oauthBrowserLifecycle(initial, "background", 2000);
  assert.deepEqual(opened, { leftApp: true, returnDeadline: null });
  assert.equal(oauthBrowserLifecycle(opened, "inactive", 5000), opened);
  const returned = oauthBrowserLifecycle(opened, "active", 8000);
  assert.deepEqual(returned, { leftApp: false, returnDeadline: 11000 });
  assert.deepEqual(oauthBrowserLifecycle(returned, "background", 9000), opened);
});
