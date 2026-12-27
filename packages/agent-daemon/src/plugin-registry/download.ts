import https from "node:https";
import { Readable } from "node:stream";
import { httpsProxyForSite } from "../system/https-proxy.js";

const MAX_ARCHIVE_BYTES = 50 * 1024 * 1024;
export class DownloadError extends Error {}

export function deadline(ms: number, signal?: AbortSignal) {
  const timeout = AbortSignal.timeout(ms);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

// Bun supports fetch({ proxy }); Node fetch ignores that option. Scope the Node
// proxy to this GET and leave TLS verification and the global agent untouched.
function nodeProxyGet(url: string, proxy: string, headers: Record<string, string>, signal: AbortSignal): Promise<Response> {
  if (!process.allowedNodeEnvironmentFlags.has("--use-env-proxy")) {
    throw new DownloadError("当前 Node.js 不支持 HTTPS 代理，请升级到最新的 Node.js 22 或 24 后重试");
  }
  const options = { keepAlive: false, proxyEnv: { HTTPS_PROXY: proxy } };
  const agent = new https.Agent(options);
  return new Promise((resolve, reject) => {
    https.get(url, { agent, headers, signal }, (res) => {
      const status = res.statusCode && res.statusCode >= 200 && res.statusCode <= 599 ? res.statusCode : 502;
      const length = res.headers["content-length"];
      if (status !== 200) {
        res.destroy();
        resolve(new Response(null, { status }));
        return;
      }
      resolve(new Response(Readable.toWeb(res), { status, headers: length ? { "content-length": length } : {} }));
    }).on("error", reject);
  });
}

export async function registryGet(url: string, headers: Record<string, string>, signal: AbortSignal, fetchImpl?: typeof fetch) {
  signal.throwIfAborted();
  const proxy = fetchImpl || !url.startsWith("https://") ? undefined : await httpsProxyForSite(url);
  signal.throwIfAborted();
  if (proxy && !process.versions.bun) return nodeProxyGet(url, proxy, headers, signal);
  return (fetchImpl ?? fetch)(url, { headers, signal, redirect: "manual", ...(proxy ? { proxy } : {}) });
}

export async function readArchive(response: Response, source = "GitHub") {
  const length = Number(response.headers.get("content-length"));
  if (length > MAX_ARCHIVE_BYTES) {
    await response.body?.cancel().catch(() => undefined);
    throw new DownloadError(source + " 包超过 50MB 限制");
  }
  if (!response.body) throw new DownloadError(source + " 返回空压缩包，请重试");
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.byteLength;
    if (size > MAX_ARCHIVE_BYTES) throw new DownloadError(source + " 包超过 50MB 限制");
    chunks.push(chunk);
  }
  if (!size || (length && size !== length && !response.headers.has("content-encoding"))) {
    throw new DownloadError(source + " 压缩包下载不完整，请检查网络后重试");
  }
  return Buffer.concat(chunks, size);
}
