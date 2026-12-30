import type { InstalledAppInfo } from "@myagent/protocol-sdk";

export type AppRow = Pick<InstalledAppInfo, "name" | "bundleId"> & { running?: boolean; granted: boolean };
export const PAGE_SIZE = 5;

/** Match the engine exactly. A differently cased identifier must never grant access. */
export function appDirectory(installed: InstalledAppInfo[], allowed: string[]): AppRow[] {
  const grants = new Set(allowed);
  const rows = new Map<string, AppRow>();
  for (const item of installed) {
    if (!item.bundleId || rows.get(item.bundleId)?.running) continue;
    rows.set(item.bundleId, { name: item.name || item.bundleId, bundleId: item.bundleId,
      running: item.running, granted: grants.has(item.bundleId) });
  }
  // Hidden or uninstalled apps and custom grants must still be revocable.
  for (const id of grants) if (!rows.has(id)) {
    rows.set(id, { name: id.split(".").at(-1) || id, bundleId: id, granted: true });
  }
  return [...rows.values()].sort((a, b) => a.name.localeCompare(b.name) || a.bundleId.localeCompare(b.bundleId));
}

export function pageOfApps(rows: AppRow[], query: string, grantsOnly: boolean, page: number) {
  const q = query.normalize("NFKC").trim().toLowerCase();
  const matches = rows.filter(app => (!grantsOnly || app.granted) && (!q ||
    [app.name, app.bundleId].some(value => value.normalize("NFKC").toLowerCase().includes(q))));
  const last = Math.max(0, Math.ceil(matches.length / PAGE_SIZE) - 1);
  const current = Math.max(0, Math.min(page, last));
  const start = current * PAGE_SIZE;
  return { page: current, last, start, total: matches.length, items: matches.slice(start, start + PAGE_SIZE) };
}

export function validateBundleId(value: string, rows: AppRow[]) {
  const id = value.trim();
  if (id.length > 255 || !/^[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+$/.test(id)) return "invalid";
  if (rows.some(r => r.bundleId === id && r.granted)) return "duplicate";
  if (!rows.some(r => r.bundleId === id) && rows.some(r => r.bundleId.toLowerCase() === id.toLowerCase())) return "case";
  return null;
}
