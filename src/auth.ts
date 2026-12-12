import OAuthProvider, {
  AuthorizationError,
  OAuthError,
  authorizationErrorRedirect,
  insufficientScope,
} from "@cloudflare/workers-oauth-provider";
import type { OAuthHelpers, OAuthResourceAuth } from "@cloudflare/workers-oauth-provider";

export interface OAuthEnv {
  OAUTH_KV: KVNamespace;
  OWNER_CODE?: string;
}

export interface OwnerProps {
  owner: true;
  grantKey: string;
}

export const OWNER_SCOPE = "bluesky";
const OWNER_ID = "owner";
const SECRET_PATTERN = /^[A-Za-z0-9_-]{43}$/;
const CHATGPT_CALLBACK = /^https:\/\/chatgpt\.com\/(?:connector_platform_oauth_redirect|connector\/oauth\/[A-Za-z0-9_-]+)$/;
const CLAUDE_CALLBACK = "https://claude.ai/api/mcp/auth_callback";
const AUTHORIZE_PATH = "/authorize";
const MCP_PATH = "/mcp";
const RESOURCE_METADATA_PATH = "/.well-known/oauth-protected-resource/mcp";
const ENCODER = new TextEncoder();

type AuthEnv = OAuthEnv & { OAUTH_PROVIDER: OAuthHelpers };
type McpHandler<Env> = Pick<Required<ExportedHandler<Env>>, "fetch">;

export function isOwnerCodeConfigured(value: unknown): value is string {
  return typeof value === "string" && SECRET_PATTERN.test(value);
}

export function isAccessTokenConfigured(value: unknown): value is string {
  return typeof value === "string" && SECRET_PATTERN.test(value);
}

// Bearer scheme is case-insensitive. The token itself stays case-sensitive.
export function presentedAccessToken(authorization: string | null): string | undefined {
  const match = /^Bearer ([A-Za-z0-9_-]{43})$/i.exec(authorization ?? "");
  return match?.[1];
}

export function accessTokenMatches(expected: string, presented: string): boolean {
  // Reject missing, empty, and wrong-length values before comparing. Two empty
  // strings would otherwise compare equal and authorize every request.
  if (!isAccessTokenConfigured(expected) || !isAccessTokenConfigured(presented)) return false;
  return matchesCode(expected, presented);
}

export function isAllowedOAuthRedirect(uri: string): boolean {
  return uri === CLAUDE_CALLBACK || CHATGPT_CALLBACK.test(uri);
}

function matchesCode(expected: string, submitted: string): boolean {
  if (expected.length !== submitted.length) return false;
  let difference = 0;
  for (let index = 0; index < expected.length; index++) {
    difference |= expected.charCodeAt(index) ^ submitted.charCodeAt(index);
  }
  return difference === 0;
}

