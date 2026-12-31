import { expect, it, vi } from "vitest";
import { nativeLaunchObserved } from "./native-launch.js";

const log = " Running DevCommand (\x60cargo  run --no-default-features --release --color always --\x60)\n" +
  "\x1b[1m\x1b[92m   Running\x1b[0m \x60/private/tmp/test/release/desktop\x60\n";
const rows = " 100 " + process.pid + " 100 Ss 00:19 /bin/zsh\n 101 100 100 S 00:18 pnpm\n" +
  " 102 101 100 S 00:17 cargo\n 103 102 100 S 00:02 /private/tmp/test/release/desktop\n";
const workspace = "/tmp/work tree";

it("pairs the latest Cargo running line with a stable native descendant, without relying on a PID alone", () => {
  const probe = vi.fn(() => rows);
  expect(nativeLaunchObserved(100, log, workspace, probe)).toBe(true);
  expect(probe).toHaveBeenCalledWith(100);
  for (const processList of ["", rows.replace("103 102", "103 900"), rows.replace("103 102 100", "103 102 400"),
    rows.replace("00:02", "00:01"), rows.replace("S 00:02", "Z 00:02"), rows.replace("desktop", "other"),
    rows.replace("100 " + process.pid + " 100", "100 1 100")]) {
    expect(nativeLaunchObserved(100, log, workspace, () => processList)).toBe(false);
  }
  expect(nativeLaunchObserved(100, log + "   Running \x60/private/tmp/test/debug/different\x60\n", workspace, probe)).toBe(false);
});

it("does not probe the process group for compile-only, failed or unrecognized startup logs", () => {
  const probe = vi.fn(() => rows);
  for (const tail of ["Compiling desktop", "ready on port 8080", log.split("\n")[1],
    log + "thread panicked at line 1", log + "error: launch failed"]) {
    expect(nativeLaunchObserved(100, tail, workspace, probe)).toBe(false);
  }
  expect(probe).not.toHaveBeenCalled();
});

const binary = "/private/tmp/test/release/desktop";
const matches = (logged: string, actual: string) => nativeLaunchObserved(100,
  log.replace(binary, logged), workspace, () => rows.replace(binary, actual), () => "");

it("matches Cargo relative paths only at the job root or its Tauri crate", () => {
  const debug = "target/debug/desktop";
  expect(matches(debug, workspace + "/" + debug)).toBe(true);
  expect(matches("./" + debug, "/private" + workspace + "/apps/desktop/src-tauri/" + debug)).toBe(true);
  expect(matches("target/release/desktop", workspace + "/target/release/desktop")).toBe(true);
  for (const actual of ["/tmp/other/" + debug, workspace + "/other/" + debug,
    workspace + "/apps/desktop/" + debug, workspace + "/target/release/desktop", debug]) {
    expect(matches(debug, actual), actual).toBe(false);
  }
  expect(matches("../other/" + debug, "/tmp/other/" + debug)).toBe(false);
  expect(matches("target/debug/desktop", workspace + "/target/debug/desktop-helper")).toBe(false);
});

it("normalizes the macOS temporary directory alias in either direction, never an arbitrary prefix", () => {
  const alias = binary.slice("/private".length);
  expect(matches(alias, binary)).toBe(true);
  expect(matches(binary, alias)).toBe(true);
  expect(matches("/tmp2/test/release/desktop", "/private/tmp2/test/release/desktop")).toBe(false);
  expect(matches("/tmp/elsewhere/release/desktop", binary)).toBe(false);
  expect(matches("/tmp/../tmp/test/release/desktop", binary)).toBe(false);
  expect(matches(".//tmp/test/release/desktop", binary)).toBe(false);
});

it("never falls back to an older live binary after a relative or malformed launch", () => {
  for (const restart of ["Running \x60target/debug/different\x60", "Running \x60target/debug/desktop\x60\nerror: launch failed",
    "Running \x60target/debug/desktop --help\x60", "Running \x60../target/debug/desktop\x60",
    "Running DevCommand (\x60cargo run --\x60)", "Running \x60target/debug/desktop"]) {
    expect(nativeLaunchObserved(100, log + restart + "\n", workspace, () => rows), restart).toBe(false);
  }
  expect(nativeLaunchObserved(100, log, workspace, () => "100 " + process.pid + " 100 S 00:03 " + binary)).toBe(false);
});

const relative = "target/debug/myagent-desktop";
const relativeLog = log.replace(binary, relative);
const relativeRows = rows.replace(binary, relative);
const crate = workspace + "/apps/desktop/src-tauri";
const executable = "/private" + crate + "/" + relative;
const descriptors = (cwd = crate, image = executable) =>
  "p103\0\nfcwd\0n" + cwd + "\0\nftxt\0n" + image + "\0\nftxt\0n/usr/lib/libobjc.dylib\0\n";

it("requires the owned descendant's cwd and main text image to agree with its relative comm and Cargo target", () => {
  const files = vi.fn(() => descriptors());
  expect(nativeLaunchObserved(100, relativeLog, workspace, () => relativeRows, files)).toBe(true);
  expect(files).toHaveBeenCalledTimes(1);
  expect(files).toHaveBeenCalledWith(103);
  const other = "/tmp/other/apps/desktop/src-tauri";
  for (const value of ["", descriptors().replace("p103", "p104"), descriptors(other),
    descriptors(other, other + "/" + relative), descriptors(crate, other + "/" + relative),
    descriptors(crate, "/bin/sh") + "ftxt\0n" + executable + "\0\n",
    "p103\0\nftxt\0n" + executable + "\0\n", "p103\0\nfcwd\0n" + crate + "\0\n"]) {
    expect(nativeLaunchObserved(100, relativeLog, workspace, () => relativeRows, () => value)).toBe(false);
  }
});

it("does not ask lsof about other processes or unstable and unrelated candidates", () => {
  const files = vi.fn(() => descriptors());
  for (const list of [relativeRows.replace("103 102", "103 999"), relativeRows.replace("103 102 100", "103 102 200"),
    relativeRows.replace("00:02", "00:01"), relativeRows.replace("target/debug", "another/target/debug"),
    relativeRows.replace("100 " + process.pid + " 100", "100 1 100")]) {
    expect(nativeLaunchObserved(100, relativeLog, workspace, () => list, files)).toBe(false);
  }
  expect(nativeLaunchObserved(100, relativeLog, workspace, () => rows.replace(binary, executable), files)).toBe(true);
  expect(files).not.toHaveBeenCalled();
});

it("rejects Vite and engine failures even if the desktop process survives", () => {
  const probe = vi.fn(() => relativeRows);
  const files = vi.fn(() => descriptors());
  for (const error of ['The request url "/tmp/desktop/index.html" is outside of Vite serving allow list.',
    "error when starting dev server:", "[engine] 进程退出: code=Some(1)", "[engine] 进程退出: code=None",
    "[engine] 进程退出: code=Some(-1)", "[engine] 自动重启失败: broken"]) {
    expect(nativeLaunchObserved(100, relativeLog + error + "\n", workspace, probe, files), error).toBe(false);
  }
  expect(probe).not.toHaveBeenCalled();
  expect(files).not.toHaveBeenCalled();
  expect(nativeLaunchObserved(100, log + "[engine] 进程退出: code=Some(1)\n" + relativeLog, workspace, probe, files)).toBe(true);
});
