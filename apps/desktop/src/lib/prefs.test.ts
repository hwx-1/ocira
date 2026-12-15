import { expect, test } from "vitest";
import type { LogicalModel, TaskModelOption } from "@myagent/protocol-sdk";
import {
  codeTypography, DEFAULT_PREFS, displayUiFontSize, loadLastModel, parseThemeFile,
  rememberLastModel, resolveLastModel, themePalette, themePreferences
} from "./prefs";

test("imports legacy appearance fields without changing unrelated preferences", () => {
  const patch = parseThemeFile({ theme: "light", background: "#abc", fontSize: "l", sendShortcut: "modEnter" });
  expect(patch).toMatchObject({ theme: "light", background: "#aabbcc", fontSize: "l", uiFontSize: null });
  expect(patch).not.toHaveProperty("sendShortcut");
});

test("round-trips each palette and allows dark mode to reset a legacy contrast", () => {
  const prefs = {
    ...DEFAULT_PREFS, themeContrast: 70,
    lightPalette: { background: "#f9f5ef" },
    darkPalette: { background: "#242424", themeContrast: null, codeFontFamily: '"Courier New"' }
  };
  const patch = parseThemeFile(JSON.parse(JSON.stringify(themePreferences(prefs))));
  expect(themePalette({ ...DEFAULT_PREFS, ...patch }, "light")).toMatchObject({ background: "#f9f5ef", themeContrast: 70 });
  expect(themePalette({ ...DEFAULT_PREFS, ...patch }, "dark")).toMatchObject({ background: "#242424", themeContrast: null });
});

test("preserves the configured code size under interface zoom", () => {
  const prefs = { ...DEFAULT_PREFS, uiFontSize: 20, codeFontSize: 15 };
  expect(displayUiFontSize(prefs)).toBe(20);
  expect(codeTypography(prefs).fontSize * (20 / 13)).toBeCloseTo(15);
});

function createMemoryStorage(): Storage {
  const map = new Map<string, string>();
  return {
    get length() {
      return map.size;
    },
    clear: () => map.clear(),
    getItem: (key: string) => map.get(key) ?? null,
    key: (index: number) => Array.from(map.keys())[index] ?? null,
    removeItem: (key: string) => {
      map.delete(key);
    },
    setItem: (key: string, value: string) => {
      map.set(key, value);
    }
  };
}

function withMemoryStorage<T>(run: () => T): T {
  Object.defineProperty(globalThis, "localStorage", { value: createMemoryStorage(), configurable: true });
  return run();
}

const taskModel = (id: string, patch: Partial<TaskModelOption> = {}): TaskModelOption => ({
  id, displayName: id, source: "byok", actualModelName: id, logicalModelId: id,
  capabilities: [], enabled: true, available: true, ...patch
});

const logicalModel = (id: string): LogicalModel => ({
  id, displayName: id, capabilities: ["reasoning"], contextWindow: 128_000, fallbackIds: []
});

test("remembers the last model per scope so new chats / tasks reuse it", () => {
  withMemoryStorage(() => {
    expect(loadLastModel("chat")).toBe("");
    rememberLastModel("chat", "gpt-5");
    rememberLastModel("task", "byok:m1");
    expect(loadLastModel("chat")).toBe("gpt-5");
    expect(loadLastModel("task")).toBe("byok:m1");
    // 显式选回自动路由：清掉记住的值
    rememberLastModel("chat", "");
    expect(loadLastModel("chat")).toBe("");
    expect(loadLastModel("task")).toBe("byok:m1");
  });
});

test("falls back to auto routing when the remembered model is gone", () => {
  const models = [logicalModel("gpt-5")];
  const taskModels = [taskModel("byok:m1"), taskModel("byok:off", { available: false }), taskModel("pending:free")];
  // 对话视图：逻辑模型 id（含本机型号的 logicalModelId）
  expect(resolveLastModel("chat", models, taskModels, "gpt-5")).toBe("gpt-5");
  expect(resolveLastModel("chat", models, taskModels, "byok:m1")).toBe("byok:m1");
  expect(resolveLastModel("chat", models, taskModels, "retired-model")).toBe("");
  // 任务输入框：任务模型池条目 id，且必须可用、非待激活
  expect(resolveLastModel("task", models, taskModels, "byok:m1")).toBe("byok:m1");
  expect(resolveLastModel("task", models, taskModels, "byok:off")).toBe("");
  expect(resolveLastModel("task", models, taskModels, "pending:free")).toBe("");
  // 模型池未就绪（老引擎）时先沿用记住的值
  expect(resolveLastModel("task", [], null, "byok:m1")).toBe("byok:m1");
  expect(resolveLastModel("chat", [], null, "")).toBe("");
});
