import { execFileSync } from "node:child_process";
import { statSync } from "node:fs";
import { basename } from "node:path";
import { assembleDesktopRelease } from "./desktop-artifacts.mjs";

// The workflow serializes this final step across tags. Builds may finish out of order.
const stable = /^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;

export async function publishDesktopRelease(env, request = fetch, assets, run = execFileSync) {
  const { GITHUB_REF_TYPE: type, GITHUB_REF_NAME: tag, GITHUB_REPOSITORY: repo, GH_TOKEN: token } = env;
  if (type !== "tag" || !stable.test(tag) || !repo || !token) {
    throw new Error("Expected a stable desktop tag and GitHub release environment");
  }
  const url = "https://api.github.com/repos/" + repo + "/releases";
  async function api(path, options) {
    const response = await request(url + path, {
      redirect: "error",
      signal: AbortSignal.timeout(30_000),
      headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
      ...options
    });
    if (!response.ok) throw new Error("GitHub releases API returned " + response.status);
    return response.json();
  }

  let target;
  let latest = true;
  for (let page = 1; ; page++) {
    // The workflow token has push access, so the list also includes drafts.
    const releases = await api("?per_page=100&page=" + page);
    if (!Array.isArray(releases)) throw new Error("Unexpected release list");
    for (const release of releases) {
      if (typeof release.tag_name !== "string" || typeof release.draft !== "boolean" ||
          typeof release.prerelease !== "boolean") throw new Error("Incomplete release list entry");
      if (release.tag_name === tag) {
        if (target) throw new Error("Ambiguous release target " + tag);
        target = release;
      }
      if (!release.draft && !release.prerelease && stable.test(release.tag_name) &&
          release.tag_name.localeCompare(tag, "en", { numeric: true }) > 0) latest = false;
    }
    if (releases.length < 100) break;
  }
  if (target && (target.prerelease || !Number.isSafeInteger(target.id))) {
    throw new Error("Invalid release target " + tag);
  }
  if (target && !target.draft) return tag + " already published";

  // Prepare all files before creating a draft. A failed upload leaves only a
  // draft, which a rerun can repair without changing a published release.
  let releaseBody;
  if (assets) {
    const { files, body } = assembleDesktopRelease(assets, repo, tag);
    releaseBody = body;
    if (!target) {
      target = await api("", {
        method: "POST",
        body: JSON.stringify({ tag_name: tag, name: "Ocira Desktop " + tag, body, draft: true })
      });
    }
    if (target?.tag_name !== tag || target.draft !== true || target.prerelease !== false ||
        !Number.isSafeInteger(target.id)) throw new Error("Invalid draft for " + tag);
    run("gh", ["release", "upload", tag, "--repo", repo, "--clobber", ...files], {
      stdio: "inherit", env
    });
    const draft = await api("/" + target.id);
    if (draft.id !== target.id || draft.tag_name !== tag || draft.draft !== true || draft.prerelease !== false ||
        !files.every(file => draft.assets?.some(asset => asset.name === basename(file) &&
          asset.state === "uploaded" && asset.size === statSync(file).size))) {
      throw new Error("Incomplete release upload for " + tag);
    }
  }
  if (!target) {
    throw new Error("Missing or invalid release target " + tag);
  }

  const published = await api("/" + target.id, {
    method: "PATCH",
    body: JSON.stringify({ draft: false, make_latest: String(latest), body: releaseBody })
  });
  if (published?.id !== target.id || published.tag_name !== tag ||
      published.draft !== false || published.prerelease !== false) {
    throw new Error("Unexpected release response for " + tag);
  }
  return "Published " + tag + " (make_latest=" + latest + ")";
}

// 发布成功后通知云中继广播「有新版本」（可选：未配置 UPDATE_PUSH_URL / UPDATE_PUSH_TOKEN 则跳过）。
// 推送只是“敲门”，桌面端仍以签名清单 latest.json 为唯一事实来源；中继按版本+元数据去重，重跑安全。
export async function notifyUpdatePublished(env, request = fetch, clock = () => Date.now()) {
  const { UPDATE_PUSH_URL: base, UPDATE_PUSH_TOKEN: token, GITHUB_REF_NAME: tag, GITHUB_REPOSITORY: repo } = env;
  if (!base || !token) return null;
  if (!tag || !repo || !stable.test(tag)) {
    throw new Error("Expected a stable desktop tag and repository for update push");
  }
  const version = tag.slice(1);
  const response = await request(base.replace(/\/+$/, "") + "/v1/updates/publish", {
    method: "POST",
    redirect: "error",
    signal: AbortSignal.timeout(15_000),
    headers: { "Content-Type": "application/json", "x-update-push-token": token },
    body: JSON.stringify({
      version,
      publishedAt: clock(),
      manifestUrl: "https://github.com/" + repo + "/releases/latest/download/latest.json"
    })
  });
  if (!response.ok) throw new Error("Cloud relay update push returned " + response.status);
  const body = await response.json();
  return "Update push: v" + version + " changed=" + Boolean(body?.changed) + " delivered=" + Number(body?.delivered ?? 0);
}

if (import.meta.main) {
  console.log(await publishDesktopRelease(process.env, fetch, "desktop-assets"));
  const pushed = await notifyUpdatePublished(process.env, fetch);
  if (pushed) console.log(pushed);
}
