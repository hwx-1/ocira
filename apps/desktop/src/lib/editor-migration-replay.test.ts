import { expect, test, vi } from "vitest";
import type { EditorMigrationReceipt } from "@myagent/protocol-sdk";

const request = vi.hoisted(() => vi.fn());
vi.mock("./daemon-rpc", () => ({ daemonRpc: { request } }));
vi.mock("./window-chrome", () => ({ applyWindowChrome: vi.fn() }));

test("lost acknowledgement retries without reinstalling a preference the user reset", async () => {
  const storage = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => { storage.set(key, value); },
  });
  vi.stubGlobal("window", {
    __TAURI_INTERNALS__: {},
    matchMedia: () => ({ matches: false }),
    dispatchEvent: vi.fn(),
  });
  vi.stubGlobal("document", {
    documentElement: { dataset: {}, style: { setProperty() {}, removeProperty() {} } }
  });
  try {
    const { editorMigrationRpc } = await import("./editor-migration");
    const { loadPrefs, savePrefs } = await import("./prefs");
    const receipt: EditorMigrationReceipt = {
      batchId: "fixture", createdAt: 1, added: 0, skipped: 1, failed: 0, undone: 0,
      projects: [], details: [], devicePending: true,
      deviceChanges: [{ key: "codeFontSize", before: null, after: 17 }],
    };
    let dropped = true;
    request.mockImplementation(async (method: string) => {
      if (method === "migration.apply") return receipt;
      if (method === "migration.receipts") return [receipt];
      if (method === "migration.deviceResult") {
        if (dropped) { dropped = false; throw new Error("Connection dropped"); }
        return { ...receipt, added: 1, skipped: 0, devicePending: false, deviceChanges: undefined };
      }
      throw new Error(method);
    });
    expect((await editorMigrationRpc.apply({ token: "token", ids: ["one"] })).devicePending).toBe(true);
    expect(loadPrefs().codeFontSize).toBe(17);
    savePrefs({ ...loadPrefs(), codeFontSize: null });
    expect((await editorMigrationRpc.retryDevice(receipt)).devicePending).toBe(false);
    expect(request).toHaveBeenLastCalledWith("migration.deviceResult", { batchId: "fixture", operation: "apply", failedKeys: [] });
    expect(loadPrefs().codeFontSize).toBeNull();
  } finally { vi.unstubAllGlobals(); }
});
