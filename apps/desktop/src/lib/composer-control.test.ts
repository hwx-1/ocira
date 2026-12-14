import { describe, expect, it } from "vitest";
import { composerControl } from "./composer-control";

describe("发送键 / 停止键合并", () => {
  it("空闲时是发送键", () => {
    expect(composerControl({ busy: false })).toBe("send");
  });

  it("执行中始终是停止键（回车只做排队，停止只能鼠标点击按钮）", () => {
    expect(composerControl({ busy: true })).toBe("stop");
  });
});
