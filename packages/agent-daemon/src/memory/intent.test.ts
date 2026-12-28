import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { rankMemoryContext } from "./ranking.js";
import type { MemoryContextCandidate } from "./types.js";

const projectPath = resolve("intent");
function project(content: string, index: number): MemoryContextCandidate {
  return { id: String(index), content, scope: "project", projectPath, botId: null,
    source: "manual", pinned: false, updatedAt: index };
}
function ranked(query: string, ...docs: string[]) {
  return rankMemoryContext(docs.map(project), { query, projectPath }).project.map(row => row.content);
}

describe("memory relevance and conflicting response preferences", () => {
  it.each([
    ["请用英文回复，解决这个问题", "默认使用中文回答"],
    ["请详细回答这个问题", "简短回答"],
    ["reply in Japanese", "answer in English"],
    ["please give a brief answer", "详细回答"],
    ["这次不要用中文回复", "默认使用中文回答"],
    ["这次不要用中文", "默认用中文回复"],
    ["不要用中文，改用英文回答", "中文回复"],
    ["这次请用英文回答，不要写代码", "默认使用中文回答"],
    ["不要写代码，请用英文回答", "默认用中文回复"],
    ["Don't reply in English this time", "reply in English"],
    ["please do not use English for your reply", "reply in English"],
    ["这次不要简短回答", "简短回答"],
    ["不要详细回答", "详细回答"],
    ["请用中文回答", "以后不要用中文回复"]
  ])("respects the current formatting instruction even with a pin (%s)", (query, content) => {
    const row = { ...project(content, 0), pinned: true, scope: "global" as const, projectPath: null };
    expect(rankMemoryContext([row], { query, projectPath }).global).toEqual([]);
    expect(rankMemoryContext([row], { query: "explain a component", projectPath }).global).toEqual([row]);
  });

  it.each([
    ["这次不要用中文回答", "默认用英文回复"],
    ["这次不要简短回答", "详细回答"],
    ["不要详细回答", "简短回答"],
    ["不要写代码，请用中文回答", "中文回复"],
    ["Don't reply in English", "answer in Japanese"],
    ["用英文回答，不要用中文", "以后不要用中文回复"],
    ["请回答这个问题，中文文档用什么字体", "reply in English"]
  ])("preserves compatible preferences for %s", (query, content) => {
    const row = { ...project(content, 0), pinned: true, scope: "global" as const, projectPath: null };
    expect(rankMemoryContext([row], { query, projectPath }).global).toEqual([row]);
  });

  it.each([
    ["安装一个新的日期处理库", "本项目统一使用 pnpm 管理依赖。"],
    ["一开始聊天就爆 8K", "ContextBudgetError 是过去首轮失败时的报错。"],
    ["那个每次消息发两遍的问题", "消息重复时曾发现重复订阅。"],
    ["ts 类型检查", "pnpm typecheck"],
    ["the port is already in use", "本机调试历史错误 EADDRINUSE。"],
    ["启动时提示地址被别人占了", "绑定失败时曾出现 EADDRINUSE。"],
    ["磁盘空间不足", "缓存写入失败时曾收到 ENOSPC。"],
    ["connection reset by peer", "上次上传异常的错误码是 ECONNRESET。"],
    ["服务连接被拒绝", "启动探测曾遇到 ECONNREFUSED。"],
    ["no such file or directory", "之前 ENOENT 时检查了工作目录。"],
    ["permission denied", "历史报错为 EACCES。"],
    ["check_job_status", "服务层入口是 checkJobStatus"],
    ["userListId", "列表键为 user_list_id"],
    ["说明项目测试方式。", "历史验证（回归测试）：npm test 曾在两个任务通过。"]
  ])("retains original prose for %s", (query, doc) => {
    expect(ranked(query, doc, "当前项目之前的说明。")).toContain(doc);
  });

  it("can use a separated Chinese modifier as a last resort but never instead of an exact match", () => {
    const desktop = "桌面客户端采用 stdio 与守护进程连接。";
    const exact = "桌面端通信走本地管道。";
    const files = "文件上传使用分块校验。";
    expect(ranked("桌面端怎么和引擎通信", desktop)).toEqual([desktop]);
    expect(ranked("这些文件还没传完", files)).toEqual([files]);
    expect(ranked("这些文件还没传完", files, "上传文件先压缩。")).toHaveLength(1);
    expect(ranked("桌面端怎么和引擎通信", desktop, exact)).toEqual([exact]);
    expect(ranked("桌面以外的终端是什么", desktop)).toEqual([]);
    expect(ranked("桌面用什么擦才干净", desktop)).toEqual([]);
    expect(ranked("这些文件柜能装多少", files)).toEqual([]);
  });

  it("does not treat ambiguous fragments as symptoms, or drop a second topic", () => {
    expect(ranked("地址被占用的房子如何收租", "曾有 EADDRINUSE。")).toEqual([]);
    expect(ranked("服务地址这次正常，怎么导出", "曾有 EADDRINUSE。")).toEqual([]);
    expect(ranked("8K 电视适合多大客厅", "8K 模型首轮上下文超限。")).toEqual([]);
    expect(ranked("给窗户旁的窗口种植物", "窗口渲染失败。")).toEqual([]);
    expect(ranked("构建 pnpm", "构建使用 pnpm", "历史构建记录")).toHaveLength(2);
    expect(ranked("回顾依赖管理的选择依据和 ERR_NO_RESULTS 的经验。",
      "项目决策（依赖管理）：选用 pnpm。", "ERR_NO_RESULTS 的历史故障说明。")).toHaveLength(2);
  });
});
