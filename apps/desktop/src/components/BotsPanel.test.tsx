import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, it, vi } from "vitest";
import type { BotInfo, BotSyncStatus } from "@myagent/protocol-sdk";
import { setLanguage } from "../lib/i18n";
import { BotsPanel } from "./BotsPanel";

const bot: BotInfo = {
  id: "bot_qa", name: "QA", avatar: "bot", persona: "Review", preferredModelId: null,
  expertId: null, projectPath: null, directory: "/local", approvalMode: "manual",
  createdBy: "owner", enabled: true, createdAt: 1, updatedAt: 1
};
function render(botSync: BotSyncStatus) {
  const collab = { botSync } as React.ComponentProps<typeof BotsPanel>["collab"];
  const noop = vi.fn();
  return renderToStaticMarkup(<BotsPanel bots={[bot]} automations={[]} botRuns={[]} projects={[]} experts={[]}
    models={[]} collab={collab} onClose={noop} onRefresh={noop} onOpenChat={noop} onOpenTask={noop} />);
}
afterEach(() => setLanguage("zh"));

it("offers account binding only for unbound profiles and shows whether migration is ready", () => {
  const unbound = render({ phase: "partial", issues: [{ id: bot.id, reason: "unbound" }] });
  expect(unbound).toContain("添加到账号");
  expect(unbound).toContain("1 个 Bot 未同步");
  const conflict = render({ phase: "partial", issues: [{ id: bot.id, reason: "conflict" }] });
  expect(conflict).toContain("未覆盖云端版本");
  expect(conflict).not.toContain("添加到账号");
  expect(render({ phase: "synced", issues: [] })).toContain("Bot 已备份至账号");
  setLanguage("en");
  expect(render({ phase: "offline", issues: [] })).toContain("Backup unavailable");
});
