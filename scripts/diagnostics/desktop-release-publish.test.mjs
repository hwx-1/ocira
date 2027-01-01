import assert from "node:assert/strict";
import { test } from "node:test";
import { notifyUpdatePublished, publishDesktopRelease } from "../publish-desktop-release.mjs";

const env = { GITHUB_REPOSITORY: "fixture/desktop", GITHUB_REF_TYPE: "tag", GH_TOKEN: "fixture" };
const url = "https://api.github.com/repos/fixture/desktop/releases";
const draft = (id, tag_name) => ({ id, tag_name, draft: true, prerelease: false });
const live = (id, tag) => ({ ...draft(id, tag), draft: false });

function fixture(releases) {
  const writes = [];
  async function request(target, options) {
    assert.equal(options.redirect, "error");
    assert.equal(options.headers.Authorization, "Bearer fixture");
    if (options.method === "PATCH") {
      const release = releases.find(item => target === url + "/" + item.id);
      assert.ok(release?.draft, "only the intended draft can be published");
      const body = JSON.parse(options.body);
      writes.push([release.tag_name, body]);
      release.draft = body.draft;
      return Response.json(release);
    }
    const page = Number(new URL(target).searchParams.get("page"));
    assert.equal(target, url + "?per_page=100&page=" + page);
    return Response.json(releases.slice((page - 1) * 100, page * 100));
  }
  const publish = (tag, changes) => publishDesktopRelease({ ...env, GITHUB_REF_NAME: tag, ...changes }, request);
  return { writes, publish };
}

test("v0.2.62 finishing after v0.2.63 stays downloadable without moving Latest back", async () => {
  const { publish, writes } = fixture([draft(62, "v0.2.62"), draft(63, "v0.2.63"), live(60, "v0.2.60")]);
  await publish("v0.2.63");
  await publish("v0.2.62");
  assert.deepEqual(writes, [
    ["v0.2.63", { draft: false, make_latest: "true" }],
    ["v0.2.62", { draft: false, make_latest: "false" }]
  ]);
});

test("a carried version supersedes legacy three-digit patches", async () => {
  const { publish, writes } = fixture([live(101, "v0.2.101"), draft(102, "v0.3.1"), draft(103, "v0.2.102")]);
  await publish("v0.3.1");
  await publish("v0.2.102");
  assert.deepEqual(writes.map(([, body]) => body.make_latest), ["true", "false"]);
});

test("a later successful release still supersedes an earlier one", async () => {
  const { publish, writes } = fixture([draft(9, "v0.2.9"), draft(10, "v0.2.10")]);
  await publish("v0.2.9");
  await publish("v0.2.10");
  assert.deepEqual(writes.map(([, body]) => body.make_latest), ["true", "true"]);
});

test("compares numeric major, minor and patch components across pages", async () => {
  for (const greater of ["v10.0.0", "v9.10.0", "v9.9.10"]) {
    const other = Array.from({ length: 99 }, (_, i) => live(i + 1, "v1.0." + i));
    const { publish, writes } = fixture([draft(100, "v9.9.9"), ...other, live(101, greater)]);
    await publish("v9.9.9");
    assert.deepEqual(writes, [["v9.9.9", { draft: false, make_latest: "false" }]]);
  }
});

test("ignores unrelated tags, drafts and prereleases when choosing Latest", async () => {
  const { publish, writes } = fixture([
    draft(1, "v1.0.0"), draft(2, "v2.0.0"), live(3, "server-v3.0.0"),
    { ...live(4, "v4.0.0"), prerelease: true }
  ]);
  await publish("v1.0.0");
  assert.deepEqual(writes, [["v1.0.0", { draft: false, make_latest: "true" }]]);
});

test("rerunning a completed job never edits a public release", async () => {
  const { publish, writes } = fixture([live(1, "v0.2.62"), live(2, "v0.2.63")]);
  await publish("v0.2.62");
  await publish("v0.2.63");
  assert.deepEqual(writes, []);
});

test("rejects missing, ambiguous and prerelease targets before writing", async () => {
  const target = draft(7, "v0.2.63");
  for (const rows of [[], [target, { ...target, id: 8 }], [{ ...target, prerelease: true }]]) {
    const { publish, writes } = fixture(rows);
    await assert.rejects(publish(target.tag_name), /target/i);
    assert.deepEqual(writes, []);
  }
});

