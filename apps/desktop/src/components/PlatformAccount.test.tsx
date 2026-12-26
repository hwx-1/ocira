import type { PlatformQuota } from "@myagent/protocol-sdk";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { PlatformForm, PlatformUsage, suggestedWebsite } from "./PlatformAccount";

it("displays server-provided balances faithfully, including unavailable, unlimited and exhausted plans", () => {
  const remaining: PlatformQuota = { unlimited: false, periods: [
    { period: "weekly", remaining: "1.2345", consumed: "2.0", percent: 62, exceeded: false, unlimited: false },
    { period: "monthly", remaining: "0", consumed: "100", percent: 105, exceeded: true, unlimited: false }
  ] };
  const render = (quota?: PlatformQuota) => renderToStaticMarkup(<PlatformUsage quota={quota} />);
  expect(render()).toContain("暂时无法读取额度");
  expect(render({ unlimited: true, periods: [] })).toContain("不限额");
  expect(render(remaining)).toContain("本周 已用 2.0");
  expect(render(remaining)).toContain("剩余 1.2345");
  expect(render(remaining)).toContain("额度已用尽");
  expect(render(remaining)).toContain("width:100%");
});

it("shows an empty editable Lark form and only suggests an HTTPS login site from user input", () => {
  const html = renderToStaticMarkup(<PlatformForm busy={false} run={async () => {}} channels={[]}
    cancel={() => {}} resetChannels={() => {}} />);
  expect(html).toContain("平台名称");
  expect(html).toContain("登录网页地址");
  expect(html).toContain("使用 Lark 登录");
  expect(html).not.toContain('type="password"');
  expect(suggestedWebsite("https://api.team.example")).toBe("https://team.example");
  expect(suggestedWebsite("https://user:secret@api.team.example")).toBe("");
  expect(suggestedWebsite("http://api.team.example")).toBe("");
});

it("reconnects API accounts with a fresh password input and no enterprise-specific fields", () => {
  const html = renderToStaticMarkup(<PlatformForm busy={false} run={async () => {}} channels={[]}
    status={{ platformName: "Team", linked: false, authMethod: "apiKey", apiOrigin: "https://team.example/v1", webOrigin: "", organizations: [] }}
    cancel={() => {}} resetChannels={() => {}} />);
  expect(html).toContain("https://team.example/v1");
  expect(html).toContain('type="password"');
  expect(html).toContain("验证并连接");
  expect(html).not.toContain("登录网页地址");
});