async function grantKey(code: string): Promise<string> {
  const bytes = await crypto.subtle.digest("SHA-256", ENCODER.encode(`bluesky-mcp-owner:${code}`));
  return Array.from(new Uint8Array(bytes), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

// Bind both access and refresh grants to the current owner code so rotating it revokes access.
async function isCurrentOwner(env: OAuthEnv, props: unknown): Promise<boolean> {
  if (!isOwnerCodeConfigured(env.OWNER_CODE) || !props || typeof props !== "object") return false;
  const candidate = props as Partial<OwnerProps>;
  return candidate.owner === true && typeof candidate.grantKey === "string" &&
    matchesCode(await grantKey(env.OWNER_CODE), candidate.grantKey);
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (character) => `&#${character.charCodeAt(0)};`);
}

function browserHeaders(headers = new Headers()): Headers {
  headers.set("Cache-Control", "no-store");
  headers.set("Content-Security-Policy", "default-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self' https://chatgpt.com");
  headers.set("Referrer-Policy", "same-origin");
  headers.set("X-Content-Type-Options", "nosniff");
  headers.set("X-Frame-Options", "DENY");
  return headers;
}

function redirect(location: string, headers = new Headers()): Response {
  headers.set("Location", location);
  return new Response(null, { status: 303, headers: browserHeaders(headers) });
}

async function readOwnerForm(request: Request): Promise<URLSearchParams | null> {
  const contentType = request.headers.get("Content-Type")?.split(";")[0].trim();
  if (contentType !== "application/x-www-form-urlencoded" || !request.body) return null;
  const reader = request.body.getReader();
  const body = new Uint8Array(1024);
  let length = 0;
  for (;;) {
    const chunk = await reader.read();
    if (chunk.done) return new URLSearchParams(new TextDecoder().decode(body.subarray(0, length)));
    if (length + chunk.value.length > body.length) {
      await reader.cancel();
      return null;
    }
    body.set(chunk.value, length);
    length += chunk.value.length;
  }
}

async function authorize(request: Request, env: AuthEnv): Promise<Response> {
  const url = new URL(request.url);
  if (url.pathname !== AUTHORIZE_PATH) return new Response(null, { status: 404 });
  if (!isOwnerCodeConfigured(env.OWNER_CODE)) return new Response(null, { status: 503 });

  const oauth = env.OAUTH_PROVIDER;
  if (request.method === "GET") {
    const auth = await oauth.parseAuthRequest(request);
    if (!isAllowedOAuthRedirect(auth.redirectUri)) return new Response(null, { status: 400 });
    if (!auth.codeChallenge || auth.codeChallengeMethod !== "S256") {
      return redirect(authorizationErrorRedirect(auth, "invalid_request", "S256 PKCE is required."));
    }
    if (auth.scope.some((scope) => scope !== OWNER_SCOPE && scope !== "offline_access")) {
      return redirect(authorizationErrorRedirect(auth, "invalid_scope"));
    }

    const { clientName, redirectHost } = await oauth.describeConsent(auth);
    const { handle, headers } = await oauth.beginConsent(auth);
    headers.set("Content-Type", "text/html; charset=utf-8");
    const html = `<!doctype html>
<html lang="zh-CN">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>连接个人 Bluesky MCP</title></head>
<body><main>
  <h1>连接个人 Bluesky MCP</h1>
  <p>应用 <strong>${escapeHtml(clientName)}</strong> 请求浏览你的 Bluesky 时间线，并用你的账号发布帖子。授权后将返回 <strong>${escapeHtml(redirectHost)}</strong>。</p>
  <form method="post" action="${AUTHORIZE_PATH}">
    <input type="hidden" name="handle" value="${escapeHtml(handle)}">
    <p><label for="owner_code">个人连接码</label>
    <input id="owner_code" name="owner_code" type="password" autocomplete="off" minlength="43" maxlength="43" required></p>
    <button name="decision" value="approve">授权连接</button>
    <button name="decision" value="deny" formnovalidate>取消</button>
  </form>
</main></body></html>`;
    return new Response(html, { headers: browserHeaders(headers) });
  }

  if (request.method !== "POST") return new Response(null, { status: 405, headers: { Allow: "GET, POST" } });
  if (request.headers.get("Origin") !== url.origin) return new Response(null, { status: 403 });

  const form = await readOwnerForm(request);
  const handle = form?.get("handle");
  const decision = form?.get("decision");
  if (!handle || !SECRET_PATTERN.test(handle) || (decision !== "approve" && decision !== "deny")) {
    return new Response(null, { status: 400, headers: browserHeaders() });
  }

  const submitted = form?.get("owner_code");
  if (decision === "deny" || !isOwnerCodeConfigured(submitted) || !matchesCode(env.OWNER_CODE, submitted)) {
    const denial = await oauth.denyConsent(request, handle, decision === "approve"
      ? { description: "The owner connection code is incorrect." }
      : undefined);
    return redirect(denial.redirectTo, denial.headers);
  }

  const approved = await oauth.approveConsent(request, handle);
  const scope = [OWNER_SCOPE];
  if (approved.request.scope.includes("offline_access")) scope.push("offline_access");
  const props: OwnerProps = { owner: true, grantKey: await grantKey(env.OWNER_CODE) };
  const completion = await oauth.completeAuthorization({
    request: approved.request,
    userId: OWNER_ID,
    scope,
    metadata: {},
    props,
  });
  return redirect(completion.redirectTo, approved.headers);
}

export function createOAuthProvider<Env extends OAuthEnv>(publicOrigin: string, apiHandler: McpHandler<Env>): OAuthProvider<Env> {
  return new OAuthProvider<Env>({
    apiRoute: MCP_PATH,
    apiHandler: {
      async fetch(request, env, context) {
        const auth = (context as typeof context & { auth: OAuthResourceAuth }).auth;
        if (auth?.userId !== OWNER_ID || !await isCurrentOwner(env, context.props)) {
          const challenge = `Bearer error="invalid_token", resource_metadata="${publicOrigin}${RESOURCE_METADATA_PATH}", scope="${OWNER_SCOPE}"`;
          return new Response(null, {
            status: 401,
            headers: { "Cache-Control": "no-store", "WWW-Authenticate": challenge },
          });
        }
        if (!auth.scope.includes(OWNER_SCOPE)) return insufficientScope(auth, [OWNER_SCOPE]);
        return apiHandler.fetch(request, env, context);
      },
    },
    defaultHandler: {
      async fetch(request, env) {
        try {
          return await authorize(request, env as Env & AuthEnv);
        } catch (error) {
          if (!(error instanceof AuthorizationError)) throw error;
          if (error.redirectTo) return redirect(error.redirectTo);
          return new Response("授权请求无效或已过期，请在客户端中重新连接。", {
            status: 400,
            headers: browserHeaders(new Headers({ "Content-Type": "text/plain; charset=utf-8" })),
          });
        }
      },
    },
    authorizeEndpoint: AUTHORIZE_PATH,
    tokenEndpoint: "/token",
    clientRegistrationEndpoint: "/register",
    clientIdMetadataDocumentEnabled: false,
    clientRegistrationTTL: undefined,
    refreshTokenTTL: 30 * 24 * 60 * 60,
    refreshTokenIdleTTL: 30 * 24 * 60 * 60,
    scopesSupported: [OWNER_SCOPE, "offline_access"],
    requiredScopes: [OWNER_SCOPE],
    resourceMetadata: { resource: publicOrigin + MCP_PATH, resource_name: "Personal Bluesky MCP" },
    clientRegistrationCallback({ clientMetadata }) {
      const callbacks = clientMetadata.redirect_uris;
      if (!Array.isArray(callbacks) || !callbacks.length || !callbacks.every((uri: unknown) =>
        typeof uri === "string" && isAllowedOAuthRedirect(uri))) {
        return { code: "invalid_redirect_uri", description: "Use a ChatGPT or Claude web OAuth callback." };
      }
    },
    async tokenExchangeCallback({ env, props, userId }) {
      if (userId !== OWNER_ID || !await isCurrentOwner(env, props)) {
        throw new OAuthError("invalid_grant", { description: "Reconnect with the current owner connection code." });
      }
    },
  });
}
