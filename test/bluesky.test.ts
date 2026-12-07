import assert from "node:assert/strict";
import test from "node:test";
import { BlueskyClient, BlueskyError } from "../src/bluesky.ts";

const owner = "did:plc:aaaaaaaaaaaaaaaaaaaaaaaa";
const other = "did:plc:bbbbbbbbbbbbbbbbbbbbbbbb";
const host = "https://mock.us-east.host.bsky.network";
const ownerUri = `at://${owner}/app.bsky.feed.post/3aaaaaaaaaaaa`;
const parentUri = `at://${other}/app.bsky.feed.post/3bbbbbbbbbbbb`;
const rootUri = `at://${other}/app.bsky.feed.post/3cccccccccccc`;
const credentials = { BLUESKY_IDENTIFIER: owner, BLUESKY_APP_PASSWORD: "example-only" };
const accessToken = Buffer.from(JSON.stringify({ exp: Date.now() / 1_000 + 15_000 })).toString("base64url");
const session = {
  did: owner,
  accessJwt: `header.${accessToken}.sig`,
  refreshJwt: "test-refresh",
  didDoc: { service: [{ id: "#atproto_pds", serviceEndpoint: host }] },
};

function mockBluesky(respond: (method: string, url: URL, init: RequestInit) => Response) {
  const methods: string[] = [];
  const client = new BlueskyClient(credentials, async (input, init = {}) => {
    const url = new URL(String(input));
    const method = url.pathname.split("/").pop()!;
    methods.push(method);
    assert.equal(init.redirect, "error");
    if (method === "com.atproto.server.createSession") {
      assert.equal(url.origin, "https://bsky.social");
      assert.deepEqual(JSON.parse(String(init.body)), { identifier: owner, password: "example-only" });
      return Response.json(session);
    }
    assert.equal(url.origin, host);
    if (method.startsWith("app.bsky.")) {
      assert.equal(new Headers(init.headers).get("atproto-proxy"), "did:web:api.bsky.app#bsky_appview");
    }
    return respond(method, url, init);
  });
  return { client, methods };
}

test("publishes exact Unicode text with link facets and both reply references", async () => {
  const text = "📚 分享：https://example.test/books_(list)。";
  const linkStart = Buffer.byteLength("📚 分享：");
  const linkEnd = Buffer.byteLength(text) - Buffer.byteLength("。");
  const { client, methods } = mockBluesky((method, url, init) => {
    switch (method) {
      case "com.atproto.identity.resolveHandle":
        assert.equal(url.searchParams.get("handle"), "reader.test");
        return Response.json({ did: other });
      case "app.bsky.feed.getPostThread":
        assert.equal(url.searchParams.get("uri"), parentUri);
        return Response.json({ thread: { post: {
          cid: "parent-cid", uri: parentUri, record: { reply: { root: { uri: rootUri, cid: "root-cid" } } },
        } } });
      case "com.atproto.repo.createRecord": {
        const body = JSON.parse(String(init.body));
        assert.equal(init.method, "POST");
        assert.equal(body.repo, owner);
        assert.equal(body.collection, "app.bsky.feed.post");
        assert.equal(body.record.$type, "app.bsky.feed.post");
        assert.equal(body.record.text, text);
        assert.deepEqual(body.record.langs, ["zh-Hans"]);
        assert.deepEqual(body.record.facets, [{
          index: { byteStart: linkStart, byteEnd: linkEnd },
          features: [{ $type: "app.bsky.richtext.facet#link", uri: "https://example.test/books_(list)" }],
        }]);
        assert.deepEqual(body.record.reply, {
          parent: { uri: parentUri, cid: "parent-cid" },
          root: { uri: rootUri, cid: "root-cid" },
        });
        return Response.json({ uri: ownerUri, cid: "new-cid" });
      }
      default: assert.fail(`Unexpected call ${method}`);
    }
  });
  const result = await client.createPost({
    text,
    langs: ["zh-Hans"],
    replyTo: "https://bsky.app/profile/reader.test/post/3bbbbbbbbbbbb?ref=example",
  });
  assert.deepEqual(result, {
    uri: ownerUri, cid: "new-cid", text, url: `https://bsky.app/profile/${owner}/post/3aaaaaaaaaaaa`,
  });
  assert.equal(methods.filter(method => method === "com.atproto.server.createSession").length, 1);
});

test("refreshes an explicitly expired timeline session and preserves the cursor", async () => {
  let timelineCalls = 0;
  const { client, methods } = mockBluesky((method, url, init) => {
    const auth = new Headers(init.headers).get("authorization");
    if (method === "com.atproto.server.refreshSession") {
      assert.equal(init.method, "POST");
      assert.equal(auth, "Bearer test-refresh");
      return Response.json({ ...session, accessJwt: `header.${accessToken}.refreshed` });
    }
    assert.equal(method, "app.bsky.feed.getTimeline");
    assert.equal(url.searchParams.get("cursor"), "old cursor/+");
    assert.equal(url.searchParams.get("limit"), "3");
    if (++timelineCalls === 1) return Response.json({ error: "ExpiredToken" }, { status: 401 });
    assert.equal(auth, `Bearer header.${accessToken}.refreshed`);
    return Response.json({ feed: [], cursor: "next" });
  });
  assert.deepEqual(await client.getTimeline({ limit: 3, cursor: "old cursor/+" }), { posts: [], cursor: "next" });
  assert.deepEqual(methods, [
    "com.atproto.server.createSession",
    "app.bsky.feed.getTimeline",
    "com.atproto.server.refreshSession",
    "app.bsky.feed.getTimeline",
  ]);
});

test("validates post boundaries before sign-in and never retries an uncertain publication", async () => {
  const { client, methods } = mockBluesky((method) => {
    assert.equal(method, "com.atproto.repo.createRecord");
    return Response.json({ error: "UntrustedUpstreamText" }, { status: 502 });
  });
  await assert.rejects(() => client.createPost({ text: "🙂".repeat(301) }), BlueskyError);
  await assert.rejects(() => client.getPostThread({ post: "https://bsky.app.invalid/profile/reader.test/post/3test" }), BlueskyError);
  assert.deepEqual(methods, []);
  await assert.rejects(() => client.createPost({ text: "🙂".repeat(300) }), {
    name: "BlueskyError", message: "Bluesky did not confirm publication. Check your profile before trying again.",
  });
  assert.deepEqual(methods, ["com.atproto.server.createSession", "com.atproto.repo.createRecord"]);
});
