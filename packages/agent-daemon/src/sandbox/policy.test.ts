import { describe, expect, it } from "vitest";
import { isForcedManualApproval } from "./policy.js";

describe("强制人工审批边界", () => {
  it("所有电脑动作与计划审查始终强制；普通工具仍可走全局策略", () => {
    for (const action of [
      "computer.screenshot",
      "computer.click",
      "computer.type",
      "computer.keys",
      "computer.scroll",
      "computer.session",
      "plan.review"
    ]) {
      expect(isForcedManualApproval(action), action).toBe(true);
    }
    for (const action of ["mcp.tool", "fs.writeFile", "pty.execCommand", "terminal.input"]) {
      expect(isForcedManualApproval(action), action).toBe(false);
    }
  });
});
