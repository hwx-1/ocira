import assert from "node:assert/strict";
import { test } from "node:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { assembleDesktopRelease, stageDesktopAssets } from "../desktop-artifacts.mjs";
import { publishDesktopRelease } from "../publish-desktop-release.mjs";

const version = "1.2.3";
const tag = "v" + version;
const repo = "fixture/desktop";
const base = `https://github.com/${repo}/releases/download/${tag}/`;
const env = { GITHUB_REF_TYPE: "tag", GITHUB_REF_NAME: tag, GITHUB_REPOSITORY: repo, GH_TOKEN: "fixture" };
const macArm = "Ocira_1.2.3_macOS_Apple-Silicon-M-Series_arm64.dmg";
const macIntel = "Ocira_1.2.3_macOS_Intel_x64.dmg";
const windows = "Ocira_1.2.3_Windows_x64-setup.exe";

function fixture(t, installerOnly = false) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ocira-release-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const output = path.join(root, "desktop-assets");
  for (const [target, installer, signed] of [
    ["x86_64-pc-windows-msvc", "nsis/Ocira_1.2.3_x64-setup.exe", "nsis/Ocira_1.2.3_x64-setup.exe"],
    ["x86_64-apple-darwin", "dmg/Ocira_1.2.3_x64.dmg", "macos/Ocira.app.tar.gz"],
    ["aarch64-apple-darwin", "dmg/Ocira_1.2.3_aarch64.dmg", "macos/Ocira.app.tar.gz"]
  ]) {
    const bundle = path.join(root, target);
    function write(name, data) {
      const file = path.join(bundle, name);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, data);
    }
    write(installer, target);
    if (!installerOnly) {
      if (installer !== signed) write(signed, "update-" + target);
      write(signed + ".sig", "signed-" + target + "\n");
    }
    stageDesktopAssets(bundle, target, version, output, installerOnly);
  }
  return output;
}

test("unsigned verification artifacts carry the chip and OS even when downloaded separately", t => {
  const dir = fixture(t, true);
  assert.deepEqual(fs.readdirSync(dir).sort(), [macArm, macIntel, windows].sort());
  assert.equal(fs.readFileSync(path.join(dir, macArm), "utf8"), "aarch64-apple-darwin");
  assert.equal(fs.readFileSync(path.join(dir, macIntel), "utf8"), "x86_64-apple-darwin");
});

test("parallel jobs retain both macOS archives, Windows installer bytes and all six updater keys", t => {
  const dir = fixture(t);
  const { body, files } = assembleDesktopRelease(dir, repo, tag);
  assert.equal(files.length, 9);
  assert.equal(new Set(files).size, 9);
  for (const file of [macArm, macIntel, windows]) assert.ok(body.includes("(" + base + file + ")"));
  assert.equal(fs.readFileSync(path.join(dir, windows), "utf8"), "x86_64-pc-windows-msvc");
  const manifest = JSON.parse(fs.readFileSync(path.join(dir, "latest.json"), "utf8"));
  assert.equal(manifest.version, version);
  assert.equal(Object.keys(manifest.platforms).length, 6);
  for (const [key, bundle, file, triple] of [
    ["darwin-aarch64", "app", "Ocira_aarch64.app.tar.gz", "aarch64-apple-darwin"],
    ["darwin-x86_64", "app", "Ocira_x64.app.tar.gz", "x86_64-apple-darwin"],
    ["windows-x86_64", "nsis", windows, "x86_64-pc-windows-msvc"]
  ]) {
    const entry = { url: base + file, signature: "signed-" + triple };
    assert.deepEqual(manifest.platforms[key], entry);
    assert.deepEqual(manifest.platforms[key + "-" + bundle], entry);
    assert.ok(files.includes(path.join(dir, file + ".sig")));
    if (bundle === "app") assert.equal(fs.readFileSync(path.join(dir, file), "utf8"), "update-" + triple);
  }
});

test("missing or mixed-version installers and blank signatures stop release before writes", async t => {
  const dir = fixture(t);
  const list = async (_, options) => {
    assert.equal(options.method, undefined);
    return Response.json([]);
  };
  await assert.rejects(publishDesktopRelease({ ...env, GITHUB_REF_NAME: "v1.2.4" }, list, dir), /ENOENT/);
  fs.writeFileSync(path.join(dir, windows + ".sig"), " \n");
  await assert.rejects(publishDesktopRelease(env, list, dir), /Empty updater signature/);
  fs.unlinkSync(path.join(dir, macIntel));
  await assert.rejects(publishDesktopRelease(env, list, dir), /ENOENT/);
});

test("partial upload remains a draft, retry publishes once and rerun skips a public release", async t => {
  const dir = fixture(t);
  const events = [];
  const releases = [];
  async function request(url, options) {
    if (url.endsWith("/releases/11") && !options.method) return Response.json(releases[0]);
    if (!options.method) return Response.json(releases);
    const body = JSON.parse(options.body);
    events.push(options.method);
    if (options.method === "POST") {
      assert.ok(url.endsWith("/releases"));
      assert.equal(body.draft, true);
      assert.equal(body.tag_name, tag);
      assert.ok(body.body.includes(base + windows));
      releases.push({ id: 11, prerelease: false, ...body });
    } else {
      assert.ok(url.endsWith("/releases/11"));
      assert.equal(body.draft, false);
      Object.assign(releases[0], body);
    }
    return Response.json(releases[0]);
  }
  function upload(cmd, args) {
    events.push("upload");
    assert.equal(cmd, "gh");
    assert.deepEqual(args.slice(0, 6), ["release", "upload", tag, "--repo", repo, "--clobber"]);
    assert.equal(args.slice(6).length, 9);
    assert.equal(releases[0].draft, true);
    if (events.length === 2) throw new Error("upload interrupted");
    releases[0].assets = args.slice(6).map(file => ({
      name: path.basename(file), state: "uploaded", size: fs.statSync(file).size
    }));
    if (events.length === 3) releases[0].assets.pop();
  }
  await assert.rejects(publishDesktopRelease(env, request, dir, upload), /upload interrupted/);
  assert.deepEqual(events, ["POST", "upload"]);
  await assert.rejects(publishDesktopRelease(env, request, dir, upload), /Incomplete release upload/);
  await publishDesktopRelease(env, request, dir, upload);
  await publishDesktopRelease(env, request, dir, upload);
  assert.deepEqual(events, ["POST", "upload", "upload", "upload", "PATCH"]);
});
