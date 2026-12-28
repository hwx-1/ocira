import { hostFetch } from "../system/host-http.js";

const MAX_ARCHIVE_BYTES = 50 * 1024 * 1024;
export class DownloadError extends Error {}

export function deadline(ms: number, signal?: AbortSignal) {
  const timeout = AbortSignal.timeout(ms);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

export async function registryGet(url: string, headers: Record<string, string>, signal: AbortSignal, fetchImpl?: typeof fetch) {
  signal.throwIfAborted();
  if (fetchImpl) return fetchImpl(url, { headers, signal, redirect: "manual" });
  return hostFetch(url, { headers, signal, redirect: "manual" }, true);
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
