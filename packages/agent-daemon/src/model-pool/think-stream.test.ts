import { describe, expect, it } from "vitest";
import { ThinkStreamSplitter } from "./think-stream.js";

describe("ThinkStreamSplitter", () => {
  it("splits inline <think>...</think> across chunk boundaries", () => {
    const splitter = new ThinkStreamSplitter();
    const chunks = ["<thi", "nk>先分析", "问题</thi", "nk>最终", "结论"];
    let thinking = "";
    let text = "";
    for (const chunk of chunks) {
      const part = splitter.push(chunk);
      thinking += part.thinking;
      text += part.text;
    }
    const tail = splitter.flush();
    thinking += tail.thinking;
    text += tail.text;
    expect(thinking).toBe("先分析问题");
    expect(text).toBe("最终结论");
  });

  it("passes plain text through untouched", () => {
    const splitter = new ThinkStreamSplitter();
    const p1 = splitter.push("Hello ");
    const p2 = splitter.push("World");
    const tail = splitter.flush();
    expect(p1.thinking + p2.thinking + tail.thinking).toBe("");
    expect(p1.text + p2.text + tail.text).toBe("Hello World");
  });
});
