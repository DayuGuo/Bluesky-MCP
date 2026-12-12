import {
  accessTokenMatches,
  createOAuthProvider,
  isAccessTokenConfigured,
  isOwnerCodeConfigured,
  presentedAccessToken,
  OWNER_SCOPE,
} from "./auth.ts";
import type { OAuthEnv } from "./auth.ts";
import { BlueskyClient } from "./bluesky.ts";
import type { BlueskyEnv } from "./bluesky.ts";
import { handleMcp } from "./mcp.ts";
import { canonicalPublicOrigin } from "./origin.ts";

interface Env extends OAuthEnv, BlueskyEnv {
  PUBLIC_ORIGIN?: string;
  MCP_ACCESS_TOKEN?: string;
}

const providers = new Map<string, ReturnType<typeof createOAuthProvider<Env>>>();

function callTool(env: Env, request: Request): Promise<Response> {
  const client = new BlueskyClient(env);
  return handleMcp(request, (name, args) => {
    switch (name) {
      case "bluesky_get_profile": return client.getProfile(args);
      case "bluesky_get_timeline": return client.getTimeline(args);
      case "bluesky_get_author_feed": return client.getAuthorFeed(args);
      case "bluesky_search_posts": return client.searchPosts(args);
      case "bluesky_get_thread": return client.getPostThread(args);
      case "bluesky_publish_post": return client.createPost(args);
    }
  }, OWNER_SCOPE);
}

export default {
  fetch(request: Request, env: Env, context: ExecutionContext): Promise<Response> | Response {
    const url = new URL(request.url);
    const origin = canonicalPublicOrigin(env.PUBLIC_ORIGIN);
    const configured = Boolean(origin && env.BLUESKY_IDENTIFIER && env.BLUESKY_APP_PASSWORD &&
      isOwnerCodeConfigured(env.OWNER_CODE));

    if (origin && url.origin !== origin) {
      return new Response(null, { status: 404 });
    }
    if (url.pathname === "/" && request.method === "GET") {
      return Response.json({
        name: "Personal Bluesky MCP",
        endpoint: "/mcp",
        status: configured ? "ready" : "setup_required",
      }, { headers: { "Cache-Control": "no-store" } });
    }
    if (!configured) {
      return new Response("Bluesky MCP setup required.", {
        status: 503, headers: { "Cache-Control": "no-store" },
      });
    }

    const accessToken = presentedAccessToken(request.headers.get("Authorization"));
    if (url.pathname === "/mcp" && request.method === "POST" && accessToken &&
        isAccessTokenConfigured(env.MCP_ACCESS_TOKEN) && accessTokenMatches(env.MCP_ACCESS_TOKEN, accessToken)) {
      return callTool(env, request);
    }

    let provider = providers.get(url.origin);
    if (!provider) {
      provider = createOAuthProvider<Env>(url.origin, {
        fetch(mcpRequest, bindings) {
          if (new URL(mcpRequest.url).pathname !== "/mcp") {
            return new Response(null, { status: 404 });
          }
          return callTool(bindings, mcpRequest);
        },
      });
      providers.set(url.origin, provider);
    }
    return provider.fetch(request, env, context);
  },
};
