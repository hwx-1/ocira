import { DownloadError, deadline, registryGet, readArchive } from "./download.js";
import { setTimeout as delay } from "node:timers/promises";
const RETRYABLE = new Set([
  "ENOTFOUND", "EAI_AGAIN", "ECONNRESET", "EPIPE", "ETIMEDOUT", "ConnectionClosed", "UND_ERR_SOCKET", "UND_ERR_CONNECT_TIMEOUT"
]);

interface GitHubReadOptions {
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
}

export async function readGitHubRepo(owner: string, repo: string, options: GitHubReadOptions) {
  const response = await registryGet(`https://api.github.com/repos/${owner}/${repo}`, {
    accept: "application/vnd.github+json", "user-agent": "my-agent-platform"
  }, deadline(5000, options.signal), options.fetchImpl);
  if (!response.ok) {
    await response.body?.cancel();
    return;
  }
  return await response.json() as { description?: string | null; default_branch?: string };
}

export async function downloadGitHubArchive(owner: string, repo: string, ref: string, options: GitHubReadOptions) {
  // github.com/archive and the REST tarball endpoint both redirect to codeload.
  const url = `https://codeload.github.com/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/tar.gz/${encodeURIComponent(ref)}`;
  const signal = deadline(45_000, options.signal);
  for (let attempt = 0; ; attempt++) {
    try {
      if (attempt) await delay(250, undefined, { signal });
      const response = await registryGet(url, { "user-agent": "my-agent-platform" }, signal, options.fetchImpl);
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
