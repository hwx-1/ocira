import https from "node:https";
import { Readable } from "node:stream";
import { httpsProxyForSite } from "./https-proxy.js";

/** Host-only transport. Credentials stay in TLS to the selected origin. Never
 * install a global agent, forward to a redirect, or replay a failed POST. */
export type HostRequest = RequestInit & { redirect?: "error" | "manual" };
type Sender = (url: string, init: RequestInit) => Promise<Response>;

export function hostTransport(deps: {
  bun: boolean;
  resolve: (url: string) => Promise<string | undefined>;
  direct: Sender;
  tunnel: (url: string, opts: RequestInit, proxy: string) => Promise<Response>;
}) {
  return async (url: string, init: HostRequest, preferProxy = false) => {
    const target = new URL(url);
    if (target.username || target.password || !["http:", "https:"].includes(target.protocol)) {
      throw new Error("网络请求地址不受支持");
    }
    const options = { ...init, redirect: init.redirect === "manual" ? "manual" as const : "error" as const };
    options.signal?.throwIfAborted();
    // Do not read proxy configuration for development loopback HTTP.
    if (target.protocol !== "https:") return deps.direct(url, options);
    if (deps.bun || preferProxy) {
      const proxy = await deps.resolve(url);
      options.signal?.throwIfAborted();
      return proxy ? deps.tunnel(url, options, proxy) : deps.direct(url, options);
    }
    // Node may already be using its own dispatcher. Only a DNS failure before
    // connecting permits use of the OS tunnel; never retry an ambiguous write.
    try {
      return await deps.direct(url, options);
    } catch (error) {
      const reason = error as NodeJS.ErrnoException & { cause?: NodeJS.ErrnoException };
      if (options.signal?.aborted || !["ENOTFOUND", "EAI_AGAIN"].includes(reason?.code ?? reason?.cause?.code ?? "")) throw error;
      const proxy = await deps.resolve(url);
      options.signal?.throwIfAborted();
      if (!proxy) throw error;
      return deps.tunnel(url, options, proxy);
    }
  };
}

function tunnelRequest(url: string, init: RequestInit, proxy: string): Promise<Response> {
  if (process.versions.bun) return fetch(url, { ...init, proxy } as RequestInit);
  if (!process.allowedNodeEnvironmentFlags.has("--use-env-proxy")) {
    throw new Error("当前 Node.js 不支持 HTTPS 代理，请升级到最新的 Node.js 22 或 24 后重试");
  }
  if (init.body != null && typeof init.body !== "string" && !(init.body instanceof Uint8Array)) {
    throw new Error("当前代理不支持此请求体");
  }
  const headers = new Headers(init.headers);
  headers.set("accept-encoding", "identity");
  const options = { keepAlive: false, proxyEnv: { HTTPS_PROXY: proxy } };
  const agent = new https.Agent(options);
  return new Promise((resolve, reject) => {
    const req = https.request(url, { agent, method: init.method ?? "GET", headers: Object.fromEntries(headers),
      signal: init.signal ?? undefined }, res => {
      const status = res.statusCode ?? 502;
      if (status >= 300 && status < 400 && init.redirect !== "manual") {
        res.destroy();
        reject(new Error("已拒绝网络请求重定向"));
        return;
      }
      const out = new Headers();
      for (const [key, value] of Object.entries(res.headers)) {
        if (typeof value === "string") out.set(key, value);
        else if (Array.isArray(value)) for (const item of value) out.append(key, item);
      }
      const empty = init.method === "HEAD" || [204, 205, 304].includes(status);
      if (empty) res.resume();
      resolve(new Response(empty ? null : Readable.toWeb(res), { status, headers: out }));
    });
    req.on("error", reject);
    req.end(init.body ?? undefined);
  });
}

export const hostFetch = hostTransport({
  bun: Boolean(process.versions.bun),
  resolve: httpsProxyForSite,
  direct: (url, init) => fetch(url, init),
  tunnel: tunnelRequest
});
