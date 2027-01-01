import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { windowsTestHome } from "./windows-environment.js";

/** Keep the fixture independent of any repository, index, hooks or global
 * Git configuration inherited by the caller. */
export function testGit(workspace: string, home: string) {
  return (...args: string[]) => execFileSync("git", ["-C", workspace, ...args], {
    encoding: "utf8",
    env: { ...windowsTestHome(home), PATH: process.env.PATH, HOME: home,
      GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: os.devNull }
  }).trim();
}

/** A dependency-free project that is invalid until the formatter writes
 * report.md. Test and live runs exercise the same files and Git tree. */
export function revisionProject(workspace: string, home: string) {
  fs.mkdirSync(path.join(workspace, "node_modules"), { recursive: true });
  const git = testGit(workspace, home);
  fs.writeFileSync(path.join(workspace, ".gitignore"), "node_modules/\n");
  fs.writeFileSync(path.join(workspace, "package.json"), JSON.stringify({ name: "fixture", scripts: { lint: "node lint.mjs" } }));
  fs.writeFileSync(path.join(workspace, "lint.mjs"), [
    'import fs from "node:fs";',
    'const raw = fs.readFileSync("report.md", "utf8");',
    'const formatted = raw.trim() + "\\n";',
    'if (process.argv.includes("--fix")) fs.writeFileSync("report.md", formatted);',
    'else if (raw !== formatted) process.exitCode = 1;'
  ].join("\n"));
  fs.writeFileSync(path.join(workspace, "proof.test.mjs"), [
    'import fs from "node:fs";',
    'import assert from "node:assert/strict";',
    'assert.equal(fs.readFileSync("report.md", "utf8"), "report\\n");'
  ].join("\n"));
  fs.writeFileSync(path.join(workspace, "report.md"), "    report  \n");
  git("init", "-q");
  git("add", ".");
  git("-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-qm", "start");
  const base = git("rev-parse", "HEAD");
  return { git, base };
}
