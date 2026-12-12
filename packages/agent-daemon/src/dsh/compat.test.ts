import { describe, expect, it } from "vitest";
import { analyzeDshCompatibility, parseDshMetadata } from "./compat.js";

describe("DSH 兼容检测", () => {
  it("支持 tools/config 子集，拒绝未支持的私有 inject，不返回空服务假成功", () => {
    const supported = analyzeDshCompatibility({ inject: ["tools", "config"] });
    expect(supported.status).toBe("supported");
    expect(supported.missingServices).toEqual([]);

    const incompatible = analyzeDshCompatibility({ inject: ["tools", "sessions", "sandbox"] });
    expect(incompatible.status).toBe("incompatible");
    expect(incompatible.missingServices).toEqual(["sandbox", "sessions"]);
  });

  it("从 package.json 只读解析 cordis.inject 和显式 API 声明", () => {
    const metadata = parseDshMetadata(JSON.stringify({ name: "dsh-x", cordis: { inject: ["tools"] }, myagent: { apis: ["ctx.tools.register"] } }));
    expect(metadata.cordis?.inject).toEqual(["tools"]);
    expect(analyzeDshCompatibility(metadata).status).toBe("supported");
    expect(analyzeDshCompatibility({ myagent: { apis: ["ctx.ui.slots.inject"] } }).status).toBe("incompatible");
  });
});
