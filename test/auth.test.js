import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";

test("only the owner can link, use and refresh a ChatGPT OAuth grant", async (t) => {
  const origin = "https://bluesky-mcp.example.test";
  const resource = `${origin}/mcp`;
  const callback = "https://chatgpt.com/connector_platform_oauth_redirect";
  const ownerCode = randomBytes(32).toString("base64url");
  const did = "did:plc:aaaaaaaaaaaaaaaaaaaaaaaa";
  const accessJwt = `header.${Buffer.from(JSON.stringify({ exp: Date.now() / 1000 + 3600 })).toString("base64url")}.signature`;
  const pds = "https://mock.us-east.host.bsky.network";
  const script = await readFile(new URL("../dist/worker.js", import.meta.url), "utf8");
  const kvPersist = await mkdtemp(join(tmpdir(), "bluesky-mcp-test-"));
  const options = (code) => convertV4MiniflareOptions({
    modules: true,
    script,
    compatibilityDate: "2026-05-01",
    compatibilityFlags: ["nodejs_compat", "fetch_redirect_error"],
    bindings: {
      PUBLIC_ORIGIN: origin, OWNER_CODE: code, BLUESKY_IDENTIFIER: did,
      BLUESKY_APP_PASSWORD: "mock-app-password",
    },
    kvNamespaces: ["OAUTH_KV"],
    kvPersist,
    outboundService: async (request) => {
      const url = new URL(request.url);
      if (url.href === "https://bsky.social/xrpc/com.atproto.server.createSession") {
        assert.deepEqual(await request.json(), { identifier: did, password: "mock-app-password" });
        return Response.json({ did, accessJwt, refreshJwt: "mock-refresh", didDoc: {
          service: [{ id: "#atproto_pds", serviceEndpoint: pds }],
        } });
      }
      assert.equal(url.origin, pds);
      assert.equal(url.pathname, "/xrpc/app.bsky.feed.getTimeline");
      assert.equal(request.headers.get("Authorization"), `Bearer ${accessJwt}`);
      return Response.json({ feed: [], cursor: "next" });
    },
  });
  const mf = new Miniflare(options(ownerCode));
  t.after(async () => {
    await mf.dispose();
    await rm(kvPersist, { recursive: true, force: true });
  });
  const send = (path, init) => mf.dispatchFetch(new URL(path, origin).href, { ...init, redirect: "manual" });
  const rawMcp = (accessToken) => send(resource, {
    method: "POST",
    headers: accessToken ? { Authorization: `Bearer ${accessToken}` } : {},
  });
  const anonymous = await rawMcp();
  assert.equal(anonymous.status, 401);
  assert.match(anonymous.headers.get("WWW-Authenticate"), /resource_metadata/);
  assert.equal((await rawMcp(randomBytes(32).toString("base64url"))).status, 401);
  const metadata = await send("/.well-known/oauth-protected-resource/mcp").then((r) => r.json());
  assert.equal(metadata.resource, resource);
  assert.deepEqual(metadata.authorization_servers, [origin]);

  const register = (redirect) => send("/register", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ client_name: "Test ChatGPT client", redirect_uris: [redirect], token_endpoint_auth_method: "none" }),
  });
  assert.equal((await register("https://other.example/connector_platform_oauth_redirect")).status, 400);
  assert.equal((await register("http://127.0.0.1:8787/callback")).status, 400);
  assert.equal((await register("https://claude.ai/api/mcp/auth_callback/")).status, 400);
  assert.equal((await register("https://chatgpt.com/connector/oauth/example-callback")).status, 201);
  const claudeRegistered = await register("https://claude.ai/api/mcp/auth_callback");
  assert.equal(claudeRegistered.status, 201);
  const { client_id: claudeClientId } = await claudeRegistered.json();
  const registered = await register(callback);
  assert.equal(registered.status, 201);
  const { client_id } = await registered.json();
  const codeVerifier = randomBytes(32).toString("base64url");
  const claudeParameters = new URLSearchParams({
    client_id: claudeClientId, redirect_uri: "https://claude.ai/api/mcp/auth_callback", resource,
    scope: "bluesky", state: "claude-state", response_type: "code", code_challenge_method: "S256",
    code_challenge: createHash("sha256").update(codeVerifier).digest("base64url"),
  });
  assert.equal((await send(`/authorize?${claudeParameters}`)).status, 200);
  const parameters = new URLSearchParams({
    client_id, redirect_uri: callback, resource, scope: "bluesky offline_access", state: "test-state",
    response_type: "code", code_challenge_method: "S256",
    code_challenge: createHash("sha256").update(codeVerifier).digest("base64url"),
  });
  const startConsent = async () => {
    const page = await send(`/authorize?${parameters}`);
    assert.equal(page.status, 200);
    const handle = (await page.text()).match(/name="handle" value="([^"]+)"/)?.[1];
    assert.ok(handle);
    const cookie = page.headers.getSetCookie().map((value) => value.split(";")[0]).join("; ");
    return (owner_code, headers = { Origin: origin, Cookie: cookie }) => send("/authorize", {
      method: "POST", headers, body: new URLSearchParams({ handle, decision: "approve", owner_code }),
    });
  };
  const deny = await startConsent();
  const denied = await deny(randomBytes(32).toString("base64url"));
  assert.equal(denied.status, 303);
  assert.equal(new URL(denied.headers.get("Location")).searchParams.get("error"), "access_denied");
  const approve = await startConsent();
  assert.equal((await approve(ownerCode, { Origin: origin })).status, 400);
  assert.equal((await approve(ownerCode, { Origin: "https://other.example" })).status, 403);
  const accepted = await approve(ownerCode);
  assert.equal(accepted.status, 303);
  const redirect = new URL(accepted.headers.get("Location"));
  assert.equal(redirect.origin + redirect.pathname, callback);
  assert.equal(redirect.searchParams.get("state"), "test-state");
  assert.equal(redirect.searchParams.get("iss"), origin);
  const code = redirect.searchParams.get("code");
  assert.ok(code);

  const tokenRequest = (parameters) => send("/token", {
    method: "POST", body: new URLSearchParams({ client_id, resource, ...parameters }),
  });
  const exchange = await tokenRequest({ grant_type: "authorization_code", code,
    code_verifier: codeVerifier, redirect_uri: callback });
  assert.equal(exchange.status, 200);
  const tokens = await exchange.json();
  assert.ok(tokens.access_token);
  assert.ok(tokens.refresh_token);
  assert.deepEqual(tokens.scope.split(" ").sort(), ["bluesky", "offline_access"]);
  const client = new Client({ name: "test", version: "1" });
  const transport = new StreamableHTTPClientTransport(new URL(resource), {
    requestInit: { headers: { Authorization: `Bearer ${tokens.access_token}` } },
    fetch: (url, init) => send(String(url), init),
  });
  await client.connect(transport);
  try {
    const result = await client.callTool({ name: "bluesky_get_timeline", arguments: {} });
    assert.ok(!result.isError, result.content[0]?.text);
    assert.deepEqual(JSON.parse(result.content[0].text), { posts: [], cursor: "next" });
  } finally {
    await client.close();
  }

  const refresh = (refresh_token) => tokenRequest({ grant_type: "refresh_token", refresh_token });
  const refreshed = await refresh(tokens.refresh_token);
  assert.equal(refreshed.status, 200);
  const active = await refreshed.json();
  await mf.setOptions(options(randomBytes(32).toString("base64url")));
  assert.equal((await rawMcp(active.access_token)).status, 401);
  const revoked = await refresh(active.refresh_token);
  assert.equal(revoked.status, 400);
  assert.equal((await revoked.json()).error, "invalid_grant");
});

