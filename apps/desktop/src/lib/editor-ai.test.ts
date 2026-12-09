import { describe, expect, it } from "vitest";
import { buildEditPrompt } from "./editor-ai";

const base = { relPath: "src/lib/api.ts", language: "typescript", instruction: "把 fetch 换成 request 封装" };

describe("buildEditPrompt", () => {
  it("无选区：只给文件路径与要求，不出现代码块", () => {
    const prompt = buildEditPrompt({ ...base, selection: null });
    expect(prompt).toContain("请在当前项目里直接修改文件：src/lib/api.ts");
    expect(prompt).toContain("把 fetch 换成 request 封装");
    expect(prompt).not.toContain("```");
    expect(prompt).not.toContain("当前选中");
  });

  it("有选区：带行号与语言标记的代码块", () => {
    const prompt = buildEditPrompt({
      ...base,
      selection: { text: "const res = await fetch(url);", startLine: 3, endLine: 3 }
    });
    expect(prompt).toContain("第 3-3 行");
    expect(prompt).toContain("```typescript");
    expect(prompt).toContain("const res = await fetch(url);");
  });

  it("保留执行约束，避免 Agent 扩大改动面", () => {
    const prompt = buildEditPrompt({ ...base, selection: null });
    expect(prompt).toContain("不要新建副本或临时文件");
    expect(prompt).toContain("不要顺带重构无关代码");
  });

  it("指令首尾空白被裁掉（避免用户粘贴带缩进的指令把格式带歪）", () => {
    const prompt = buildEditPrompt({ ...base, instruction: "  改 async  ", selection: null });
    expect(prompt).toContain("修改要求：\n改 async\n");
  });
});
