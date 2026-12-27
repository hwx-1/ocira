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

export async function macSystemProxy(url: string) {
  if (process.platform !== "darwin") return;
  const settings = await run("/usr/sbin/scutil", ["--proxy"], { timeout: 2000 }).catch(() => undefined);
  return settings && macProxyForSite(url, settings.stdout);
}

/** Resolve a public HTTPS host without changing the process-wide proxy. */
export async function httpsProxyForSite(url: string, env = process.env) {
  const host = new URL(url).hostname;
  for (const rule of (env.no_proxy || env.NO_PROXY || "").toLowerCase().split(/[,\s]+/)) {
    const domain = rule.replace(/:443$/, "").replace(/^\*?\./, "");
    if (domain === "*" || host === domain || host.endsWith("." + domain)) return;
  }
  return env.https_proxy || env.HTTPS_PROXY || env.all_proxy || env.ALL_PROXY ||
    env.http_proxy || env.HTTP_PROXY || macSystemProxy(url);
}
