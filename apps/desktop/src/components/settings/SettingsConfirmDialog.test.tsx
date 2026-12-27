import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { SettingsConfirmDialog } from "./SettingsConfirmDialog";
import { RemotePairingDialog } from "./RemotePairingDialog";

const noop = vi.fn();

describe("SettingsConfirmDialog", () => {
  it("renders nothing when closed", () => {
    const html = renderToStaticMarkup(
      <SettingsConfirmDialog
        open={false}
        title="启用电脑操控"
        description="启用后模型可操作授权应用"
        confirmLabel="确认启用"
        onCancel={noop}
        onConfirm={noop}
      />
    );
    expect(html).toBe("");
  });

  it("renders an accessible modal alertdialog with title, description, and actions when open", () => {
    const html = renderToStaticMarkup(
      <SettingsConfirmDialog
        open={true}
        tone="danger"
        title="启用钩子"
        description="钩子命令会以当前用户权限执行"
        confirmLabel="我已确认，启用"
        onCancel={noop}
        onConfirm={noop}
      />
    );
    expect(html).toContain('role="alertdialog"');
    expect(html).toContain('aria-modal="true"');
    expect(html).toContain("data-settings-confirm-dialog");
    expect(html).toContain("启用钩子");
    expect(html).toContain("钩子命令会以当前用户权限执行");
    expect(html).toContain("我已确认，启用");
    expect(html).toContain("data-safe-cancel");
  });
});

describe("RemotePairingDialog", () => {
  const basePair = {
    pairingId: "pair_1",
    code: "AB12CD",
    expiresAt: 1_000_000 + 295_000,
    url: "https://relay.hwxzi.top/v1/remote/pair?code=AB12CD#pk=AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
    offerVersion: 2 as const
  };

  it("renders QR code, countdown, protocol version, account, and relay in active pairing state", () => {
    const html = renderToStaticMarkup(
      <RemotePairingDialog
        open={true}
        pair={basePair}
        pairedDevice={null}
        expired={false}
        now={1_000_000}
        busy={false}
        accountLabel="user@example.com"
        relayUrl="https://relay.hwxzi.top"
        onRegenerate={noop}
        onClose={noop}
      />
    );
    expect(html).toContain('role="dialog"');
    expect(html).toContain("data-remote-pairing-dialog");
    expect(html).toContain("<svg");
    expect(html).toContain("AB12CD");
    expect(html).toContain("E2EE v2");
    expect(html).toContain("04:55");
    expect(html).toContain("user@example.com");
    expect(html).toContain("https://relay.hwxzi.top");
  });

  it("renders expired guidance with regenerate action when pairing offer expires", () => {
    const html = renderToStaticMarkup(
      <RemotePairingDialog
        open={true}
        pair={basePair}
        pairedDevice={null}
        expired={true}
        now={basePair.expiresAt + 1000}
        busy={false}
        accountLabel="user@example.com"
        relayUrl="https://relay.hwxzi.top"
        onRegenerate={noop}
        onClose={noop}
      />
    );
    expect(html).toContain("已过期");
    expect(html).toContain("重新生成配对码");
  });

  it("renders paired success view once mobile device claims the pairing", () => {
    const html = renderToStaticMarkup(
      <RemotePairingDialog
        open={true}
        pair={basePair}
        pairedDevice={{
          id: "pair_1",
          clientName: "iPhone 16 Pro",
          createdAt: 1_000_000,
          pairedAt: 1_005_000,
          expiresAt: basePair.expiresAt,
          revoked: false,
          online: true,
          protocol: 2
        }}
        expired={false}
        now={1_006_000}
        busy={false}
        accountLabel="user@example.com"
        relayUrl="https://relay.hwxzi.top"
        onRegenerate={noop}
        onClose={noop}
      />
    );
    expect(html).toContain("设备配对成功");
    expect(html).toContain("iPhone 16 Pro");
    expect(html).toContain("在线");
  });
});
