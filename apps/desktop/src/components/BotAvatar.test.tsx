import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import {
  ANIMATED_3D_BOT_AVATARS,
  BOT_AVATAR_PRESETS,
  BotAvatar,
  BotAvatarPicker,
  MASCOT_AVATAR_IDS,
  normalizeBotAvatarId,
  resolveBotAvatar
} from "./BotAvatar";

describe("角色池", () => {
  it("动物角色池含 8 个角色（6 个既有 + 长耳兔 + 树懒）", () => {
    expect(MASCOT_AVATAR_IDS).toHaveLength(8);
    expect(MASCOT_AVATAR_IDS).toContain("rabbit");
    expect(MASCOT_AVATAR_IDS).toContain("sloth");
  });

  it("新增角色的预设完整（中英名称、底色）", () => {
    for (const id of ["rabbit", "sloth"]) {
      const preset = BOT_AVATAR_PRESETS.find((p) => p.id === id);
      expect(preset).toBeTruthy();
      expect(preset?.mascot).toBe(id);
      expect(preset?.label).toBeTruthy();
      expect(preset?.labelEn).toBeTruthy();
      expect(preset?.bg).toMatch(/^#[0-9a-fA-F]{6}$/);
    }
  });

  it("动物角色 id 都不重复，保证同一个 Bot 映射稳定", () => {
    const ids = BOT_AVATAR_PRESETS.map((p) => p.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it("历史 Emoji 与未知值都有兜底", () => {
    expect(normalizeBotAvatarId("🐰")).toBe("rabbit");
    expect(normalizeBotAvatarId("🦥")).toBe("sloth");
    expect(normalizeBotAvatarId("🤖")).toBe("cat");
    expect(normalizeBotAvatarId("不存在的角色")).toBe("cat");
    expect(normalizeBotAvatarId(null)).toBe("cat");
    expect(resolveBotAvatar("rabbit").mascot).toBe("rabbit");
  });
});

describe("BotAvatar 渲染与降级", () => {
  it("md（32px）按状态开启动效，并带上状态与相位数据属性", () => {
    const markup = renderToStaticMarkup(<BotAvatar avatar="rabbit" size="md" state="working" />);
    expect(markup).toContain('data-state="working"');
    expect(markup).toContain('data-motion="on"');
    expect(markup).toContain('data-avatar="rabbit"');
    expect(markup).toContain("--ba-delay");
    // 动效依赖的分组钩子必须在
    expect(markup).toContain("ba-body");
    expect(markup).toContain("ba-eyes");
  });

  it("xs / sm 小尺寸降级为静态首帧", () => {
    for (const size of ["xs", "sm"] as const) {
      const markup = renderToStaticMarkup(<BotAvatar avatar="sloth" size={size} state="working" />);
      expect(markup).toContain('data-motion="off"');
      // 静态时仍然渲染完整 SVG，不能出现空白占位
      expect(markup).toContain("<svg");
      expect(markup).not.toContain('data-motion="on"');
    }
  });

  it("超出同屏动效预算时由调用方传 animated={false} 降级", () => {
    const markup = renderToStaticMarkup(<BotAvatar avatar="octo" size="lg" state="working" animated={false} />);
    expect(markup).toContain('data-motion="off"');
  });

  it("五种状态都能落到 data-state 上，供样式表区分", () => {
    for (const state of ["idle", "working", "waiting", "done", "error"] as const) {
      const markup = renderToStaticMarkup(<BotAvatar avatar="fox" size="lg" state={state} />);
      expect(markup).toContain(`data-state="${state}"`);
    }
  });

  it("缺省状态为空闲，不会让列表里一堆头像乱动", () => {
    const markup = renderToStaticMarkup(<BotAvatar avatar="duck" size="lg" />);
    expect(markup).toContain('data-state="idle"');
  });

  it("图标类预设保持原有降级能力（不是所有 Bot 都换成动物）", () => {
    const markup = renderToStaticMarkup(<BotAvatar avatar="shield" size="md" />);
    expect(markup).toContain('data-avatar="shield"');
    // 图标预设不带角色插画的分组钩子（lucide 自己也是 svg，不能靠 <svg> 判断）
    expect(markup).not.toContain("ba-body");
  });

  it("纯装饰头像对辅助技术隐藏，带 title 时保留可访问名称", () => {
    const decorative = renderToStaticMarkup(<BotAvatar avatar="cat" size="md" />);
    expect(decorative.slice(0, decorative.indexOf(">"))).toContain('aria-hidden="true"');

    const labeled = renderToStaticMarkup(<BotAvatar avatar="cat" size="md" title="黑耳精灵" />);
    const wrapperTag = labeled.slice(0, labeled.indexOf(">") + 1);
    expect(wrapperTag).toContain('title="黑耳精灵"');
    // 只有最外层载体承担可访问名称，内层插画始终是装饰
    expect(wrapperTag).not.toContain("aria-hidden");
  });
});

describe("3D animal avatars", () => {
  it("keeps stable avatar IDs and bundled sprite layers", () => {
    expect(ANIMATED_3D_BOT_AVATARS.map((preset) => preset.id)).toEqual([
      "rabbit-3d", "fox-3d", "sloth-3d", "bogo-3d", "clawhauser-3d",
      "gazelle-3d", "bellwether-3d", "lionheart-3d", "bonnie-3d", "stu-3d"
    ]);
    for (const preset of ANIMATED_3D_BOT_AVATARS) {
      expect(normalizeBotAvatarId(preset.id)).toBe(preset.id);
      expect(resolveBotAvatar(preset.id).sprite).toBe(preset.sprite);
      const markup = renderToStaticMarkup(<BotAvatar avatar={preset.id} size="xl" />);
      expect(markup).toContain('data-renderer="3d-sprite"');
      expect(markup).toContain('data-motion="on"');
      expect(markup).toContain("ba-3d-strip");
    }
  });

  it("shows the same 3D artwork with motion disabled at small sizes", () => {
    const markup = renderToStaticMarkup(<BotAvatar avatar="fox-3d" size="xs" />);
    expect(markup).toContain('data-motion="off"');
    expect(markup).toContain("ba-3d-strip");
  });

  it("previews both 3D and legacy groups and restores the saved choice", () => {
    const html = renderToStaticMarkup(<BotAvatarPicker value="fox-3d" onChange={() => {}} />);
    expect(html).toContain("《疯狂动物城》动态头像");
    expect(html).toContain("经典头像");
    expect(html).toContain('data-preview-avatar="fox-3d"');
    expect(html).toContain('aria-label="出屏预览：尼克"');
    expect(html.match(/class="ba-pop-strip"/g)).toHaveLength(2);
    expect(html.match(/data-renderer="3d-sprite"/g)).toHaveLength(10);
    expect(html).toContain('aria-label="尼克" aria-pressed="true"');
    expect(html).toContain('data-avatar="fox-3d" data-state="idle" data-motion="on"');
    expect(html).toContain('data-avatar="rabbit-3d" data-state="idle" data-motion="off"');
  });
});
