import { describe, expect, it } from "vitest";
import { deliveryContract } from "./contract.js";
import { decideFiles, type FileOperation } from "./decision.js";

const svg = "docs/dialog.svg";
const goal = { inputs: ["docs/brief.md"], outputs: [svg] };
const denied: FileOperation = { key: svg, state: "denied", reason: "policy_denied" };
const other: FileOperation = { key: "docs/note.md", state: "applied" };

describe("file delivery is per target and attempt", () => {
  it("does not pass a denied asset as an ordinary text answer", () => {
    expect(decideFiles([denied], [])).toMatchObject({ outcome: "blocked", reason: "policy_denied", applied: 0 });
  });
  it("an unrelated change never clears a denied target, even when no outputs were declared", () => {
    expect(decideFiles([denied, other], [])).toMatchObject({ outcome: "partial", reason: "policy_denied" });
    expect(decideFiles([other], [false])).toMatchObject({ outcome: "partial", reason: "missing_output", missing: 1 });
  });
  it("distinguishes corrected writes from unresolved targets and unknown execution", () => {
    expect(decideFiles([denied, { key: svg, state: "applied" }], [true])).toMatchObject({ outcome: "satisfied" });
    expect(decideFiles([other, { key: svg, state: "writing" }], [true])).toMatchObject({ outcome: "uncertain" });
    expect(decideFiles([{ key: svg, state: "approved" }], [false])).toMatchObject({ applied: 0, outcome: "failed" });
    expect(decideFiles([{ key: svg, state: "requested" }, { key: svg, state: "applied" }], [true]))
      .toMatchObject({ outcome: "partial", reason: "write_failed" });
    expect(decideFiles([other, { ...denied, reason: "user_rejected" }], [false])).toMatchObject({ reason: "user_rejected" });
  });
  it("requires all outputs, even if an executor reports success", () => {
    expect(decideFiles([], [true, false])).toMatchObject({ outcome: "partial", missing: 1 });
    expect(decideFiles([], [true, true])).toMatchObject({ outcome: "satisfied", missing: 0 });
    expect(decideFiles([], [])).toBeUndefined();
  });
});

describe("dispatch contracts", () => {
  it("preserves structured input and output files independently of prose", () => {
    expect(deliveryContract("编辑对话框", goal)).toEqual(goal);
    expect(deliveryContract("请读取 docs/brief.md，修改项目并新增 docs/dialog.svg。")).toEqual(goal);
    expect(deliveryContract("请制作设计稿，交付 docs/dialog.svg。")?.outputs).toEqual([svg]);
    expect(deliveryContract("查看 app.ts 的实现方式，不要修改 app.ts")).toBeUndefined();
    expect(deliveryContract("只读检查，不修改 app.ts，勿新增 test.ts。")).toBeUndefined();
    expect(deliveryContract("读取 app.ts 后不修改 app.ts 但新增 review.md"))
      .toEqual({ inputs: ["app.ts"], outputs: ["review.md"] });
    expect(deliveryContract("若有必要，按需修复 app.ts")).toBeUndefined();
    expect(deliveryContract("读取 docs/brief.md 并交付 “设计/群聊 弹窗.svg”。"))
      .toEqual({ inputs: goal.inputs, outputs: ["设计/群聊 弹窗.svg"] });
    expect(deliveryContract("Read docs/brief.md and create docs/dialog.svg.")).toEqual(goal);
    expect(deliveryContract("新增 foo.md", { inputs: [], outputs: [] })).toBeUndefined();
  });
  it.each(["/tmp/file", "../other", ".git/config", "foo/*", "foo//bar", "C:\\secret", "a\nb", "a/./b", "foo/",
    "dir/CON.svg", "foo/\u202Eexe.svg", "dir/node_modules/index.js"])(
    "rejects an invalid contract before publishing a plan: %s", name => {
      expect(() => deliveryContract("", { outputs: [name] })).toThrow();
    });
});
