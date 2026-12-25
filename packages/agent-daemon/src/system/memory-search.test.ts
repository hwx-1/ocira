import { describe, expect, it } from "vitest";
import { memoryIndexKeys, memorySearchQuery, memorySearchScore } from "../memory/search.js";

const incident = "历史故障（对话上下文）：用户说明ContextBudgetError的根因是工具定义过大，当时的处理方式是按需加载工具。仅供排查，当前版本需重新验证。";
const short = "ContextBudgetError：工具定义过大";
const score = (content: string, prompt: string) => memorySearchScore(content, memorySearchQuery(prompt));
const index = (content: string) => memoryIndexKeys({ content, source: "manual", scope: "project", pinned: 0 });

describe("diagnostic recall", () => {
  it.each([
    "那个 8K 一开聊就报错", "８Ｋ 首轮报错", "8192 tokens 第一条消息就失败", "刚开始对话就超出了上下文",
    "上下文超限", "请求超出 Ocira 的本地上下文预算", "8K first-turn failure", "First message fails on an 8k model",
    "The context window was exceeded", "context_length_exceeded"
  ])("matches old evidence even without lexical overlap: %s", prompt => {
    expect(score(short, prompt)).toBeGreaterThan(0);
    expect(score(incident, prompt)).toBeGreaterThan(score("8K 视频首帧解码报错", prompt));
  });

  it("does not infer a diagnosis from common numbers, generic failures or unrelated media", () => {
    for (const prompt of ["报错了", "error", "8192", "8K", "8K 视频导出失败", "8k first frame rendering failed",
      "模型支持 8K 吗？", "刚打开应用就报错", "这个对话怎么了", "18K 首轮报错"]) {
      expect(score(short, prompt)).toBe(0);
    }
    expect(score(short, "调用工具")).toBe(2); // Only the ordinary shared bigram; no diagnostic boost.
    expect(score("8K 首轮报错", "ContextBudgetError")).toBeGreaterThan(0);
    expect(score("8K 首轮报错", "8K 视频导出失败")).toBe(0);
  });

  it("uses the stated symptom or cause, not an assumed cause for all budget errors", () => {
    const other = incident.replace("工具定义过大", "历史消息过长").replace("按需加载工具", "压缩对话历史");
    const prompt = "Oversized tool schemas caused a context overflow";
    expect(score(incident, prompt)).toBeGreaterThan(score(other, prompt));
    expect(score(other, "context overflow, excessive chat history")).toBeGreaterThan(score(incident, "context overflow, excessive chat history"));
    expect(score("首屏卡顿", "sluggish initial load")).toBeGreaterThan(0);
    expect(score("消息重复", "duplicate messages")).toBeGreaterThan(0);
    expect(score("锁文件冲突", "lockfile conflict")).toBeGreaterThan(0);
  });

  it("prefers exact diagnostics and modules, not arbitrary shared path segments", () => {
    expect(score(short, "ContextBudgetError")).toBeGreaterThan(score("上下文超限", "ContextBudgetError"));
    expect(score("网络：ECONNRESET", "ECONNRESET 网络断开怎么修复")).toBeGreaterThan(score("网络断开怎么修复", "ECONNRESET 网络断开怎么修复"));
    expect(score("连接失败（-10101）", "RTC error -10101")).toBeGreaterThan(score("RTC 版本 10101", "RTC error -10101"));
    expect(score("HTTP 503", "HTTP 503")).toBeGreaterThan(score("错误 HTTP 503", "HTTP 503"));
    const query = "packages/agent-daemon/src/model-pool/context-compaction.ts 超限";
    expect(score("context-compaction.ts", query)).toBeGreaterThan(score("packages/agent-daemon/src/model-pool/other.ts", query));
    expect(score("packages/a/index.ts", "packages/b/index.ts")).toBeLessThan(score("b/index.ts", "packages/b/index.ts"));
  });

  it("keeps both scoring passes identical, bounded, hashed, deduplicated and secret-filtered", () => {
    const long = Array.from({ length: 160 }, (_, i) => "a" + i + ".ts").join(" ") + " 8K 首轮报错 ContextBudgetError";
    for (const prompt of [long, "那个 8K 一开聊就报错", "context-compaction.ts ContextBudgetError", "首屏卡顿", "重复消息", short, ""]) {
      const query = memorySearchQuery(prompt);
      expect(query.keys.length).toBeLessThanOrEqual(97);
      expect(new Set(query.keys.map(([key]) => key)).size).toBe(query.keys.length);
      for (const content of [short, incident, "首屏卡顿", "消息重复", "重复消息", "context-compaction.ts", "a10.ts", "a155.ts"]) {
        const postings = new Set(index(content));
        expect([...postings].every(key => /^[0-9a-f]{64}$/.test(key))).toBe(true);
        const sqlScore = query.keys.reduce((sum, [key, weight]) => sum + (postings.has(key) ? weight : 0), 0);
        expect(memorySearchScore(content, query)).toBe(sqlScore);
      }
    }
    expect(index("ContextBudgetError API key: fake-credential-00001")).toEqual([]);
  });
});
