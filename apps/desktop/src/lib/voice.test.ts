import { describe, expect, it } from "vitest";
import { applyDictionary } from "./voice";
import { toAccelerator } from "../hooks/useVoiceInput";

describe("applyDictionary", () => {
  it("单个词条：把大小写不一致的写法规范成词典写法", () => {
    expect(applyDictionary("今天用 myagent 跑任务", ["MyAgent"])).toBe("今天用 MyAgent 跑任务");
    expect(applyDictionary("MYAGENT 和 myagent", ["MyAgent"])).toBe("MyAgent 和 MyAgent");
  });

  it("错词 => 正词：替换识别出的错词", () => {
    expect(applyDictionary("打开 vs code 编辑器", ["vs code => VS Code"])).toBe("打开 VS Code 编辑器");
  });

  it("空词典 / 空词条不影响文本", () => {
    expect(applyDictionary("保持原样", [])).toBe("保持原样");
    expect(applyDictionary("保持原样", ["  "])).toBe("保持原样");
  });

  it("词条里的正则特殊字符按字面匹配", () => {
    expect(applyDictionary("调用 fs.readFile() 读取", ["fs.readFile() => fs.readFile"])).toBe(
      "调用 fs.readFile 读取"
    );
  });
});

describe("toAccelerator", () => {
  it("把绑定写法转成 Tauri 加速键写法", () => {
    expect(toAccelerator("Mod+Alt+V")).toBe("CommandOrControl+Alt+V");
    expect(toAccelerator("Mod+Shift+P")).toBe("CommandOrControl+Shift+P");
    expect(toAccelerator("Mod+,")).toBe("CommandOrControl+,");
    expect(toAccelerator("Mod+Enter")).toBe("CommandOrControl+Enter");
  });
});
