import { execFile } from "node:child_process";
import { isIP } from "node:net";
import { promisify } from "node:util";

const run = promisify(execFile);

/** Only a manual system HTTPS proxy is supported. Never override bypass rules or PAC. */
export function macProxyForSite(url: string, settings: string) {
  const host = new URL(url).hostname.toLowerCase();
  if (!host.includes(".") || isIP(host) || host.endsWith(".local") || host.endsWith(".localhost")) return;
  const field = (name: string) => settings.match(new RegExp("^\\s*" + name + " : (\\S+)\\s*$", "m"))?.[1];
  if (field("HTTPSEnable") !== "1" || field("ProxyAutoConfigEnable") === "1" || field("ProxyAutoDiscoveryEnable") === "1") return;
  const address = field("HTTPSProxy");
  const port = Number(field("HTTPSPort"));
  if (!address || !/^[a-z0-9.-]+$/i.test(address) || !Number.isInteger(port) || port < 1 || port > 65535) return;
  const exceptions = settings.match(/ExceptionsList : <array> \{([^}]*)\}/)?.[1] ?? "";
  for (const row of exceptions.split("\n")) {
    const rule = row.replace(/^\s*\d+ : /, "").trim().toLowerCase();
    if (!rule || /^\d+(?:\.\d+){3}\/\d+$/.test(rule)) continue;
    if (!/^[a-z0-9.*-]+$/.test(rule)) return;
    const suffix = rule.replace(/^\*?\./, "");
    if (host === suffix || host.endsWith("." + suffix) || rule === "*") return;
    if (rule.includes("*") && !rule.startsWith("*.")) return;
  }
  return "http://" + address + ":" + port;
}

/** Bun does not inherit the macOS network service proxy. Retry only DNS failures,
 * before any request was delivered. HTTP failures and timeouts must never replay a charge. */
export async function platformFetch(url: string, init: RequestInit): Promise<Response> {
  try {
    return await fetch(url, init);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    if (process.platform !== "darwin" || !process.versions.bun || init.signal?.aborted ||
        (code !== "ENOTFOUND" && code !== "EAI_AGAIN") ||
        process.env.HTTPS_PROXY || process.env.https_proxy || process.env.ALL_PROXY || process.env.all_proxy ||
        process.env.NO_PROXY || process.env.no_proxy) throw error;
    const settings = await run("/usr/sbin/scutil", ["--proxy"], { timeout: 2000 }).catch(() => undefined);
    const proxy = settings && macProxyForSite(url, settings.stdout);
    if (!proxy || init.signal?.aborted) throw error;
    return fetch(url, { ...init, proxy } as RequestInit);
  }
}
