import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const bump = fileURLToPath(new URL("../bump-desktop-version.mjs", import.meta.url));
const publish = fileURLToPath(new URL("../push-desktop-version.mjs", import.meta.url));
const tag = "refs/tags/v1.2.4";
const pkg = "apps/desktop/package.json";

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), "ocira-release-test-"));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 4 }));
  const origin = join(root, "origin.git");
  const cwd = join(root, "runner");
  const env = {
    ...process.env, GIT_ALLOW_PROTOCOL: "file", GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: join(root, "empty.config"), GIT_TERMINAL_PROMPT: "0",
    GITHUB_EVENT_NAME: "push", GITHUB_REF: "refs/heads/main"
  };
  for (const key of ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_CONFIG_COUNT"]) delete env[key];
  const opts = { cwd, env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], windowsHide: true };
  const git = (...args) => execFileSync("git", args, opts).trim();
  const remote = (...args) => git("--git-dir=" + origin, ...args);
  const ref = name => remote("rev-parse", name);
  const commit = (file, text, message) => {
    writeFileSync(join(cwd, file), text);
    git("add", "--", file);
    git("commit", "-qm", message);
    return git("rev-parse", "HEAD");
  };
  mkdirSync(join(cwd, "apps/desktop/src-tauri"), { recursive: true });
  git("init", "-q", "--bare", "-b", "main", origin);
  git("init", "-q", "-b", "main");
  git("config", "user.name", "Fixture");
  git("config", "user.email", "test@example.invalid");
  git("config", "core.autocrlf", "false");
  git("remote", "add", "origin", origin);
  for (const file of [pkg, "apps/desktop/src-tauri/tauri.conf.json"]) {
    writeFileSync(join(cwd, file), '{"version":"1.2.3"}\n');
  }
  const cargo = 'name = "myagent-desktop"\nversion = "1.2.3"\n';
  writeFileSync(join(cwd, "apps/desktop/src-tauri/Cargo.toml"), "[package]\n" + cargo);
  writeFileSync(join(cwd, "apps/desktop/src-tauri/Cargo.lock"), "[[package]]\n" + cargo);
  git("add", ".");
  git("commit", "-qm", "first desktop change");
  git("push", "-q", "origin", "main");
  const start = ref("main");

  function prepare(source = start) {
    git("switch", "--detach", "-q", source);
    env.GITHUB_SHA = source;
    const version = execFileSync(process.execPath, [bump], opts).trim();
    assert.equal(version, "1.2.4");
    git("commit", "-qam", "chore(release): v" + version + " [auto]");
    return git("rev-parse", "HEAD");
  }
  const run = () => spawnSync(process.execPath, [publish, "1.2.4"], opts);
  const noRelease = expected => {
    assert.equal(ref("main"), expected);
    assert.equal(remote("tag", "--list"), "");
  };
  return { start, origin, cwd, env, git, remote, ref, commit, prepare, run, noRelease };
}

test("publishes the prepared commit and lightweight tag together", t => {
  const r = fixture(t);
  const prepared = r.prepare();
  const result = r.run();
  assert.equal(result.status, 0, result.stderr);
  assert.equal(r.ref("main"), prepared);
  assert.equal(r.ref(tag), prepared);
});

test("a second merge is retained and its queued run does not bump twice", t => {
  const r = fixture(t);
  const next = r.commit("apps/desktop/feature.txt", "second merge", "another change");
  r.git("push", "-q", "origin", "main");
  const original = r.prepare();
  const first = r.run();
  assert.equal(first.status, 0, first.stderr);
  const released = r.ref(tag);
  assert.equal(r.ref("main"), released);
  assert.equal(r.ref("main^"), next);
  assert.equal(r.remote("show", "main:apps/desktop/feature.txt"), "second merge");
  assert.equal(r.git("rev-parse", "HEAD"), original);
  r.prepare(next);
  const duplicate = r.run();
  assert.equal(duplicate.status, 0, duplicate.stderr);
  assert.equal(r.ref("main"), released);
  assert.equal(r.ref(tag), released);
  assert.equal(r.remote("tag", "--list"), "v1.2.4");
});

test("a race after checking main retries only the version change", t => {
  const r = fixture(t);
  const next = r.commit("unrelated.txt", "preserve", "parallel push");
  r.git("push", "-q", "origin", "HEAD:refs/heads/parallel");
  r.prepare();
  // Advance the local bare origin at the first push, after its refs have been advertised.
  writeFileSync(join(r.cwd, ".git/hooks/pre-push"),
    '#!/bin/sh\nunset GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE\ngit --git-dir="$2" update-ref refs/heads/main ' +
    next + " " + r.start + ' 2>/dev/null || exit 0\n', { mode: 0o755 });
  const result = r.run();
  assert.equal(result.status, 0, result.stderr);
  assert.equal(r.ref("main^"), next);
  assert.equal(r.ref("main"), r.ref(tag));
});

test("an unrelated preexisting tag never leaves a partial version bump", t => {
  const r = fixture(t);
  r.remote("tag", "v1.2.4", r.start);
  r.prepare();
  assert.notEqual(r.run().status, 0);
  assert.equal(r.ref("main"), r.start);
  assert.equal(r.ref(tag), r.start);
});

test("a server refusing the tag cannot accept just the branch", t => {
  const r = fixture(t);
  writeFileSync(join(r.origin, "hooks/update"), '#!/bin/sh\ncase "$1" in refs/tags/*) exit 1;; esac\n', { mode: 0o755 });
  r.prepare();
  assert.notEqual(r.run().status, 0);
  r.noRelease(r.start);
});

test("changed release inputs are never overwritten", t => {
  const r = fixture(t);
  const changed = r.commit(pkg, '{"version":"1.2.3","new":true}\n', "update package");
  r.git("push", "-q", "origin", "main");
  r.prepare();
  assert.notEqual(r.run().status, 0);
  r.noRelease(changed);
});

test("a stale manual dispatch must not automatically incorporate a different commit", t => {
  const r = fixture(t);
  const next = r.commit("unrelated.txt", "later", "parallel push");
  r.git("push", "-q", "origin", "main");
  r.prepare();
  r.env.GITHUB_EVENT_NAME = "workflow_dispatch";
  assert.notEqual(r.run().status, 0);
  r.noRelease(next);
});

test("an earlier run cannot publish a later commit marked to skip a release", t => {
  const r = fixture(t);
  const tip = r.commit("apps/desktop/feature.txt", "later", "hold this merge\n\nchore(release): batched");
  r.git("push", "-q", "origin", "main");
  r.prepare();
  const result = r.run();
  assert.notEqual(result.status, 0);
  r.noRelease(tip);
});

test("a tag with matching version files on another history is not a receipt", t => {
  const r = fixture(t);
  const source = r.commit("apps/desktop/feature.txt", "later", "new change");
  r.git("push", "-q", "origin", "main");
  const other = r.prepare();
  r.git("push", "-q", "origin", "HEAD:" + tag);
  r.prepare(source);
  assert.notEqual(r.run().status, 0);
  assert.equal(r.ref(tag), other);
  assert.equal(r.ref("main"), source);
});

test("never publishes an unexpected fifth file in the release commit", t => {
  const r = fixture(t);
  r.prepare();
  writeFileSync(join(r.cwd, "unrelated.txt"), "unrelated");
  r.git("add", "unrelated.txt");
  r.git("commit", "--amend", "-q", "--no-edit");
  assert.notEqual(r.run().status, 0);
  r.noRelease(r.start);
});
