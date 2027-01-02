import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { buildGroupAvatarPlan, GroupAvatar, type GroupAvatarMember } from "./GroupAvatar";

function members(count: number, withAvatar = true): GroupAvatarMember[] {
  const presets = ["bot", "shield", "search", "lock", "flask", "rocket", "package", "book", "target", "sun", "wrench", "sparkles"];
  return Array.from({ length: count }, (_, i) => ({
    id: `bot_${i + 1}`,
    name: `成员${i + 1}`,
    avatar: withAvatar ? presets[i % presets.length] : null
  }));
}

describe("GroupAvatar 成员拼图群头像", () => {
  it("按 0 / 1 / 2 / 3-4 / 5-9 / 10+ 正确分档（AC-01 / GC-V08）", () => {
    expect(buildGroupAvatarPlan(members(0))).toMatchObject({ layout: "empty", columns: 1, rows: 1, overflowCount: 0 });
    expect(buildGroupAvatarPlan(members(1))).toMatchObject({ layout: "single", columns: 1, rows: 1, overflowCount: 0 });
    expect(buildGroupAvatarPlan(members(2))).toMatchObject({ layout: "pair", columns: 2, rows: 1, overflowCount: 0 });
    expect(buildGroupAvatarPlan(members(3))).toMatchObject({ layout: "quad", columns: 2, rows: 2, overflowCount: 0 });
    expect(buildGroupAvatarPlan(members(3)).visibleMembers).toHaveLength(3);
    expect(buildGroupAvatarPlan(members(4))).toMatchObject({ layout: "quad", columns: 2, rows: 2, overflowCount: 0 });
    expect(buildGroupAvatarPlan(members(5))).toMatchObject({ layout: "grid9", columns: 3, rows: 3, overflowCount: 0 });
    expect(buildGroupAvatarPlan(members(6)).visibleMembers).toHaveLength(6);
    expect(buildGroupAvatarPlan(members(9))).toMatchObject({ layout: "grid9", columns: 3, rows: 3, overflowCount: 0 });
    expect(buildGroupAvatarPlan(members(9)).visibleMembers).toHaveLength(9);
    const ten = buildGroupAvatarPlan(members(10));
    expect(ten).toMatchObject({ layout: "grid9", columns: 3, rows: 3, overflowCount: 2 });
    expect(ten.visibleMembers).toHaveLength(8);
  });

  it("0 成员显示群名首字，10 人显示前 8 格 +「+2」且朗读总人数 10（GC-V08）", () => {
    const emptyHtml = renderToStaticMarkup(<GroupAvatar groupName="研发项目组" members={[]} />);
    expect(emptyHtml).toContain('data-layout="empty"');
    expect(emptyHtml).toContain('aria-label="研发项目组，0 名成员"');
    expect(emptyHtml).toContain(">研<");
    expect(emptyHtml).not.toContain("<img");

    const tenHtml = renderToStaticMarkup(<GroupAvatar groupName="研发项目组" members={members(10)} />);
    expect(tenHtml).toContain('aria-label="研发项目组，10 名成员"');
    expect(tenHtml.match(/data-avatar-cell="member"/g)).toHaveLength(8);
    expect(tenHtml).toContain('data-avatar-cell="overflow"');
    expect(tenHtml).toContain(">+2<");
    // 每个分格均为 aria-hidden，不逐格朗读
    expect(tenHtml.match(/aria-hidden="true"/g)?.length).toBeGreaterThanOrEqual(9);
  });

  it("无头像成员显示首字占位不破图，装饰模式下父按钮统一提供名称（AC-02 / GC-V08）", () => {
    const noAvatarHtml = renderToStaticMarkup(
      <GroupAvatar
        groupName="设计评审"
        members={[
          { id: "b1", name: "前端工程", avatar: "" },
          { id: "b2", name: "测试验收", avatar: null }
        ]}
        decorative
      />
    );
    expect(noAvatarHtml).toContain('aria-hidden="true"');
    expect(noAvatarHtml).not.toContain('role="img"');
    expect(noAvatarHtml).not.toContain("<img");
    expect(noAvatarHtml).toContain(">前<");
    expect(noAvatarHtml).toContain(">测<");
  });

  it("成员移除后实时重算，不残留旧成员格（AC-02）", () => {
    const before = renderToStaticMarkup(<GroupAvatar groupName="交付组" members={members(4)} />);
    const after = renderToStaticMarkup(<GroupAvatar groupName="交付组" members={members(2)} />);
    expect(before).toContain('data-layout="quad"');
    expect(before.match(/data-avatar-cell="member"/g)).toHaveLength(4);
    expect(after).toContain('data-layout="pair"');
    expect(after.match(/data-avatar-cell="member"/g)).toHaveLength(2);
  });
});
