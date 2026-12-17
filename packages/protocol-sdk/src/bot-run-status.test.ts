import { expect, it } from "vitest";
import { botRunNeedsAttention, isBotRunActive } from "./bots.js";

it.each([
  ["waiting_input", true, true], ["waiting_approval", true, true],
  ["queued", true, false], ["running", true, false],
  ["completed", false, false], ["cancelled", false, false], ["failed", false, false],
  ["skipped", false, false], ["interrupted", false, false]
] as const)("classifies %s consistently across Bot views", (status, active, attention) => {
  expect(isBotRunActive(status)).toBe(active);
  expect(botRunNeedsAttention(status)).toBe(attention);
});