test("refuses branch dispatch, malformed tags and missing authentication before any request", async () => {
  for (const changes of [{ GITHUB_REF_TYPE: "branch" }, { GITHUB_REF_NAME: "v1.0.0-beta" },
    { GITHUB_REF_NAME: "main" }, { GH_TOKEN: "" }]) {
    let calls = 0;
    await assert.rejects(publishDesktopRelease({ ...env, GITHUB_REF_NAME: "v1.0.0", ...changes },
      async () => { calls++; }), /environment/i);
    assert.equal(calls, 0);
  }
});

test("list failures during pagination never publish a partial decision", async () => {
  const rows = Array.from({ length: 100 }, (_, i) => draft(i + 1, "v0.0." + i));
  let calls = 0;
  await assert.rejects(publishDesktopRelease({ ...env, GITHUB_REF_NAME: "v0.0.1" }, async (_, options) => {
    assert.notEqual(options.method, "PATCH");
    return ++calls === 1 ? Response.json(rows) : new Response("unavailable", { status: 503 });
  }), /503/);
  assert.equal(calls, 2);
});

test("a rejected publication fails the job", async () => {
  await assert.rejects(publishDesktopRelease({ ...env, GITHUB_REF_NAME: "v1.0.0" }, async (_, options) =>
    options.method === "PATCH" ? new Response("denied", { status: 403 }) : Response.json([draft(1, "v1.0.0")])
  ), /403/);
});

test("does not claim success on an incomplete or mismatched publication response", async () => {
  const tag = "v1.0.0";
  for (const result of [{ id: 1, tag_name: tag }, live(2, tag), draft(1, tag), live(1, "v1.0.1")]) {
    await assert.rejects(publishDesktopRelease({ ...env, GITHUB_REF_NAME: tag }, async (_, options) =>
      Response.json(options.method === "PATCH" ? result : [draft(1, tag)])
    ), /unexpected release response/i);
  }
});

test("update push is opt-in, authenticated and carries the manifest locator", async () => {
  let calls = 0;
  const request = async (target, options) => {
    calls++;
    assert.equal(target, "https://relay.example.invalid/v1/updates/publish");
    assert.equal(options.headers["x-update-push-token"], "push-fixture");
    const body = JSON.parse(options.body);
    assert.deepEqual(body, {
      version: "0.2.70",
      publishedAt: 1234,
      manifestUrl: "https://github.com/fixture/desktop/releases/latest/download/latest.json"
    });
    return Response.json({ update: body, changed: true, delivered: 2 });
  };
  const pushed = await notifyUpdatePublished({
    GITHUB_REPOSITORY: "fixture/desktop", GITHUB_REF_NAME: "v0.2.70",
    UPDATE_PUSH_URL: "https://relay.example.invalid/", UPDATE_PUSH_TOKEN: "push-fixture"
  }, request, () => 1234);
  assert.match(pushed, /v0\.2\.70 changed=true delivered=2/);
  assert.equal(calls, 1);

  // 未配置推送地址/令牌时完全跳过，不发出任何请求
  assert.equal(await notifyUpdatePublished({ GITHUB_REPOSITORY: "fixture/desktop", GITHUB_REF_NAME: "v0.2.70" },
    async () => { calls++; throw new Error("should not be called"); }), null);
  assert.equal(calls, 1);

  // 非稳定标签与中继拒绝都必须让发布任务失败可见
  await assert.rejects(notifyUpdatePublished({
    GITHUB_REPOSITORY: "fixture/desktop", GITHUB_REF_NAME: "main",
    UPDATE_PUSH_URL: "https://relay.example.invalid", UPDATE_PUSH_TOKEN: "push-fixture"
  }, request), /stable desktop tag/i);
  await assert.rejects(notifyUpdatePublished({
    GITHUB_REPOSITORY: "fixture/desktop", GITHUB_REF_NAME: "v0.2.70",
    UPDATE_PUSH_URL: "https://relay.example.invalid", UPDATE_PUSH_TOKEN: "push-fixture"
  }, async () => new Response("denied", { status: 403 })), /403/);
});
