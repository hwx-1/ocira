import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { checkMetroSources } from "./metro-sources.mjs";

const root = mkdtempSync(join(tmpdir(), "ocira-metro-"));
after(() => rmSync(root, { recursive: true, force: true }));
for (const file of ["shared.ts", "picker.ts", "picker.android.ts", "view.tsx", "view.native.tsx", "view.ios.tsx"]) {
  writeFileSync(join(root, file), file);
}

function check(platform, file, bundled, content = bundled) {
  checkMetroSources(root, platform, [file], { sources: ["/" + bundled], sourcesContent: [content] });
}

test("Metro uses platform, native and shared sources in order", () => {
  check("ios", "picker.ts", "picker.ts");
  check("android", "picker.ts", "picker.android.ts");
  check("android", "view.tsx", "view.native.tsx");
  check("ios", "view.tsx", "view.ios.tsx");
  check("android", "shared.ts", "shared.ts");
});

test("a missing platform implementation cannot be hidden by a generic bundle", () => {
  assert.throws(() => check("android", "picker.ts", "picker.ts"), /android: missing picker\.android\.ts/);
  assert.throws(() => check("ios", "shared.ts", "picker.ts"), /ios: missing shared\.ts/);
});

test("the bundle must match the selected file on disk", () => {
  assert.throws(() => check("android", "picker.ts", "picker.android.ts", "picker.ts"), /android: stale picker\.android\.ts/);
  assert.throws(() => check("ios", "shared.ts", "shared.ts", "old"), /ios: stale shared\.ts/);
});
