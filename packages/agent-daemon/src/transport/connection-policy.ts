import { isIP } from "node:net";

export function loopback(host = "") {
  const name = host.toLowerCase().replace(/^::ffff:/, "");
  return name === "localhost" || name === "::1" || name === "[::1]" ||
    (isIP(name) === 4 && name.startsWith("127."));
}

export function canListen(host: string, initialized: boolean) {
  return loopback(host) || initialized;
}

/** Native clients omit Origin. A browser may only connect from the local
 * web UI to a loopback authority, never through an arbitrary DNS name. */
export function acceptUpgrade(remoteAddress: string | undefined, host: string | undefined,
  origin: string | undefined, initialized: boolean) {
  if (!remoteAddress || !host || /[\\/@?#\s]/.test(host)) return false;
  if (!loopback(remoteAddress)) return initialized && origin === undefined;
  try {
    if (!loopback(new URL("http://" + host).hostname)) return false;
    if (origin === undefined) return true;
    const url = new URL(origin);
    return ["http:", "https:"].includes(url.protocol) && url.origin === origin && loopback(url.hostname);
  } catch { return false; }
}
