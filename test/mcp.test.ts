import assert from "node:assert/strict";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { handleMcp } from "../src/mcp.ts";

const endpoint = new URL("https://bluesky-mcp.example/mcp");

test("a Streamable HTTP client discovers and invokes tools without an MCP session", async () => {
  const invocations: { name: string; args: Record<string, unknown> }[] = [];
  const replies: Response[] = [];
  const client = new Client({ name: "test-client", version: "1.0.0" });
  const transport = new StreamableHTTPClientTransport(endpoint, {
    fetch: async (input, init) => {
      const response = await handleMcp(new Request(input, init), async (name, args) => {
        invocations.push({ name, args });
        return { url: "https://bsky.app/profile/example.bsky.social/post/3test" };
      });
      replies.push(response);
      return response;
    },
  });

  await client.connect(transport);
  try {
    assert.equal(client.getServerVersion()?.name, "bluesky");
    const { tools } = await client.listTools();
    assert.equal(tools.length, 6);
    const publish = tools.find(tool => tool.name === "bluesky_publish_post");
    assert.deepEqual(publish?.annotations, {
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: true,
    });
    for (const tool of tools) {
      assert.deepEqual(tool._meta?.securitySchemes, [{ type: "oauth2", scopes: ["bluesky"] }]);
      if (tool !== publish) assert.equal(tool.annotations?.readOnlyHint, true);
    }

    const invalid = await client.callTool({ name: "bluesky_publish_post", arguments: { text: "" } });
    assert.equal(invalid.isError, true);
    assert.deepEqual(invocations, []);

    const result = await client.callTool({ name: "bluesky_publish_post", arguments: { text: "测试帖子" } });
    assert.deepEqual(result.content, [{
      type: "text", text: '{"url":"https://bsky.app/profile/example.bsky.social/post/3test"}',
    }]);
    assert.deepEqual(invocations, [{ name: "bluesky_publish_post", args: { text: "测试帖子" } }]);
    assert.ok(replies.some(response => response.status === 202));
    assert.ok(replies.every(response => !response.headers.has("Mcp-Session-Id")));
    assert.ok(replies.every(response => response.headers.get("Cache-Control") === "no-store"));
  } finally {
    await client.close();
  }
});

test("the endpoint rejects other origins and declines standalone SSE", async () => {
  const unexpectedCall = async () => assert.fail("No Bluesky tool should have been called");
  const invalidOrigin = await handleMcp(new Request(endpoint, {
    method: "POST", headers: { Origin: "https://other.example" },
  }), unexpectedCall);
  assert.equal(invalidOrigin.status, 403);

  const unsupported = await handleMcp(new Request(endpoint, {
    headers: { Accept: "text/event-stream", Origin: "https://chatgpt.com" },
  }), unexpectedCall);
  assert.equal(unsupported.status, 405);
  assert.equal(unsupported.headers.get("Allow"), "POST");

  for (const origin of ["https://claude.ai", "https://grok.com"]) {
    const allowed = await handleMcp(new Request(endpoint, {
      method: "POST",
      headers: {
        Origin: origin,
        Accept: "application/json, text/event-stream",
        "Content-Type": "application/json",
      },
      body: "{}",
    }), unexpectedCall);
    assert.notEqual(allowed.status, 403, origin);
  }
});
