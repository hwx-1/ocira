import { afterEach, expect, test } from "vitest";
import { bindingOf, canBindShortcut, eventToKeys, findConflicts, formatKeys, matchesBinding, resetBindings, setBinding, shouldSendPrompt } from "./shortcuts";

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

test("editor and terminal can be visible together; conflicts and fixed commands cannot be written", () => {
  expect(findConflicts("workspace.newTerminal", "Mod+p").map(({ id }) => id)).toEqual(["editor.quickOpen"]);
  expect(setBinding("workspace.newTerminal", "Mod+p")).toBe(false);
  expect(bindingOf("workspace.newTerminal")).toBe("Mod+T");
  expect(setBinding("editor.save", "Mod+z")).toBe(false);
  expect(bindingOf("editor.save")).toBe("Mod+S");
  expect(setBinding("missing", "Mod+q")).toBe(false);
});

test("reserves focus navigation and preserves composed/AltGraph text entry", () => {
  expect(canBindShortcut("Tab")).toBe(false);
  expect(canBindShortcut("Mod+Tab")).toBe(false);
  expect(canBindShortcut("Escape")).toBe(false);
  expect(canBindShortcut("a")).toBe(false);
  expect(canBindShortcut("F8")).toBe(true);
  expect(setBinding("app.newTask", "shift+mod+m")).toBe(true);
  expect(bindingOf("app.newTask")).toBe("Mod+Shift+m");
  const altGraph = key("m", { ...modifier, shiftKey: true, getModifierState: (k) => k === "AltGraph" });
  expect(eventToKeys(altGraph)).toBeNull();
  expect(matchesBinding(altGraph, bindingOf("app.newTask"))).toBe(false);
});
