import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, test } from "node:test";
import { checkMetroSources, sharedPrefix } from "./metro-sources.mjs";

const root = mkdtempSync(join(tmpdir(), "ocira-metro-"));
after(() => rmSync(root, { recursive: true, force: true }));
const page = "app/login.tsx";
const picker = "src/media/picker.ts";
for (const file of ["apps/ios/" + page, "packages/mobile-shared/" + page,
  "apps/android/" + picker, "packages/mobile-shared/" + picker]) {
  mkdirSync(dirname(join(root, file)), { recursive: true });
  writeFileSync(join(root, file), file);
}

function check(platform, file, ...sources) {
  const sourcesContent = sources.map(source => source.startsWith("/") ? "apps/" + platform + source : source.replace(/^\.\.\/\.\.\//, ""));
  checkMetroSources(root, platform, [file], { sources, sourcesContent });
}

test("the app override replaces the shared implementation only on its own platform", () => {
  check("android", picker, "/" + picker);
  check("ios", picker, sharedPrefix + picker);
  assert.throws(() => check("android", picker, sharedPrefix + picker), /android: missing/);
  assert.throws(() => check("android", picker, "/" + picker, sharedPrefix + picker), /duplicate/);
});

test("both the Expo route and the shared screen must ship", () => {
  check("ios", page, "/" + page, sharedPrefix + page);
  assert.throws(() => check("ios", page, "/" + page), /ios: missing/);
  assert.throws(() => check("ios", page, sharedPrefix + page), /ios: missing/);
});

test("a stale bundle, another app or a second React installation fails verification", () => {
  assert.throws(() => checkMetroSources(root, "android", [picker], {
    sources: ["/" + picker], sourcesContent: ["old"]
  }), /android: stale/);
  assert.throws(() => check("ios", picker, sharedPrefix + picker, "../android/" + picker), /foreign app/);
  assert.throws(() => check("ios", picker, sharedPrefix + picker, sharedPrefix + "node_modules/react/index.js"), /test dependency/);
});
