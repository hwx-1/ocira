import type { EvoseQuota } from "@myagent/protocol-sdk";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { EvoseUsage } from "./EvoseAccount";

it("displays server-provided balances faithfully, including unavailable, unlimited and exhausted plans", () => {
  const remaining: EvoseQuota = { unlimited: false, periods: [
    { period: "weekly", remaining: "1.2345", consumed: "2.0", percent: 62, exceeded: false, unlimited: false },
    { period: "monthly", remaining: "0", consumed: "100", percent: 105, exceeded: true, unlimited: false }
  ] };
  const render = (quota?: EvoseQuota) => renderToStaticMarkup(<EvoseUsage quota={quota} />);
  expect(render()).toContain("暂时无法读取额度");
  expect(render({ unlimited: true, periods: [] })).toContain("不限额");
  expect(render(remaining)).toContain("本周已用 2.0");
  expect(render(remaining)).toContain("剩余 1.2345");
  expect(render(remaining)).toContain("额度已用尽");
  expect(render(remaining)).toContain("width:100%");
});
