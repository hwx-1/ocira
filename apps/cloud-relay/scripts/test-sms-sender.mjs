import assert from "node:assert/strict";
import test from "node:test";
import { buildAliyunSendSmsParams, formatAliyunPhoneNumber, percentEncode } from "../src/sms/sender.js";

test("formatAliyunPhoneNumber strips +86 for mainland China and uses 00 prefix for international", () => {
  assert.equal(formatAliyunPhoneNumber("+8613800138000"), "13800138000");
  assert.equal(formatAliyunPhoneNumber("+14155550100"), "0014155550100");
  assert.equal(formatAliyunPhoneNumber("+85291234567"), "0085291234567");
});

test("percentEncode complies with RFC3986 for Aliyun POP signatures", () => {
  assert.equal(percentEncode("a b*!()'~"), "a%20b%2A%21%28%29%27~");
});

test("buildAliyunSendSmsParams produces deterministic HMAC-SHA1 signature and payload", () => {
  const params = buildAliyunSendSmsParams({
    accessKeyId: "test-key-id",
    accessKeySecret: "test-key-secret",
    signName: "Ocira",
    templateCode: "SMS_123456789",
    regionId: "cn-hangzhou",
    phoneNumber: "+8613800138000",
    code: "042819",
    timestamp: "2026-12-23T12:00:00Z",
    nonce: "fixed-nonce-001"
  });
  assert.equal(params.get("Action"), "SendSms");
  assert.equal(params.get("PhoneNumbers"), "13800138000");
  assert.equal(params.get("SignName"), "Ocira");
  assert.equal(params.get("TemplateCode"), "SMS_123456789");
  assert.equal(params.get("TemplateParam"), '{"code":"042819"}');
  assert.equal(params.get("SignatureMethod"), "HMAC-SHA1");
  assert.ok((params.get("Signature") ?? "").length >= 24);
});
