import assert from "node:assert/strict";
import test from "node:test";
import { normalizeGatewayUrl } from "../gateway-url";

test("gateway URL allows a secure origin with a prefix and canonicalizes it", () => {
  assert.equal(normalizeGatewayUrl(" https://GATEWAY.example:443/path/ ", true), "https://gateway.example/path");
  assert.equal(normalizeGatewayUrl("https://gateway.example", true), "https://gateway.example");
  assert.equal(normalizeGatewayUrl("http://localhost:8000", false), "http://localhost:8000");
  assert.equal(normalizeGatewayUrl("http://localhost:8000", true), null);
});

test("gateway URL rejects credentials, query, fragment, and malformed hosts", () => {
  for (const url of ["https://user:pass@host", "https://host?#","https://a b",
    "ocira://host", "https://", "https://host\\foo", "https://host:99999"]) {
    assert.equal(normalizeGatewayUrl(url, false), null, url);
  }
});