test("a configured bearer token can call tools and the owner code cannot", async (t) => {
  const origin = "https://bluesky-mcp.example.test";
  const resource = `${origin}/mcp`;
  const ownerCode = randomBytes(32).toString("base64url");
  const accessToken = randomBytes(32).toString("base64url");
  const did = "did:plc:aaaaaaaaaaaaaaaaaaaaaaaa";
  const accessJwt = `header.${Buffer.from(JSON.stringify({ exp: Date.now() / 1000 + 3600 })).toString("base64url")}.signature`;
  const pds = "https://mock.us-east.host.bsky.network";
  const script = await readFile(new URL("../dist/worker.js", import.meta.url), "utf8");
  const kvPersist = await mkdtemp(join(tmpdir(), "bluesky-mcp-bearer-"));
  const mf = new Miniflare(convertV4MiniflareOptions({
    modules: true,
    script,
    compatibilityDate: "2026-05-01",
    compatibilityFlags: ["nodejs_compat", "fetch_redirect_error"],
    bindings: {
      PUBLIC_ORIGIN: `${origin}/`, OWNER_CODE: ownerCode, MCP_ACCESS_TOKEN: accessToken,
      BLUESKY_IDENTIFIER: did, BLUESKY_APP_PASSWORD: "mock-app-password",
    },
    kvNamespaces: ["OAUTH_KV"],
    kvPersist,
    outboundService: async (request) => {
      const url = new URL(request.url);
      if (url.href === "https://bsky.social/xrpc/com.atproto.server.createSession") {
        return Response.json({ did, accessJwt, refreshJwt: "mock-refresh", didDoc: {
          service: [{ id: "#atproto_pds", serviceEndpoint: pds }],
        } });
      }
      assert.equal(url.origin, pds);
      return Response.json({ feed: [], cursor: "next" });
    },
  }));
  t.after(async () => {
    await mf.dispose();
    await rm(kvPersist, { recursive: true, force: true });
  });
  const send = (path, init) => mf.dispatchFetch(new URL(path, origin).href, init);
  const ready = await send("/");
  assert.equal(ready.status, 200);
  assert.equal((await ready.json()).status, "ready");

  const call = (token) => send(resource, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
    },
    body: JSON.stringify({
      jsonrpc: "2.0", id: 1, method: "tools/list", params: {},
    }),
  });
  assert.equal((await call(ownerCode)).status, 401);
  assert.equal((await call(randomBytes(32).toString("base64url"))).status, 401);
  const initialize = await send(resource, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${accessToken}`,
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
    },
    body: JSON.stringify({
      jsonrpc: "2.0", id: 1, method: "initialize",
      params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "setup-check", version: "0" } },
    }),
  });
  assert.equal(initialize.status, 200);
  const client = new Client({ name: "bearer-test", version: "1" });
  const transport = new StreamableHTTPClientTransport(new URL(resource), {
    requestInit: { headers: { Authorization: `Bearer ${accessToken}` } },
    fetch: (url, init) => send(String(url), init),
  });
  await client.connect(transport);
  try {
    const result = await client.callTool({ name: "bluesky_get_timeline", arguments: {} });
    assert.equal(result.isError, undefined);
    assert.deepEqual(JSON.parse(result.content[0].text), { posts: [], cursor: "next" });
    assert.equal(JSON.stringify(result).includes(accessToken), false);
    assert.equal(JSON.stringify(result).includes(ownerCode), false);
  } finally {
    await client.close();
  }
});

test("an unset, empty, or wrong-length access token never authorizes", async (t) => {
  const origin = "https://bluesky-mcp.example.test";
  const ownerCode = randomBytes(32).toString("base64url");
  const presented = randomBytes(32).toString("base64url");
  const did = "did:plc:aaaaaaaaaaaaaaaaaaaaaaaa";
  const script = await readFile(new URL("../dist/worker.js", import.meta.url), "utf8");
  const body = JSON.stringify({
    jsonrpc: "2.0", id: 1, method: "initialize",
    params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "setup-check", version: "0" } },
  });
  const secrets = [
    ["unset", undefined],
    ["empty", ""],
    ["blank", "   "],
    ["short", "abcd"],
    ["long", "a".repeat(44)],
  ];
  for (const [label, secret] of secrets) {
    const kvPersist = await mkdtemp(join(tmpdir(), "bluesky-mcp-empty-"));
    const bindings = {
      PUBLIC_ORIGIN: origin, OWNER_CODE: ownerCode, BLUESKY_IDENTIFIER: did,
      BLUESKY_APP_PASSWORD: "mock-app-password",
    };
    if (secret !== undefined) bindings.MCP_ACCESS_TOKEN = secret;
    const mf = new Miniflare(convertV4MiniflareOptions({
      modules: true,
      script,
      compatibilityDate: "2026-05-01",
      compatibilityFlags: ["nodejs_compat", "fetch_redirect_error"],
      bindings,
      kvNamespaces: ["OAUTH_KV"],
      kvPersist,
      outboundService: async () => assert.fail(`${label}: Bluesky was called without a valid access token`),
    }));
    t.after(async () => {
      await mf.dispose();
      await rm(kvPersist, { recursive: true, force: true });
    });
    const send = (headers) => mf.dispatchFetch(new URL("/mcp", origin).href, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        ...headers,
      },
      body,
    });
    assert.equal((await send()).status, 401, label);
    assert.equal((await send({ Authorization: "Bearer " })).status, 401, label);
    assert.equal((await send({ Authorization: `Bearer ${presented}` })).status, 401, label);
    assert.equal((await send({ Authorization: `Bearer ${ownerCode}` })).status, 401, label);
  }
});
