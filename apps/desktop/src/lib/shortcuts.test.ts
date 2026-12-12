import { afterEach, expect, test } from "vitest";
import { bindingOf, findConflicts, formatKeys, matchesBinding, resetBindings, setBinding, shouldSendPrompt } from "./shortcuts";

const key = (name: string, options: Partial<KeyboardEvent> = {}) => ({ key: name, metaKey: false, ctrlKey: false, ...options }) as KeyboardEvent;
const modifier = formatKeys("Mod") === "⌘" ? { metaKey: true } : { ctrlKey: true };

afterEach(resetBindings);

test("recognizes case-insensitive defaults and detects conflicts across global and editor scopes", () => {
  expect(matchesBinding(key("n", modifier), bindingOf("app.newTask"))).toBe(true);
  expect(findConflicts("app.newTask", "Mod+p").map(({ id }) => id)).toEqual(["editor.quickOpen"]);
});

test("a shortcut can be cleared and restored", () => {
  setBinding("app.newTask", "");
  expect(matchesBinding(key("n", modifier), bindingOf("app.newTask"))).toBe(false);
  setBinding("app.newTask", null);
  expect(matchesBinding(key("n", modifier), bindingOf("app.newTask"))).toBe(true);
});

test("only sends multiline prompts with the modifier in multiline mode", () => {
  expect(shouldSendPrompt(key("Enter"), "modEnterMultiline", "one line")).toBe(true);
  expect(shouldSendPrompt(key("Enter"), "modEnterMultiline", "first\nsecond")).toBe(false);
  expect(shouldSendPrompt(key("Enter", modifier), "modEnterMultiline", "first\nsecond")).toBe(true);
  expect(shouldSendPrompt(key("Enter"), "modEnter", "one line")).toBe(false);
  expect(shouldSendPrompt(key("Enter", { ...modifier, isComposing: true }), "modEnter", "one line")).toBe(false);
  expect(shouldSendPrompt(key("Enter", { keyCode: 229 }), "enter", "one line")).toBe(false);
});
