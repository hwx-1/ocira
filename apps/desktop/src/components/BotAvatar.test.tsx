import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { BOT_AVATAR_IDS } from "@myagent/protocol-sdk";
import { describe, expect, it, vi } from "vitest";
import { BOT_AVATAR_PRESETS, BotAvatar, BotAvatarPicker, resolveBotAvatar } from "./BotAvatar";
import { BotCreateFlow } from "./BotCreateFlow";

describe("Ocira 笑扣小队", () => {
  it("uses twelve distinct bundled portraits with bilingual character and role names", () => {
    expect(BOT_AVATAR_PRESETS.map(p => p.id)).toEqual(BOT_AVATAR_IDS);
    for (const field of ["src", "label", "labelEn", "role", "roleEn"] as const) {
      expect(new Set(BOT_AVATAR_PRESETS.map(p => p[field])).size).toBe(12);
    }
    for (const p of BOT_AVATAR_PRESETS) {
      expect(p.src).toContain("/bot-avatars/" + p.id + ".webp");
      const html = renderToStaticMarkup(<BotAvatar avatar={p.id} />);
      expect(html).toContain('src="' + p.src + '"');
      expect(html).not.toMatch(/<svg|ba-3d-strip|data-motion="on"/);
    }
  });

  it("uses the same artwork in the six UI sizes, with no small-size motion", () => {
    const sizes = { xs: 20, sm: 24, md: 32, lg: 40, xl: 56, "2xl": 64 } as const;
    for (const size of Object.keys(sizes) as (keyof typeof sizes)[]) {
      const html = renderToStaticMarkup(<BotAvatar avatar="🛡️" size={size} state="working" />);
      expect(html).toContain('data-avatar="shield"');
      expect(html).toContain('width="' + sizes[size] + '"');
      expect(html).toContain('height="' + sizes[size] + '"');
      expect(html).toContain(sizes[size] >= 32 ? 'data-motion="on"' : 'data-motion="off"');
      expect(html.includes("--ba-delay")).toBe(sizes[size] >= 32);
    }
  });

  it("retains feedback, budget controls and accessible names", () => {
    for (const state of ["idle", "working", "waiting", "done", "error"] as const) {
      const html = renderToStaticMarkup(<BotAvatar avatar="fox-3d" state={state} animated={false} />);
      expect(html).toContain('data-state="' + state + '"');
      expect(html).toContain('data-motion="off"');
      expect(html).toContain('aria-hidden="true"');
    }
    const html = renderToStaticMarkup(<BotAvatar title="审查员" avatar="shield" />);
    expect(html).toContain('role="img" aria-label="审查员"');
    expect(html).not.toContain('aria-hidden');
  });

  it("previews the actual saved choice and never uses an untrusted URL as a portrait", () => {
    for (const [value, id] of [["fox-3d", "search"], ["🛠️", "wrench"], ["https://invalid.test/x", "bot"]]) {
      const p = resolveBotAvatar(value);
      const html = renderToStaticMarkup(<BotAvatarPicker value={value} onChange={vi.fn()} />);
      expect(html).toContain("Ocira 笑扣小队");
      expect(html).toContain('data-preview-avatar="' + id + '"');
      expect(html.match(/aria-pressed="true"/g)).toHaveLength(1);
      expect(html.match(/<button/g)).toHaveLength(12);
      expect(html).toContain('aria-label="' + p.label + " · " + p.role + '" aria-pressed="true"');
      expect(html).not.toMatch(/invalid\.test|疯狂动物城/);
      const en = renderToStaticMarkup(<BotAvatarPicker value={value} isEn onChange={vi.fn()} />);
      expect(en).toContain('aria-label="' + p.labelEn + " · " + p.roleEn + '" aria-pressed="true"');
    }
  });

  it("allocates a genuinely unused portrait in the blank creation flow", () => {
    const html = renderToStaticMarkup(<BotCreateFlow existingBots={[{ avatar: "cat" }, { avatar: "🛡" }, { avatar: "flask" }]}
      experts={[]} templates={[]} models={[]} projects={[]} loadingTemplates={false}
      busy={false} onCancel={vi.fn()} onImport={vi.fn()} onSubmit={vi.fn()} />);
    expect(html).toContain('data-avatar="search"');
  });
});
