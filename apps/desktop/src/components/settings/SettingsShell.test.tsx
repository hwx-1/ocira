import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { DEFAULT_ENGINE_SETTINGS } from "@myagent/protocol-sdk";
import { SettingsShell, type SettingsShellProps } from "./SettingsShell";
import { SECTIONS } from "./registry";
import { Row, Select, Switch, TextInput } from "./primitives";

const no = vi.fn();
const engine: SettingsShellProps["daemon"] = {
  settings: DEFAULT_ENGINE_SETTINGS, overrides: {}, defaults: DEFAULT_ENGINE_SETTINGS, path: "",
  loading: false, saving: false, ready: true, error: null, connected: true,
  update: no, refresh: no, reset: no
};

function render(changes: Partial<SettingsShellProps>) {
  return renderToStaticMarkup(<SettingsShell connected={true} daemon={engine} overview={null} session={null}
    onBack={no} onManageModels={no} onRefreshLocal={no} onOpenWeb={no} onLogout={no} {...changes} />);
}

describe("settings shell", () => {
  it("contains one account route and keeps all existing setting destinations searchable", () => {
    const html = render({ initialSection: "import" });
    const routes = Array.from(html.matchAll(/data-settings-route="([^"]+)"/g), match => match[1]);
    expect(routes).toHaveLength(22);
    expect(new Set(routes)).toEqual(new Set(SECTIONS.map(section => section.id)));
    // 侧栏分组全部展开：四个分组标题仅作标签，无折叠按钮/aria-expanded，子项常驻渲染
    expect(html.match(/settings-group-toggle/g)).toBeNull();
    expect(html.match(/class="settings-group-label"/g)).toHaveLength(4);
    expect(routes).toHaveLength(SECTIONS.length);
    expect(html).toContain('data-settings-route="import" aria-current="page"');
    expect(html).toContain('data-settings-section="import"');
    expect(html).toContain('aria-keyshortcuts="Meta+F Control+F"');
    expect(html).toContain('aria-modal="true"');
  });
  it("keeps offline browsing available and reports work in progress separately from errors", () => {
    expect(render({ initialSection: "appearance", connected: false })).toContain("本机引擎未连接");
    expect(render({ daemon: { ...engine, saving: true } })).toContain("正在保存本机引擎设置");
    expect(render({ daemon: { ...engine, error: "无法读取配置" } })).toContain('role="alert"');
    expect(render({ daemon: { ...engine, error: "无法读取配置" } })).toContain("重新读取引擎设置");
  });
  it("associates unlabeled controls with their row and respects explicit labels", () => {
    const html = renderToStaticMarkup(<Row label="同步选项" desc="只影响这台设备">
      <Switch checked={true} onChange={no} />
      <Select label="高级选项" value="auto" options={[["auto", "自动"]]} onChange={no} />
      <TextInput />
    </Row>);
    expect(html).toMatch(/role="switch"[^>]+aria-checked="true"[^>]+aria-labelledby="([^"]+)"[^>]+aria-describedby="\1-description"/);
    expect(html).toContain('aria-label="高级选项"');
    expect(html).toMatch(/<input[^>]+aria-labelledby=/);
  });
});
