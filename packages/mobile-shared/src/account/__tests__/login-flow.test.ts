import assert from "node:assert/strict";
import test from "node:test";
import {
  formatPhoneDisplay,
  loginCodeTicket,
  loginDigits,
  loginEmail,
  loginPhone,
  loginPhoneCodeTicket,
  oauthBrowserLifecycle,
  phoneRetrySeconds,
  retrySeconds,
  userAccountLabel,
  withLoginTimeout
} from "../login-flow";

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

test("手机号规范化支持中国大陆默认区号、全角数字和国际号码，拒绝非法号码", () => {
  assert.equal(loginPhone("138 0013 8000", "+86"), "+8613800138000");
  assert.equal(loginPhone("１３８-００１３-８０００", "+86"), "+8613800138000");
  assert.equal(loginPhone("+8613900139000", "+1"), "+8613900139000");
  assert.equal(loginPhone("415-555-0100", "+1"), "+14155550100");
  assert.equal(loginPhone("00447911123456", "+86"), "+447911123456");
  for (const invalid of ["", "12345", "12800138000", "1380013800", "+8612345678901", "abc"]) {
    assert.equal(loginPhone(invalid, "+86"), null);
  }
  assert.equal(formatPhoneDisplay("+8613800138000"), "+86 138 0013 8000");
  assert.equal(userAccountLabel({ email: "", phone: "+8613800138000" }), "+86 138 0013 8000");
  assert.equal(userAccountLabel({ email: "a@b.com", phone: "+8613800138000" }), "a@b.com");
});

test("手机号验证码冷却按规范化号码与真实时钟计算", () => {
  const ticket = loginPhoneCodeTicket("+8613800138000", 20_000);
  assert.equal(phoneRetrySeconds(ticket, "138 0013 8000", "+86", 20_000), 60);
  assert.equal(phoneRetrySeconds(ticket, "13900139000", "+86", 20_001), 0);
  assert.equal(phoneRetrySeconds(ticket, "+8613800138000", "+1", 79_999), 1);
  assert.equal(phoneRetrySeconds(ticket, "13800138000", "+86", 80_000), 0);
});
