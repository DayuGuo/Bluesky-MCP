import assert from "node:assert/strict";
import test from "node:test";
import { canonicalPublicOrigin } from "../src/origin.ts";

test("public origin accepts an https origin with or without a trailing slash", () => {
  assert.equal(canonicalPublicOrigin("https://bluesky-mcp.example.workers.dev"), "https://bluesky-mcp.example.workers.dev");
  assert.equal(canonicalPublicOrigin(" https://bluesky-mcp.example.workers.dev/ "), "https://bluesky-mcp.example.workers.dev");
  assert.equal(canonicalPublicOrigin(""), undefined);
  assert.equal(canonicalPublicOrigin("http://bluesky-mcp.example.workers.dev"), undefined);
  assert.equal(canonicalPublicOrigin("https://bluesky-mcp.example.workers.dev/mcp"), undefined);
  assert.equal(canonicalPublicOrigin("https://user:pass@bluesky-mcp.example.workers.dev"), undefined);
});
