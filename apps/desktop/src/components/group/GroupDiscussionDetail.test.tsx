import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { findDiscussionTurn } from "../../lib/group-discussion";
import { createGroupStreamStore } from "../../lib/group-stream-store";
import type { GroupMessageView } from "../../lib/workspace-types";
import { GroupDiscussionDetail } from "./GroupDiscussionDetail";
import { GroupReplyProcess } from "./GroupReplyProcess";

it("opens the public discussion in place, with its question, summary and timings, never an older task", () => {
  const base = { groupId: "g", taskId: null, createdAt: 1000 };
  const messages: GroupMessageView[] = [
    { ...base, id: 1, botId: "b", sender: "bot", kind: "result", content: "旧工作树失败", taskId: "t", meta: { status: "failed" } },
    { ...base, id: 2, botId: null, sender: "user", kind: "text", content: "本轮问题", meta: { mode: "chat" } },
    { ...base, id: 3, botId: "b", sender: "bot", kind: "text", content: "本轮回复", meta: {
      mode: "chat", replyToId: 2, thinking: "private-fixture", thinkingDurationMs: 2000,
      replyProgress: { startedAt: 1000, firstTextAt: 4000, finishedAt: 5000, summary: "公开的思路摘要" }
    } }
  ];
  const turn = findDiscussionTurn("b", messages, [], { messageId: 3 });
  const html = renderToStaticMarkup(<GroupDiscussionDetail groupId="g" store={createGroupStreamStore()}
    projectPath="/repo" turn={turn} onExpand={() => {}} />);
  for (const text of ["本轮问题", "本轮回复", "完整线程", "公开的思路摘要", "推理阶段 2s", "首段正文 3s", "总耗时 4s"]) {
    expect(html).toContain(text);
  }
  expect(html).not.toMatch(/private-fixture|旧工作树失败|任务线程/);
  expect(html.match(/aria-label="复制"/g)).toHaveLength(2);
});

it("shows an observed reasoning phase without inventing an outline or displaying private provider data", () => {
  const html = renderToStaticMarkup(<GroupReplyProcess expanded live={{
    startedAt: 1, thinkingStartedAt: 2, streamId: "s", botId: "b", thinking: "private-fixture", content: ""
  }} />);
  expect(html).toContain("正在推理");
  expect(html).not.toMatch(/private-fixture|思路摘要/);
});
