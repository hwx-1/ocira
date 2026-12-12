import { describe, expect, it } from "vitest";
import { DEFAULT_ENGINE_SETTINGS } from "@myagent/protocol-sdk";
import { isBrowserUrlAllowed } from "./browser.js";

describe("isBrowserUrlAllowed", () => {
  const base = DEFAULT_ENGINE_SETTINGS.browser;

  it("blocks everything when browser is disabled", () => {
    const res = isBrowserUrlAllowed("https://example.com", { ...base, enabled: false });
    expect(res.ok).toBe(false);
  });

  it("allows http and https by default and blocks non-http schemes", () => {
    expect(isBrowserUrlAllowed("https://example.com", base).ok).toBe(true);
    expect(isBrowserUrlAllowed("http://localhost:3000", base).ok).toBe(true);
    expect(isBrowserUrlAllowed("file:///etc/passwd", base).ok).toBe(false);
    expect(isBrowserUrlAllowed("javascript:alert(1)", base).ok).toBe(false);
  });

  it("enforces blocklist over allowlist including subdomains", () => {
    const cfg = {
      ...base,
      allowedDomains: ["example.com"],
      blockedDomains: ["bad.example.com"]
    };
    expect(isBrowserUrlAllowed("https://docs.example.com", cfg).ok).toBe(true);
    expect(isBrowserUrlAllowed("https://bad.example.com/page", cfg).ok).toBe(false);
    expect(isBrowserUrlAllowed("https://sub.bad.example.com", cfg).ok).toBe(false);
    expect(isBrowserUrlAllowed("https://other.org", cfg).ok).toBe(false);
  });
});
