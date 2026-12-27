import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, it, vi } from "vitest";
import type { BotFileKind, BotInfo, BotSyncStatus } from "@myagent/protocol-sdk";
import { useBotFile } from "../hooks/useBotFile";
import { setLanguage } from "../lib/i18n";
import { BotHome, BotsPanel } from "./BotsPanel";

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

// Server rendering has no DOM. Capture the actual buttons and invoke their handlers.
function editor() {
  const saveBotFile = vi.fn(async (botId: string, file: BotFileKind, content: string) =>
    ({ botId, file, content, path: `/local/${file}`, updatedAt: 2 }));
  const updateBot = vi.fn().mockResolvedValue(bot);
  const collab = { saveBotFile, updateBot } as unknown as React.ComponentProps<typeof BotHome>["collab"];
  const onEdit = vi.fn(), onNotice = vi.fn(), setFile = vi.fn();
  const buttons = new Map<string, () => Promise<void>>();
  function collect(nodes: React.ReactNode) {
    React.Children.forEach(nodes, node => {
      if (!React.isValidElement<{ children?: React.ReactNode; onClick?: () => Promise<void>; disabled?: boolean }>(node)) return;
      if (node.type === "button" && !node.props.disabled && node.props.onClick) {
        const label = React.Children.toArray(node.props.children).filter(child => typeof child === "string").join("").trim();
        buttons.set(label, node.props.onClick);
      } else collect(node.props.children);
    });
  }
  function Editor() {
    const sources = { "SOUL.md": useBotFile(bot.id, "SOUL.md"), "MEMORY.md": useBotFile(bot.id, "MEMORY.md") };
    const view = BotHome({ bot, collab, experts: [], models: [], projects: [], file: "MEMORY.md", sources,
      edits: { "SOUL.md": "新职责", "MEMORY.md": "" }, setFile, onEdit, onNotice,
      onSaving: vi.fn(), onError: vi.fn(), onOpenRuns: vi.fn() });
    collect(view);
    return view;
  }
  const html = renderToStaticMarkup(<Editor />);
  return { html, saveBotFile, updateBot, onEdit, onNotice, setFile, click: (label: string) => buttons.get(label)!() };
}

it("在职责编辑页展示 MCP 配置入口，并区分职责和服务安装", () => {
  expect(editor().html).toContain("MCP 工具");
  expect(editor().html).toContain("仅填写职责不会安装服务");
});

it("保存文件只写当前文件，保存设置包含标明的两份草稿", async () => {
  const single = editor();
  await single.click("保存文件");
  expect(single.saveBotFile.mock.calls).toEqual([[bot.id, "MEMORY.md", ""]]);
  expect(single.updateBot).not.toHaveBeenCalled();
  const both = editor();
  await both.click("保存设置和 SOUL.md、MEMORY.md");
  expect(both.saveBotFile.mock.calls).toEqual([[bot.id, "SOUL.md", "新职责"], [bot.id, "MEMORY.md", ""]]);
  expect(both.updateBot).toHaveBeenCalledTimes(1);
  expect(both.onEdit.mock.calls).toEqual([["SOUL.md", undefined], ["MEMORY.md", undefined]]);
  expect(both.onNotice).toHaveBeenLastCalledWith("执行设置和 SOUL.md、MEMORY.md 已保存");
});

it("文件回执仍是旧内容时中止保存设置，不清除草稿或误报成功", async () => {
  const panel = editor();
  panel.saveBotFile.mockResolvedValueOnce({ botId: bot.id, file: "SOUL.md", content: "旧职责", path: "/local/SOUL.md", updatedAt: 1 });
  await panel.click("保存设置和 SOUL.md、MEMORY.md");
  expect(panel.setFile).toHaveBeenCalledWith("SOUL.md");
  expect(panel.onEdit).not.toHaveBeenCalled();
  expect(panel.updateBot).not.toHaveBeenCalled();
  expect(panel.onNotice.mock.calls).toEqual([[null]]);
});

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

it("offers all six member sections and separate configuration transfer controls", () => {
  const output = render({ phase: "synced", issues: [] });
  for (const label of ["成员设置", "执行设置", "职责与记忆", "专属技能", "MCP 工具", "自动化", "运行记录", "导入配置包", "导出"]) {
    expect(output).toContain(label);
  }
  expect(output).toContain("推理强度");
  expect(output).not.toContain("仅填写职责不会安装服务");
});
