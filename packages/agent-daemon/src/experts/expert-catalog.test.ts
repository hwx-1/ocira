import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, expect, it } from "vitest";

const packageRoot = fileURLToPath(new URL("../../", import.meta.url));
const matter = path.dirname(createRequire(import.meta.url).resolve("gray-matter/package.json"));
const script = "scripts/generate-expert-catalog.mjs";
const catalog = "src/experts/builtin-catalog.ts";
let root: string;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "ocira-expert-catalog-"));
  for (const name of ["scripts", "experts", "node_modules"]) fs.mkdirSync(path.join(root, name));
  fs.copyFileSync(path.join(packageRoot, script), path.join(root, script));
  fs.symlinkSync(matter, path.join(root, "node_modules/gray-matter"), process.platform === "win32" ? "junction" : "dir");
});

afterEach(() => {
  const link = path.join(root, "node_modules/gray-matter");
  if (fs.lstatSync(link, { throwIfNoEntry: false })?.isSymbolicLink()) fs.unlinkSync(link);
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 });
});

function generate(eol: string) {
  for (const file of fs.readdirSync(path.join(packageRoot, "experts")).filter(name => name.endsWith(".md"))) {
    const content = fs.readFileSync(path.join(packageRoot, "experts", file), "utf8");
    fs.writeFileSync(path.join(root, "experts", file), content.replace(/\r?\n/g, eol));
  }
  execFileSync(process.execPath, [script], { cwd: root, windowsHide: true });
  return fs.readFileSync(path.join(root, catalog), "utf8");
}

it("builds the checked-in expert catalog from both LF and CRLF sources", () => {
  const expected = fs.readFileSync(path.join(packageRoot, catalog), "utf8").replace(/\r\n/g, "\n");
  expect(generate("\n")).toBe(expected);
  expect(generate("\r\n")).toBe(expected);
}, 15_000);

it("leaves the checkout untouched when only the generated file's line endings differ", () => {
  const output = path.join(root, catalog);
  const windows = generate("\n").replace(/\n/g, "\r\n");
  fs.writeFileSync(output, windows);
  fs.utimesSync(output, 12345, 12345);
  const before = fs.statSync(output).mtimeMs;
  expect(generate("\n")).toBe(windows);
  expect(fs.statSync(output).mtimeMs).toBe(before);
}, 15_000);

it("updates the catalog when the Markdown content changes", () => {
  generate("\n");
  const first = fs.readdirSync(path.join(root, "experts")).find(file => file.endsWith(".md"))!;
  fs.appendFileSync(path.join(root, "experts", first), "\r\nCATALOG_EDIT_CHECK\r\n");
  execFileSync(process.execPath, [script], { cwd: root, windowsHide: true });
  const updated = fs.readFileSync(path.join(root, catalog), "utf8");
  expect(updated).toContain("\\nCATALOG_EDIT_CHECK\\n");
}, 15_000);
