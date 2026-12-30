import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { InstalledAppInfo } from "@myagent/protocol-sdk";

const run = promisify(execFile);
// One read-only AppKit process per scan. Avoid synchronously spawning plutil for
// every .app, which used to pause the daemon and all conversations during a refresh.
// No user-supplied source or paths are interpolated into the program.
const LIST = `
ObjC.import('AppKit');
function run() {
  const workspace = $.NSWorkspace.sharedWorkspace;
  const manager = $.NSFileManager.defaultManager;
  const apps = Object.create(null);
  const running = workspace.runningApplications;
  for (let i = 0; i < running.count; i++) {
    try {
      const a = running.objectAtIndex(i);
      if (Number(a.activationPolicy) !== 0) continue;
      const id = ObjC.unwrap(a.bundleIdentifier);
      if (id) apps[id] = { name: ObjC.unwrap(a.localizedName) || id, bundleId: id, running: true,
        path: ObjC.unwrap(a.bundleURL.path) || undefined };
    } catch (_) {}
  }
  const dirs = ['/Applications', '/System/Applications', ObjC.unwrap($.NSHomeDirectory()) + '/Applications'];
  for (const dir of dirs) {
    const names = ObjC.deepUnwrap(manager.contentsOfDirectoryAtPathError(dir, null)) || [];
    for (const name of names) {
      if (!name.endsWith('.app')) continue;
      try {
        const path = dir + '/' + name;
        const info = $.NSDictionary.dictionaryWithContentsOfFile(path + '/Contents/Info.plist');
        const read = k => ObjC.unwrap(info.objectForKey(k));
        const id = read('CFBundleIdentifier');
        if (!id || typeof id !== 'string' || apps[id]) continue;
        const title = read('CFBundleDisplayName') || read('CFBundleName');
        apps[id] = {name: typeof title === 'string' ? title : name.slice(0, -4), bundleId: id, running: false, path};
      } catch (_) {}
    }
  }
  return JSON.stringify(Object.keys(apps).map(id => apps[id]));
}`;

const ICONS = `
ObjC.import('AppKit');
function run(ids) {
  const workspace = $.NSWorkspace.sharedWorkspace;
  const icons = Object.create(null);
  for (const id of ids) {
    try {
      const url = workspace.URLForApplicationWithBundleIdentifier(id);
      if (!url || !url.isFileURL) continue;
      const image = workspace.iconForFile(url.path);
      const size = $.NSMakeSize(36,36);
      const thumb = $.NSImage.alloc.initWithSize(size);
      thumb.lockFocus;
      image.drawInRectFromRectOperationFraction($.NSMakeRect(0,0,36,36), $.NSZeroRect, 2, 1);
      thumb.unlockFocus;
      const rep = $.NSBitmapImageRep.imageRepWithData(thumb.TIFFRepresentation);
      const data = rep.representationUsingTypeProperties($.NSBitmapImageFileTypePNG, $({}));
      const b64 = ObjC.unwrap(data.base64EncodedStringWithOptions(0));
      if (b64 && b64.length <= 32768) icons[id] = 'data:image/png;base64,' + b64;
    } catch (_) {}
  }
  return JSON.stringify(icons);
}`;

let pending: Promise<InstalledAppInfo[]> | undefined;

export async function listInstalledApps(): Promise<InstalledAppInfo[]> {
  if (process.platform !== "darwin") return [];
  if (!pending) {
    pending = run("/usr/bin/osascript", ["-l", "JavaScript", "-e", LIST], { timeout: 8000, maxBuffer: 4 * 1024 * 1024 })
      .then(({ stdout }) => {
        const apps: InstalledAppInfo[] = JSON.parse(stdout);
        return apps.filter(a => typeof a.bundleId === "string" && typeof a.name === "string" && a.bundleId.trim())
          .sort((a, b) => a.name.localeCompare(b.name) || a.bundleId.localeCompare(b.bundleId));
      })
      .catch(() => { throw new Error("无法读取应用目录，请重新扫描。"); })
      .finally(() => { pending = undefined; });
  }
  return pending;
}

/** Only the currently displayed rows need native icons. Never read caller-supplied paths. */
export async function desktopAppIcons(ids: unknown[]): Promise<Record<string, string>> {
  const valid = [...new Set(ids.slice(0, 8).filter((id): id is string =>
    typeof id === "string" && /^[A-Za-z0-9][A-Za-z0-9._-]{0,254}$/.test(id)))];
  if (process.platform !== "darwin" || !valid.length) return {};
  try {
    const { stdout } = await run("/usr/bin/osascript", ["-l", "JavaScript", "-e", ICONS, ...valid],
      { timeout: 3500, maxBuffer: 320 * 1024 });
    return JSON.parse(stdout);
  } catch { return {}; }
}
