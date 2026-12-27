import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { desktopVersion, setDesktopVersion } from "../desktop-version.mjs";

test("normalizes overflow and carries the patch and minor on automatic builds", () => {
  assert.equal(desktopVersion("0.2.101"), "0.3.1");
  assert.equal(desktopVersion("0.2.99", true), "0.3.0");
  assert.equal(desktopVersion("0.3.1", true), "0.3.2");
  assert.equal(desktopVersion("0.9.99", true), "1.0.0");
  assert.equal(desktopVersion("1.9.99", true), "2.0.0");
  assert.equal(desktopVersion("2.19.201"), "4.1.1");
  for (const invalid of ["", "0.2", "0..2", "0.1.-1", "0.2.3-beta"]) {
    assert.throws(() => desktopVersion(invalid), /Invalid desktop version/);
  }
});

test("manual and automatic versions stay in sync without changing dependency versions", t => {
  const dir = mkdtempSync(join(tmpdir(), "ocira-version-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const app = join(dir, "apps/desktop");
  const tauri = join(app, "src-tauri");
  mkdirSync(tauri, { recursive: true });
  const files = [join(app, "package.json"), join(tauri, "tauri.conf.json"),
    join(tauri, "Cargo.toml"), join(tauri, "Cargo.lock")];
  const contents = version => [
    JSON.stringify({ version }), JSON.stringify({ version }),
    `[package]\nname = "myagent-desktop"\nversion = "${version}"\n`,
    `[[package]]\nname = "other"\nversion = "0.2.101"\n[[package]]\nname = "myagent-desktop"\nversion = "${version}"\n`
  ];
  const read = () => files.map(file => readFileSync(file, "utf8"));
  files.forEach((file, i) => writeFileSync(file, contents("0.2.101")[i]));
  assert.equal(setDesktopVersion(dir, "0.2.101"), "0.3.1");
  assert.deepEqual(read(), contents("0.3.1"));
  setDesktopVersion(dir, "0.9.99");
  assert.equal(setDesktopVersion(dir), "1.0.0");
  assert.deepEqual(read(), contents("1.0.0"));
  writeFileSync(files[3], contents("0.9.99")[3]);
  const before = read();
  assert.throws(() => setDesktopVersion(dir), /Expected version/);
  assert.deepEqual(read(), before);
});
