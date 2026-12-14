import { describe, expect, it } from "vitest";
import { composerControl } from "./composer-control";

const base = { busy: false, allowQueue: true, hasDraft: false, sendBlocked: false };

describe("发送键 / 停止键合并", () => {
  it("空闲时始终是发送键", () => {
    expect(composerControl(base)).toBe("send");
    expect(composerControl({ ...base, hasDraft: true })).toBe("send");
    expect(composerControl({ ...base, allowQueue: false, hasDraft: true })).toBe("send");
  });

  it("执行中且没有草稿时显示停止键", () => {
    expect(composerControl({ ...base, busy: true })).toBe("stop");
    expect(composerControl({ ...base, busy: true, hasDraft: false })).toBe("stop");
  });

  it("执行中禁止追加时一直是停止键", () => {
    expect(composerControl({ ...base, busy: true, allowQueue: false, hasDraft: true })).toBe("stop");
  });

  it("执行中允许排队且已输入内容时切换为发送键（加入等待队列）", () => {
    expect(composerControl({ ...base, busy: true, allowQueue: true, hasDraft: true })).toBe("send");
  });

  it("执行中发送被阻断时仍显示停止键，避免无法停止", () => {
    expect(composerControl({ ...base, busy: true, allowQueue: true, hasDraft: true, sendBlocked: true })).toBe("stop");
  });
});
