import { it, expect } from "vitest";
import { acceptUpgrade, canListen } from "./connection-policy.js";

it("requires local password initialization before explicit non-loopback listening", () => {
  for (const local of ["localhost", "127.0.0.1", "::1"]) expect(canListen(local, false)).toBe(true);
  for (const host of ["0.0.0.0", "::", "example.invalid", "127.0.0.1.invalid"]) {
    expect(canListen(host, false)).toBe(false);
    expect(canListen(host, true)).toBe(true);
  }
});

it("distinguishes native clients, loopback UIs and unrelated origins", () => {
  const admit = (origin?: string, host = "localhost:9527") => acceptUpgrade("::ffff:127.0.0.1", host, origin, false);
  expect(admit()).toBe(true);
  expect(admit("http://localhost:3000", "[::1]:9527")).toBe(true);
  for (const origin of ["null", "file://", "https://example.invalid", "http://localhost.invalid"]) {
    expect(admit(origin)).toBe(false);
  }
  expect(admit(undefined, "example.invalid")).toBe(false);
  expect(acceptUpgrade("192.0.2.1", "host", undefined, false)).toBe(false);
  expect(acceptUpgrade("192.0.2.1", "host", undefined, true)).toBe(true);
  expect(acceptUpgrade("192.0.2.1", "host", "http://localhost", true)).toBe(false);
});
