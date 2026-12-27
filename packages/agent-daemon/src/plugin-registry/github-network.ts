import https from "node:https";
import { Readable } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import { httpsProxyForSite } from "../system/https-proxy.js";

const MAX_ARCHIVE_BYTES = 50 * 1024 * 1024;
const RETRYABLE = new Set([
  "ENOTFOUND", "EAI_AGAIN", "ECONNRESET", "EPIPE", "ETIMEDOUT", "ConnectionClosed", "UND_ERR_SOCKET", "UND_ERR_CONNECT_TIMEOUT"
]);

class DownloadError extends Error {}

interface GitHubReadOptions {
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
}

function deadline(ms: number, signal?: AbortSignal) {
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

async function githubGet(url: string, headers: Record<string, string>, signal: AbortSignal, fetchImpl?: typeof fetch) {
  signal.throwIfAborted();
  const proxy = fetchImpl ? undefined : await httpsProxyForSite(url);
  signal.throwIfAborted();
  if (proxy && !process.versions.bun) return nodeProxyGet(url, proxy, headers, signal);
  return (fetchImpl ?? fetch)(url, { headers, signal, redirect: "manual", ...(proxy ? { proxy } : {}) });
}

export async function readGitHubRepo(owner: string, repo: string, options: GitHubReadOptions) {
  const response = await githubGet(`https://api.github.com/repos/${owner}/${repo}`, {
    accept: "application/vnd.github+json", "user-agent": "my-agent-platform"
  }, deadline(5000, options.signal), options.fetchImpl);
  if (!response.ok) {
    await response.body?.cancel();
    return;
  }
  return await response.json() as { description?: string | null; default_branch?: string };
}

async function readArchive(response: Response) {
  const length = Number(response.headers.get("content-length"));
  if (length > MAX_ARCHIVE_BYTES) {
    await response.body?.cancel().catch(() => undefined);
    throw new DownloadError("GitHub 仓库超过 50MB 限制");
  }
  if (!response.body) throw new DownloadError("GitHub 返回空压缩包，请重试");
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.byteLength;
    if (size > MAX_ARCHIVE_BYTES) throw new DownloadError("GitHub 仓库超过 50MB 限制");
    chunks.push(chunk);
  }
  if (!size || (length && size !== length && !response.headers.has("content-encoding"))) {
    throw new DownloadError("GitHub 压缩包下载不完整，请检查网络后重试");
  }
  return Buffer.concat(chunks, size);
}

export async function downloadGitHubArchive(owner: string, repo: string, ref: string, options: GitHubReadOptions) {
  // github.com/archive and the REST tarball endpoint both redirect to codeload.
  const url = `https://codeload.github.com/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/tar.gz/${encodeURIComponent(ref)}`;
  const signal = deadline(45_000, options.signal);
  for (let attempt = 0; ; attempt++) {
    try {
      if (attempt) await delay(250, undefined, { signal });
      const response = await githubGet(url, { "user-agent": "my-agent-platform" }, signal, options.fetchImpl);
      if (response.status === 200) return await readArchive(response);
      await response.body?.cancel().catch(() => undefined);
      if (attempt === 0 && [502, 503, 504].includes(response.status)) continue;
      const hint = response.status === 404 ? "请核对仓库地址、分支或标签及访问权限" : "请检查网络、代理或仓库访问权限后重试";
      throw new DownloadError(`下载 GitHub 插件失败（HTTP ${response.status}），${hint}`);
    } catch (error) {
      options.signal?.throwIfAborted();
      if (error instanceof DownloadError) throw error;
      const reason = error as NodeJS.ErrnoException;
      if (signal.aborted || reason?.name === "TimeoutError") {
        throw new Error("GitHub 插件下载超时，请检查网络及 HTTPS 代理后重试");
      }
      if (reason?.name === "AbortError") throw error;
      // Bun reports getaddrinfo directly. Node wraps the socket error in TypeError.cause.
      const code = reason?.code ?? (reason?.cause as NodeJS.ErrnoException)?.code ??
        reason?.message?.match(/getaddrinfo (ENOTFOUND|EAI_AGAIN)\b/)?.[1];
      if (attempt === 0 && RETRYABLE.has(code ?? "")) continue;
      if (code === "ENOTFOUND" || code === "EAI_AGAIN") {
        throw new Error(`无法解析 GitHub 下载域名或代理（${code}），请检查 DNS 和 HTTPS 代理，确保可访问 codeload.github.com 后重试`);
      }
      // A transport error can contain a proxy URL with credentials.
      throw new Error("GitHub 插件下载失败，请检查网络及 HTTPS 代理能否访问 codeload.github.com 后重试");
    }
  }
}
