import assert from "node:assert/strict";
import { test } from "node:test";
import { applyUpdateMirror } from "../apply-update-mirror.mjs";

const config = () => ({
  plugins: {
    updater: {
      endpoints: ["https://github.com/hwx-1/ocira/releases/latest/download/latest.json"]
    }
  }
});

test("prepends an https mirror while keeping the GitHub fallback", () => {
  const updated = applyUpdateMirror(config(), "https://cdn.example.com/ocira/latest.json");
  assert.deepEqual(updated.plugins.updater.endpoints, [
    "https://cdn.example.com/ocira/latest.json",
    "https://github.com/hwx-1/ocira/releases/latest/download/latest.json"
  ]);
});

test("does not duplicate an already configured mirror", () => {
  const updated = applyUpdateMirror(
    {
      plugins: {
        updater: {
          endpoints: [
            "https://cdn.example.com/ocira/latest.json",
            "https://github.com/hwx-1/ocira/releases/latest/download/latest.json"
          ]
        }
      }
    },
    "https://cdn.example.com/ocira/latest.json"
  );
  assert.deepEqual(updated.plugins.updater.endpoints, [
    "https://cdn.example.com/ocira/latest.json",
    "https://github.com/hwx-1/ocira/releases/latest/download/latest.json"
  ]);
});

test("keeps the config unchanged when no mirror is configured", () => {
  const original = config();
  assert.deepEqual(applyUpdateMirror(original, ""), original);
});

test("rejects non-https mirrors", () => {
  assert.throws(
    () => applyUpdateMirror(config(), "http://cdn.example.com/ocira/latest.json"),
    /https/
  );
});
