import { afterEach, expect, it, vi } from "vitest";
import { availableDefault, projectModelKey, readModelChoices, taskPickerChoice, taskPickerDisplay, withChoice } from "./model-preferences";
import { taskRouteRequest } from "./task-models";

afterEach(() => vi.unstubAllGlobals());

it("remembers new-thread models per project without overriding saved conversations or Bot locks", () => {
  const choices = withChoice(new Map(), projectModelKey("/work/One/"), "model-a");
  expect(taskPickerChoice(choices, "/work/One", null).modelId).toBe("model-a");
  expect(taskPickerChoice(choices, "/work/one", null).modelId).toBe("");
  expect(taskPickerChoice(choices, "/work/One", "other", { mode: "manual", modelId: "saved" }))
    .toEqual({ modelId: "saved", changed: false });
  const bot = taskPickerChoice(choices, "/work/One", "bot");
  expect(taskRouteRequest({ ...bot, followUp: true, hasModelDirectory: true, summoned: false })).toEqual({});
});

it("restores independent edits including an explicit Auto and releases only the acknowledged task", () => {
  const old = { mode: "manual" as const, modelId: "old" };
  const choices = withChoice(withChoice(new Map(), "task:a", "new"), "task:b", "");
  vi.stubGlobal("localStorage", { getItem: () => JSON.stringify([...choices]) });
  const restored = readModelChoices("test");
  expect(taskPickerChoice(restored, "/work", "a", old)).toEqual({ modelId: "new", changed: true });
  const after = withChoice(restored, "task:a", null);
  expect(taskPickerChoice(after, "/work", "a", old)).toEqual({ modelId: "old", changed: false });
  const reset = taskPickerChoice(after, "/work", "b", old);
  expect(taskRouteRequest({ ...reset, followUp: true, hasModelDirectory: true, summoned: false }))
    .toEqual({ modelChoice: { mode: "auto" } });
});

it("ignores invalid or inaccessible saved choices", () => {
  const getItem = vi.fn().mockReturnValueOnce("broken").mockReturnValueOnce('[["task:a",4],null,{}]')
    .mockImplementation(() => { throw new Error("blocked"); });
  vi.stubGlobal("localStorage", { getItem });
  for (let n = 0; n < 3; n++) expect(readModelChoices("test").size).toBe(0);
});

it("resolves inherited logical and physical IDs and skips missing, offline and pending choices", () => {
  const directory = [
    { id: "route", logicalModelId: "model", available: true },
    { id: "offline", logicalModelId: "disabled", available: false },
    { id: "pending:setup", available: true }
  ] as import("@myagent/protocol-sdk").TaskModelOption[];
  expect(availableDefault("task", "route", directory)).toBe("route");
  expect(taskPickerDisplay("", false, "model", directory)).toBe("route");
  expect(taskPickerDisplay("", false, "route", directory)).toBe("route");
  expect(taskPickerDisplay("", true, "model", directory)).toBe("");
  expect(taskPickerDisplay("custom", true, "model", directory)).toBe("custom");
  expect(taskPickerDisplay("", false, "missing", directory)).toBe("missing");
  expect(availableDefault("chat", "model", directory)).toBe("model");
  expect(availableDefault("task", "model", directory)).toBe("");
  expect(availableDefault("chat", "disabled", directory)).toBe("");
  expect(availableDefault("task", "pending:setup", directory)).toBe("");
  expect(availableDefault("task", "route", null)).toBe("route");
  expect(availableDefault("chat", "", directory)).toBe("");
});
