import { macSystemProxy } from "../../system/https-proxy.js";
export { macProxyForSite } from "../../system/https-proxy.js";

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
    const proxy = await macSystemProxy(url);
    if (!proxy || init.signal?.aborted) throw error;
    return fetch(url, { ...init, proxy } as RequestInit);
  }
}

/** Only catalog/profile GETs are replayable. In particular never retry a chat or an OAuth code exchange. */
export async function platformRead(url: string, headers: RequestInit["headers"], timeoutMs = 15_000) {
  for (let attempt = 0; ; attempt++) {
    try {
      const response = await platformFetch(url, { method: "GET", headers, redirect: "error", signal: AbortSignal.timeout(timeoutMs) });
      if (response.ok && response.body) {
        // fetch resolves at headers. Keep the JSON body inside the GET retry
        // boundary so a mid-download timeout is not reported as a schema error.
        const bytes = await response.arrayBuffer();
        const headers = new Headers(response.headers);
        headers.delete("content-length");
        headers.delete("content-encoding");
        return new Response(bytes, { status: response.status, statusText: response.statusText, headers });
      }
      if (attempt >= 2 || ![502, 503, 504].includes(response.status)) return response;
      await response.body?.cancel().catch(() => undefined);
    } catch (error) {
      const reason = error as NodeJS.ErrnoException;
      const transient = reason?.name === "TimeoutError" || ["ECONNRESET", "EPIPE", "ETIMEDOUT", "EAI_AGAIN", "ConnectionClosed"].includes(reason?.code ?? "");
      if (!transient || attempt >= 2) throw error;
    }
    await new Promise(resolve => setTimeout(resolve, 250 * (attempt + 1)));
  }
}
