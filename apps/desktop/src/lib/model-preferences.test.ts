import { afterEach, expect, it, vi } from "vitest";
import { projectModelKey, readModelChoices, taskPickerChoice, withChoice } from "./model-preferences";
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
