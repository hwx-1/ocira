import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { deriveTeamProgress } from "../../lib/group-team-progress";
import type { BotInfo } from "../../lib/workspace-types";
import { GroupTeamOverview } from "./GroupTeamOverview";

function makeBot(id: string, name: string, avatar: string): BotInfo {
  return {
    id,
    name,
    avatar,
    persona: "",
    projectPath: "/repo",
    preferredModelId: null,
    directory: `/bots/${id}`,
    approvalMode: "policy",
    createdBy: "user",
    expertId: null,
    enabled: true,
    createdAt: 1,
    updatedAt: 1
  };
}

describe("GroupTeamOverview", () => {
  it("keeps idle teams in one row until opened", () => {
    const rows = deriveTeamProgress([makeBot("bot-1", "前端工程", "fox")], [], [], [], {});
    const html = renderToStaticMarkup(<GroupTeamOverview rows={rows} onOpen={vi.fn()} />);
    expect(html).toContain("全部空闲");
    expect(html).toContain('aria-expanded="false"');
    expect(html).not.toContain("data-team-avatar-grid");
  });

  it("renders avatar-only wrapping member pills without horizontal scrolling or inline name cards", () => {
    const bots = [
      makeBot("bot-1", "架构师", "fox"),
      makeBot("bot-2", "前端工程", "rabbit"),
      makeBot("bot-3", "测试验收", "frog")
    ];
    const rows = deriveTeamProgress(
      bots,
      [
        { botId: "bot-1", status: "running", taskId: null, updatedAt: 10 },
        { botId: "bot-2", status: "awaiting_approval", taskId: null, updatedAt: 10 },
        { botId: "bot-3", status: "completed", taskId: null, updatedAt: 10 }
      ],
      [],
      [],
      {}
    );

    const html = renderToStaticMarkup(
      <GroupTeamOverview rows={rows} selectedBotId="bot-1" onOpen={vi.fn()} />
    );

    expect(html).toContain("团队状态");
    expect(html).toContain("flex-wrap");
    expect(html).not.toContain("overflow-x-auto");
    expect(html).toContain('data-team-member="bot-1"');
    expect(html).toContain('data-team-member="bot-2"');
    expect(html).toContain('data-team-member="bot-3"');
    // 名称只放在 title / aria-label 提示中，不作为可见文本撑宽卡片
    expect(html).toContain('title="架构师 · 执行中"');
    expect(html).not.toContain("<strong");
  });
});
