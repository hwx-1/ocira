import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { BalanceBar, UsageTable } from "./charts";

describe("settings usage and billing", () => {
  const rows = [{ key: "example", requests: 20, inputTokens: 150, outputTokens: 100 }];
  it("uses all requests as the denominator when only the top models are listed", () => {
    const html = renderToStaticMarkup(<UsageTable label="Model" rows={rows} totalRequests={100} />);
    expect(html).toContain("20%");
    expect(html).not.toContain("100%");
  });
  it("does not calculate a model request share for tool calls", () => {
    expect(renderToStaticMarkup(<UsageTable label="Tool" rows={rows} />)).not.toContain("%");
  });
  it("omits the meter if there is no allowance or the balance includes more than the allowance", () => {
    expect(renderToStaticMarkup(<BalanceBar balance={10} allowance={0} />)).toBe("");
    expect(renderToStaticMarkup(<BalanceBar balance={120} allowance={100} />)).toBe("");
    expect(renderToStaticMarkup(<BalanceBar balance={0} allowance={100} />)).toContain('aria-valuenow="0"');
  });
});
