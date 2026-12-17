// The workflow serializes this final step across tags. Builds may finish out of order.
const stable = /^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;

export async function publishDesktopRelease(env, request = fetch) {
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
  if (!target || target.prerelease || !Number.isSafeInteger(target.id)) {
    throw new Error("Missing or invalid release target " + tag);
  }
  if (!target.draft) return tag + " already published";

  const published = await api("/" + target.id, {
    method: "PATCH",
    body: JSON.stringify({ draft: false, make_latest: String(latest) })
  });
  if (published?.id !== target.id || published.tag_name !== tag ||
      published.draft !== false || published.prerelease !== false) {
    throw new Error("Unexpected release response for " + tag);
  }
  return "Published " + tag + " (make_latest=" + latest + ")";
}

if (import.meta.main) console.log(await publishDesktopRelease(process.env));
