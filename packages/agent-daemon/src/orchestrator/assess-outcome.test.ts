import { describe, expect, it } from "vitest";
import { assessOutcome, describeCheckReason, isRecoverableCheckInLoop } from "./assess-outcome.js";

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

  it.each(["stale", "failed", "pending"] as const)("a %s check blocks delivery without freezing the worker as unverifiable", status => {
    const checks = [{ key: "test", runner: "pnpm", status, ...(status === "failed" ? { exitCode: 1 } : {}) }];
    const result = assessOutcome({status:"completed", round:1, checks});
    expect(result).toMatchObject({status:"failed", unverifiable: false, checks});
    expect(result.error).toContain("pnpm");
    if (status === "failed") expect(result.error).toContain("退出码 1");
  });

  it("allows non-strict tasks to deliver when checks are only environment-blocked or superseded, while strict mode rejects blocked checks", () => {
    const blocked = [{ key: "test", runner: "pytest", status: "blocked" as const, reason: "command_not_found" as const, exitCode: 127 }];
    expect(assessOutcome({ status: "completed", round: 1, checks: blocked }))
      .toMatchObject({ status: "completed", evidence: "executor", checks: blocked });
    const strict = assessOutcome({ status: "completed", round: 1, checks: blocked, strictChecks: true });
    expect(strict).toMatchObject({ status: "failed", unverifiable: false, checks: blocked });
    expect(strict.error).toContain("pytest");
    expect(strict.error).toContain("127");

    const superseded = [
      { key: "old", runner: "vitest", status: "blocked" as const, reason: "command_not_found" as const, exitCode: 127, superseded: true },
      { key: "new", runner: "pnpm", status: "passed" as const, exitCode: 0 }
    ];
    expect(assessOutcome({ status: "completed", round: 1, checks: superseded, strictChecks: true }))
      .toMatchObject({ status: "completed", evidence: "executor", checks: superseded });
  });

  it("classifies recoverable in-loop checks and formats specific reasons", () => {
    expect(isRecoverableCheckInLoop({ key: "a", runner: "pnpm", status: "stale" })).toBe(true);
    expect(isRecoverableCheckInLoop({ key: "a", runner: "pnpm", status: "pending" })).toBe(true);
    expect(isRecoverableCheckInLoop({ key: "a", runner: "pnpm", status: "failed", exitCode: 1 })).toBe(true);
    expect(isRecoverableCheckInLoop({ key: "a", runner: "pnpm", status: "blocked", reason: "timeout" })).toBe(true);
    expect(isRecoverableCheckInLoop({ key: "a", runner: "pytest", status: "blocked", reason: "command_not_found" })).toBe(true);
    expect(isRecoverableCheckInLoop({ key: "a", runner: "pnpm", status: "blocked", reason: "rejected" })).toBe(false);
    expect(isRecoverableCheckInLoop({ key: "a", runner: "pnpm", status: "blocked", reason: "snapshot_limit" })).toBe(false);
    expect(isRecoverableCheckInLoop({ key: "a", runner: "pnpm", status: "blocked", reason: "timeout", superseded: true })).toBe(false);
    expect(isRecoverableCheckInLoop({ key: "a", runner: "pnpm", status: "blocked", reason: "snapshot_limit", unhashedPass: true })).toBe(false);
    expect(describeCheckReason({ key: "a", runner: "pnpm", status: "blocked", reason: "timeout" })).toContain("超时");
    expect(describeCheckReason({ key: "a", runner: "pnpm", status: "blocked", reason: "rejected" })).toContain("授权");
  });
});
