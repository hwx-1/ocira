import { describe, expect, it } from "vitest";
import { assessOutcome } from "./assess-outcome.js";

describe("outcome evidence", () => {
  it("requires an actual question with the correct round, never an anonymous wait", () => {
    const input = { requestId: "e6b7a21e-8c22-49e9-a572-fcf302ca63ce", round: 1,
      sections: [{ nodeId: "node", questions: [{question: "选择哪一个目录？"}] }] };
    expect(assessOutcome({status: "waiting_input", round: 1, input})).toMatchObject({status: "waiting_input", input});
    expect(assessOutcome({status: "waiting_input", round: 2, input}).status).toBe("failed");
    expect(assessOutcome({status: "waiting_input", round: 1}).status).toBe("failed");
  });

  it("a provisional report can veto completion but cannot overrule a cancellation or failure", () => {
    expect(assessOutcome({status:"completed", round:1, reportError:"no build"})).toMatchObject({status:"failed", error:"no build"});
    expect(assessOutcome({status:"cancelled", round:1, reportError:"no build"}).status).toBe("cancelled");
    expect(assessOutcome({status:"failed", round:1, reviewed:true}).status).toBe("failed");
  });

  it("never infers CLI completion from an unreviewed screen", () => {
    expect(assessOutcome({status:"completed", round:1, cli:true})).toMatchObject({status:"failed", unverifiable:true});
    expect(assessOutcome({status:"completed", round:1, cli:true, reviewed:true})).toMatchObject({status:"completed", evidence:"user_review"});
  });

  it.each(["stale", "blocked", "failed", "pending"] as const)("a %s check blocks delivery", status => {
    const checks = [{ key: "test", runner: "pnpm", status }];
    expect(assessOutcome({status:"completed", round:1, checks})).toMatchObject({status:"failed", checks});
  });
});
