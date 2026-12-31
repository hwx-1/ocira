import { expect, test } from "vitest";
import { deriveConversationTitle, simplifyTaskTitle } from "./task-title.js";

test("长中文长句收敛为简短可读标题，不落满整句", () => {
  const raw = "我发送的信息，展示在项目中能不能优化一下，现在完全是我说什么就把我发的信息当作项目对话的 title";
  const title = deriveConversationTitle(raw);
  expect(title).toBe("我发送的信息、展示在项目中能不能优化一下");
  expect(title.length).toBeLessThan(28);
  expect(title).not.toContain("项目对话的 title");
  expect(raw).toContain("现在完全是");
});

test("英文长句保留单词边界，按视觉宽度截断", () => {
  const title = deriveConversationTitle(
    "Please help me optimize how the conversation title is generated in the project sidebar so it is not the raw first message"
  );
  expect(title).toBe("optimize how the conversation title…");
});

test("代码块与换行输入：去掉围栏代码块、折叠为单行", () => {
  const raw = "```ts\nconst secret = 1;\n```\n排查登录失败\n第二行说明详情";
  const title = deriveConversationTitle(raw);
  expect(title).toBe("排查登录失败");
  expect(title).not.toContain("\n");
  expect(title).not.toContain("const");
});

test("去掉 Markdown 装饰与 URL，保留可读文字", () => {
  expect(deriveConversationTitle("## 修复**登录**问题\n- 第一步\n- 第二步", "Untitled chat")).toBe("修复登录问题");
  const withUrl = deriveConversationTitle("参考 https://example.com/a/b?c=d 的接口");
  expect(withUrl).not.toContain("example.com");
  expect(withUrl).toBe("参考的接口");
});

test("纯代码块、纯 URL、纯符号、空白输入回退到调用方传入的默认标题", () => {
  expect(deriveConversationTitle("```bash\npnpm build\n```")).toBe("新对话");
  expect(deriveConversationTitle("https://example.com/a/b?c=d")).toBe("新对话");
  expect(deriveConversationTitle("？？？", "Untitled chat")).toBe("Untitled chat");
  expect(deriveConversationTitle("   \n  ", "新对话")).toBe("新对话");
  expect(deriveConversationTitle("# ! @ & *")).toBe("新对话");
});

test("极短输入直接保留可读文字", () => {
  expect(deriveConversationTitle("你好")).toBe("你好");
  expect(deriveConversationTitle("在吗？")).toBe("在吗");
  expect(deriveConversationTitle("ok")).toBe("ok");
});

test("英文逗号并列长句超长时取前核心意群", () => {
  expect(deriveConversationTitle("a very long english prompt, with several clauses, continues further"))
    .toBe("a very long english prompt");
});

test("simplifyTaskTitle 在无可读文字时返回空串，交由调用方选择本地化默认标题", () => {
  expect(simplifyTaskTitle("```\ncode only\n```")).toBe("");
  expect(simplifyTaskTitle("***")).toBe("");
  expect(simplifyTaskTitle("")).toBe("");
});
