import { parentPort, workerData } from "node:worker_threads";

export interface SearchPage {
  files: Array<{ path: string; text: string }>;
  remaining: number;
}

/** Only text from already-authorized, size-limited files crosses this boundary.
 * Plain string searches call the same scanner without creating a worker. */
export function matchLines({ files, remaining }: SearchPage, matches: (text: string) => boolean) {
  const rows: string[] = [];
  for (const file of files) {
    const lines = file.text.split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      if (!matches(lines[i])) continue;
      rows.push(file.path + ":" + (i + 1) + ":" + lines[i].slice(0, 240));
      if (rows.length >= remaining) return rows;
    }
  }
  return rows;
}

if (parentPort && workerData?.kind === "ocira-workspace-regex") {
  const port = parentPort;
  const query = String(workerData.query);
  let matches: (text: string) => boolean;
  try {
    const regex = new RegExp(query);
    matches = text => regex.test(text);
  } catch {
    matches = text => text.includes(query);
  }
  port.on("message", (page: SearchPage) => port.postMessage(matchLines(page, matches)));
}
