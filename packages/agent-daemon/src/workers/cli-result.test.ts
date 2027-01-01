import { expect, it } from "vitest";
import { cliProtocol, readCliResult } from "./cli-result.js";

const codex = ["/usr/bin/codex", "exec", "--json", "--", "task"];
const message = { type: "item.completed", item: { type: "agent_message", text: "完成" } };
const finished = { type: "turn.completed" };
const lines = (...events: unknown[]) => events.map(e => JSON.stringify(e)).join("\r\n");

it("binds a complete native result to a normal exit, not an echo in a TUI", () => {
  const buffer = lines({ type: "turn.started" }, message, finished);
  expect(readCliResult("w", codex, buffer, 0)).toEqual({ workerId: "w", protocol: "codex", exitCode: 0, text: "完成" });
  for (const partial of ["", "done", lines(message), lines(finished), lines(message, { type: "turn.failed" }),
    lines(message, finished, { type: "turn.started" }, finished), buffer + "\nnot-json"]) {
    expect(readCliResult("w", codex, partial, 0)).toBeUndefined();
  }
  for (const command of [["other", "--json"], ["codex", "--", "exec", "--json"], ["codex", "exec", "--", "--json"]]) {
    expect(cliProtocol(command)).toBeUndefined();
    expect(readCliResult("w", command, buffer, 0)).toBeUndefined();
  }
  expect(readCliResult("w", codex, buffer, 1)).toBeUndefined();
  expect(readCliResult("w", codex, buffer, null)).toBeUndefined();
  expect(readCliResult("w", codex, buffer, 0, 15)).toBeUndefined();
});

it("requires an explicit final success and answer from agy and Claude print mode", () => {
  const args = ["-p", "--output-format", "stream-json", "--", "task"];
  const agy = ["agy", ...args];
  const claude = ["claude", ...args];
  expect(readCliResult("w", agy, lines({ event: "result", result: { status: "SUCCESS", response: "ok" } }), 0)?.text).toBe("ok");
  expect(readCliResult("w", agy, lines({ event: "result", result: { status: "ERROR", response: "no" } }), 0)).toBeUndefined();
  const result = { type: "result", subtype: "success", is_error: false, result: "ok" };
  expect(readCliResult("w", claude, lines(result), 0)?.text).toBe("ok");
  expect(readCliResult("w", claude, lines({ ...result, is_error: true }), 0)).toBeUndefined();
});
