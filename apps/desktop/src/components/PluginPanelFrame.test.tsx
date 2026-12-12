import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import {
  closePluginPanel,
  forwardPanelMessage,
  PluginPanelIframe,
  startPanelSession,
  type PanelWindowLike
} from "./PluginPanelFrame";

function frameWindow(): PanelWindowLike {
  return { postMessage: vi.fn() };
}

function message(overrides: Record<string, unknown> = {}) {
  return {
    type: "request",
    protocol: 1,
    pluginId: "panel:demo:1",
    nonce: "a-valid-session-nonce",
    requestId: 42,
    method: "settings.get",
    params: {},
    ...overrides
  };
}

function context(frame: PanelWindowLike, request = vi.fn().mockResolvedValue({ protocol: 1, id: 42 })) {
  return {
    pluginId: "panel:demo:1",
    nonce: "a-valid-session-nonce",
    getFrame: () => frame,
    request
  };
}

describe("插件面板消息桥", () => {
  it("拒绝非当前 iframe.source 的消息，且不调用 panel.message", async () => {
    const frame = frameWindow();
    const otherSource = frameWindow();
    const request = vi.fn();
    const handled = await forwardPanelMessage({ source: otherSource, data: message() }, context(frame, request));
    expect(handled).toBe(false);
    expect(request).not.toHaveBeenCalled();
  });

  it.each([
    ["伪造 nonce", { nonce: "wrong-nonce" }],
    ["错误 pluginId", { pluginId: "other-plugin" }],
    ["错误 protocol", { protocol: 2 }]
  ])("%s 不转发", async (_label, overrides) => {
    const frame = frameWindow();
    const request = vi.fn();
    const handled = await forwardPanelMessage(
      { source: frame, data: message(overrides) },
      context(frame, request)
    );
    expect(handled).toBe(false);
    expect(request).not.toHaveBeenCalled();
  });

  it("合法来源与 nonce 才转发，并把 daemon 响应回传当前 iframe", async () => {
    const frame = frameWindow();
    const response = { type: "response", protocol: 1, nonce: "a-valid-session-nonce", requestId: 42, result: { ok: true } };
    const request = vi.fn().mockResolvedValue(response);
    const data = message();

    await expect(forwardPanelMessage({ source: frame, data }, context(frame, request))).resolves.toBe(true);
    expect(request).toHaveBeenCalledWith("pluginV2.panel.message", {
      pluginId: "panel:demo:1",
      message: data
    });
    expect(frame.postMessage).toHaveBeenCalledWith(response, "*");
  });

  it("RPC 失败时只向已验证的当前 iframe 回传错误", async () => {
    const frame = frameWindow();
    const request = vi.fn().mockRejectedValue(new Error("UNKNOWN_METHOD"));
    await forwardPanelMessage({ source: frame, data: message() }, context(frame, request));
    expect(frame.postMessage).toHaveBeenCalledWith(expect.objectContaining({
      type: "response",
      nonce: "a-valid-session-nonce",
      pluginId: "panel:demo:1",
      requestId: 42,
      error: "UNKNOWN_METHOD"
    }), "*");
  });

  it("closePluginPanel 发送准确的 pluginId", async () => {
    const request = vi.fn().mockResolvedValue(undefined);
    await closePluginPanel("panel:demo:1", request);
    expect(request).toHaveBeenCalledWith("pluginV2.panel.close", { pluginId: "panel:demo:1" });
  });

  it("会话 cleanup（卸载/切换插件）立即 close；迟到 open 结果不再更新", async () => {
    let resolveOpen!: (value: unknown) => void;
    const request = vi.fn((method: string) => {
      if (method === "pluginV2.panel.open") return new Promise((resolve) => { resolveOpen = resolve; });
      return Promise.resolve(undefined);
    });
    const onSession = vi.fn();
    const onError = vi.fn();
    const dispose = startPanelSession("panel:demo:1", request, onSession, onError);
    expect(request).toHaveBeenCalledWith("pluginV2.panel.open", { pluginId: "panel:demo:1" });

    dispose();
    expect(request).toHaveBeenCalledWith("pluginV2.panel.close", { pluginId: "panel:demo:1" });
    resolveOpen({ html: "<script>", nonce: "late-nonce" });
    await Promise.resolve();
    await Promise.resolve();
    expect(onSession).not.toHaveBeenCalled();
    expect(onError).not.toHaveBeenCalled();
  });

  it("iframe 静态契约仅 allow-scripts，不含 allow-same-origin，并使用 srcDoc/no-referrer", () => {
    const html = renderToStaticMarkup(
      <PluginPanelIframe
        plugin={{ id: "panel:demo:1", name: "Demo Panel" }}
        session={{ html: "<!doctype html><script>panel()</script>", nonce: "a-valid-session-nonce" }}
      />
    );
    expect(html).toContain('sandbox="allow-scripts"');
    expect(html).not.toContain("allow-same-origin");
    expect(html).toContain('referrerPolicy="no-referrer"');
    expect(html).toContain("srcDoc=");
    expect(html).toContain("Demo Panel");
  });
});
