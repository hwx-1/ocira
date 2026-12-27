import { expect, it } from "vitest";
import { summarizeDagError } from "./dag-failure.js";

it("classifies signed tool failures and never forwards provider payloads in the summary", () => {
  expect(summarizeDagError('{"message":"Corrupted thought signature.","secret":"private"}')).toBe("模型网关拒绝了工具调用的思考签名");
  expect(summarizeDagError("unavailable tool 'private'")).not.toContain("private");
  expect(summarizeDagError("unavailable tool 'fs_readFile'")).toContain("fs_readFile");
  expect(summarizeDagError("raw private payload")).not.toContain("private");
});
