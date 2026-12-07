export interface BlueskyEnv {
  BLUESKY_IDENTIFIER?: string;
  BLUESKY_APP_PASSWORD?: string;
  BLUESKY_DID?: string;
  BLUESKY_PDS?: string;
}

type JsonObject = Record<string, unknown>;
type Query = Record<string, string | number | undefined>;

const ENTRYWAY = "https://bsky.social";
const APP_VIEW = "did:web:api.bsky.app#bsky_appview";
const POST_COLLECTION = "app.bsky.feed.post";
const UTF8 = new TextEncoder();

export class BlueskyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BlueskyError";
  }
}

class XrpcError extends BlueskyError {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

interface Session {
  did: string;
  pds: string;
  accessJwt: string;
  refreshJwt: string;
  expiresAt: number;
}

// Keep only completed session data across requests. Worker fetch promises are request-scoped.
let sessionCache: { key: string; fetcher: typeof fetch; session: Session } | undefined;
const defaultFetch: typeof fetch = (input, init) => fetch(input, init);

function object(value: unknown): JsonObject {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as JsonObject
    : {};
}

function string(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function array(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function optionalText(value: unknown, label: string, max: number): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || !value.trim() || value.length > max) {
    throw new BlueskyError(`${label} must be a non-empty string of at most ${max} characters.`);
  }
  return value;
}

function integer(value: unknown, label: string, fallback: number, min: number, max: number): number {
  if (value === undefined) return fallback;
  if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) {
    throw new BlueskyError(`${label} must be an integer between ${min} and ${max}.`);
  }
  return value;
}

function pagination(args: JsonObject): Query {
  return {
    limit: integer(args.limit, "limit", 10, 1, 30),
    cursor: optionalText(args.cursor, "cursor", 2048),
  };
}

function isDid(value: string): boolean {
  return value.length <= 2048 && /^did:(?:plc:[a-z2-7]{24}|web:[A-Za-z0-9._:%-]+)$/.test(value);
}

function actorId(value: string): string {
  const actor = value.trim().replace(/^@/, "");
  const handle = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/i;
  if (isDid(actor)) return actor;
  if (actor.length <= 253 && handle.test(actor)) return actor.toLowerCase();
  throw new BlueskyError("Enter a Bluesky handle or DID.");
}

function httpsOrigin(value: string): string | undefined {
  try {
    const url = new URL(value);
    if (url.protocol === "https:" && !url.username && !url.password &&
        url.pathname === "/" && !url.search && !url.hash) {
      return url.origin;
    }
  } catch {
    return undefined;
  }
}

function postReference(value: unknown): { actor: string; key: string } {
  const reference = optionalText(value, "post reference", 4096)?.trim() ?? "";
  const atUri = /^at:\/\/([^/]+)\/app\.bsky\.feed\.post\/([^/]+)$/.exec(reference);
  let actor = atUri?.[1];
  let key = atUri?.[2];
  if (!atUri) {
    try {
      const url = new URL(reference);
      if (url.origin === "https://bsky.app" && !url.username && !url.password) {
        const path = /^\/profile\/([^/]+)\/post\/([^/]+)\/?$/.exec(url.pathname);
        if (path) {
          actor = decodeURIComponent(path[1]);
          key = decodeURIComponent(path[2]);
        }
      }
    } catch {
      throw new BlueskyError("Use a bsky.app post URL or an AT URI for a Bluesky post.");
    }
  }
  if (!actor || !key || !/^[a-zA-Z0-9._:~-]{1,512}$/.test(key) || key === "." || key === "..") {
    throw new BlueskyError("Use a bsky.app post URL or an AT URI for a Bluesky post.");
  }
  return { actor: actorId(actor), key };
}

function postUrl(uri: string | undefined): string | undefined {
  const parts = /^at:\/\/([^/]+)\/app\.bsky\.feed\.post\/([^/]+)$/.exec(uri ?? "");
  return parts && isDid(parts[1])
    ? `https://bsky.app/profile/${encodeURI(parts[1])}/post/${encodeURIComponent(parts[2])}`
    : undefined;
}

function userView(value: unknown) {
  const user = object(value);
  const did = string(user.did);
  return {
    did,
    handle: string(user.handle),
    displayName: string(user.displayName),
    url: did && isDid(did) ? `https://bsky.app/profile/${encodeURI(did)}` : undefined,
  };
}

function embedView(value: unknown): JsonObject | undefined {
  const embed = object(value);
  const external = object(embed.external);
  const record = object(embed.record);
  const quote = Object.keys(record).length ? {
    uri: string(record.uri),
    url: postUrl(string(record.uri)),
    author: record.author ? userView(record.author) : undefined,
    text: string(object(record.value).text),
  } : undefined;
  const images = array(embed.images).slice(0, 4).map(image => ({
    url: string(object(image).fullsize),
    alt: string(object(image).alt),
  }));
  if (embed.media) return { quote, media: embedView(embed.media) };
  if (images.length) return { images };
  if (external.uri) return { external: {
    url: string(external.uri),
    title: string(external.title),
    description: string(external.description),
  } };
  if (embed.playlist) return { video: { alt: string(embed.alt), thumbnail: string(embed.thumbnail) } };
  return quote ? { quote } : undefined;
}

function postView(value: unknown) {
  const post = object(value);
  const record = object(post.record);
  const uri = string(post.uri);
  return {
    uri,
    url: postUrl(uri),
    author: userView(post.author),
    text: string(record.text),
    createdAt: string(record.createdAt),
    replyTo: postUrl(string(object(object(record.reply).parent).uri)),
    replyCount: post.replyCount,
    repostCount: post.repostCount,
    likeCount: post.likeCount,
    quoteCount: post.quoteCount,
    embed: embedView(post.embed),
  };
}

function feedPage(result: JsonObject) {
  return {
    cursor: string(result.cursor),
    posts: array(result.feed).map(item => {
      const { post, reason } = object(item);
      const reasonData = object(reason);
      return {
        ...postView(post),
        repostedBy: reasonData.by ? userView(reasonData.by) : undefined,
        pinned: reasonData.$type === "app.bsky.feed.defs#reasonPin" || undefined,
      };
    }),
  };
}

function threadNode(value: unknown, depth: number, budget: { remaining: number }): JsonObject {
  budget.remaining--;
  const node = object(value);
  if (!node.post) {
    return {
      uri: string(node.uri),
      state: node.blocked ? "blocked" : "unavailable",
    };
  }

  const replies = array(node.replies);
  const children: JsonObject[] = [];
  if (depth > 0) {
    for (const reply of replies) {
      if (budget.remaining === 0) break;
      children.push(threadNode(reply, depth - 1, budget));
    }
  }
  return {
    post: postView(node.post),
    replies: children,
    repliesTruncated: replies.length > children.length || undefined,
  };
}

function postLanguages(value: unknown): string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length < 1 || value.length > 3 ||
      !value.every(lang => typeof lang === "string" && lang.length <= 64)) {
    throw new BlueskyError("langs must contain one to three BCP 47 language tags, such as en or zh-CN.");
  }
  try {
    return Intl.getCanonicalLocales(value as string[]);
  } catch {
    throw new BlueskyError("langs must contain valid BCP 47 language tags, such as en or zh-CN.");
  }
}

function linkFacets(text: string) {
  return [...text.matchAll(/(?:^|[\s(\[{:"“‘（【：《「『])((?:https?:\/\/)[^\s<>"”“。，！？；、）》」』]+)/giu)].flatMap(match => {
    let displayed = match[1].replace(/[.,!?;:'’。！？，；、]+$/u, "");
    // Preserve balanced parentheses and brackets that belong to the URL.
    for (const [open, close] of [["(", ")"], ["[", "]"], ["{", "}"]]) {
      const opened = [...displayed].filter(char => char === open).length;
      const closed = [...displayed].filter(char => char === close).length;
      let excess = closed - opened;
      while (excess > 0 && displayed.endsWith(close)) {
        displayed = displayed.slice(0, -1);
        excess--;
      }
    }

    let link: URL;
    try {
      link = new URL(displayed);
    } catch {
      return [];
    }
    if (link.username || link.password || link.href.length > 8192) return [];
    const start = (match.index ?? 0) + match[0].length - match[1].length;
    return [{
      index: {
        byteStart: UTF8.encode(text.slice(0, start)).length,
        byteEnd: UTF8.encode(text.slice(0, start + displayed.length)).length,
      },
      features: [{ $type: "app.bsky.richtext.facet#link", uri: link.href }],
    }];
  });
}

function expiration(token: string): number {
  try {
    const payload = token.split(".")[1].replace(/-/g, "+").replace(/_/g, "/");
    const exp = object(JSON.parse(atob(payload))).exp;
    if (typeof exp === "number" && Number.isFinite(exp)) return exp * 1000;
  } catch {
    return 0;
  }
  return 0;
}

function errorMessage(method: string, status: number, code: string): string {
  if (status === 429) return "Bluesky rate-limited this request. Try again later.";
  if (method === "com.atproto.repo.createRecord") {
    if (status >= 500) return "Bluesky did not confirm publication. Check your profile before trying again.";
    if (status === 401 || status === 403) return "Bluesky did not authorize publication.";
    return "Bluesky rejected the post. Check the text, languages and reply target.";
  }
  if (status >= 500) return "Bluesky is temporarily unavailable.";
  if (method === "com.atproto.server.createSession") {
    return "Bluesky sign-in failed. Check the configured account, app password and PDS.";
  }
  if (status === 401 || status === 403) return "Bluesky did not authorize the request.";
  if (status === 404 || ["NotFound", "RecordNotFound", "HandleNotFound"].includes(code)) {
    return "The requested Bluesky post or account could not be found.";
  }
  return "Bluesky rejected the request. Check the tool inputs.";
}

export class BlueskyClient {
  private readonly env: BlueskyEnv;
  private readonly fetcher: typeof fetch;

  constructor(env: BlueskyEnv, fetcher = defaultFetch) {
    this.env = env;
    this.fetcher = fetcher;
  }

  async getProfile(args: JsonObject = {}) {
    const input = optionalText(args.actor, "actor", 2048);
    const actor = input ? actorId(input) : (await this.session()).did;
    const result = await this.call("app.bsky.actor.getProfile", { actor });
    return {
      ...userView(result),
      description: string(result.description),
      followersCount: result.followersCount,
      followsCount: result.followsCount,
      postsCount: result.postsCount,
      createdAt: string(result.createdAt),
    };
  }

  async getTimeline(args: JsonObject = {}) {
    return feedPage(await this.call("app.bsky.feed.getTimeline", {
      ...pagination(args),
      algorithm: "reverse-chronological",
    }));
  }

  async getAuthorFeed(args: JsonObject = {}) {
    const page = pagination(args);
    const input = optionalText(args.actor, "actor", 2048);
    const actor = input ? actorId(input) : (await this.session()).did;
    return feedPage(await this.call("app.bsky.feed.getAuthorFeed", { ...page, actor }));
  }

  async searchPosts(args: JsonObject) {
    const q = optionalText(args.query, "query", 1024)?.trim();
    if (!q) throw new BlueskyError("Enter a search query.");
    const sort = args.sort ?? "latest";
    if (sort !== "latest" && sort !== "top") throw new BlueskyError("sort must be latest or top.");
    const result = await this.call("app.bsky.feed.searchPosts", { ...pagination(args), q, sort });
    return {
      cursor: string(result.cursor),
      posts: array(result.posts).map(postView),
    };
  }

  async getPostThread(args: JsonObject) {
    const depth = integer(args.depth, "depth", 2, 0, 6);
    const ref = postReference(args.post);
    const uri = await this.resolvePostUri(ref);
    const result = await this.call("app.bsky.feed.getPostThread", { uri, depth, parentHeight: 6 });
    const thread = object(result.thread);
    const parents: JsonObject[] = [];
    let current = object(thread.parent);
    while ((current.post || current.uri) && parents.length < 6) {
      parents.push(threadNode(current, 0, { remaining: 1 }));
      current = object(current.parent);
    }
    return {
      ...threadNode(thread, depth, { remaining: 40 }),
      parents: parents.reverse(),
    };
  }

  async createPost(args: JsonObject) {
    const { text } = args;
    if (typeof text !== "string" || !text.trim() || /[\uD800-\uDFFF]/u.test(text) ||
        UTF8.encode(text).length > 3000 ||
        [...new Intl.Segmenter(undefined, { granularity: "grapheme" }).segment(text)].length > 300) {
      throw new BlueskyError("Post text must contain 1 to 300 graphemes and fit within 3000 UTF-8 bytes.");
    }
    const langs = postLanguages(args.langs);
    const replyTo = args.replyTo === undefined ? undefined : postReference(args.replyTo);
    const session = await this.session();
    const reply = replyTo ? await this.replyReferences(await this.resolvePostUri(replyTo)) : undefined;
    const facets = linkFacets(text);
    const record = {
      $type: POST_COLLECTION,
      text,
      createdAt: new Date().toISOString(),
      langs,
      facets: facets.length ? facets : undefined,
      reply,
    };
    const result = await this.call("com.atproto.repo.createRecord", {}, {
      repo: session.did,
      collection: POST_COLLECTION,
      record,
    });
    const uri = string(result.uri);
    const cid = string(result.cid);
    if (!uri?.startsWith(`at://${session.did}/${POST_COLLECTION}/`) || !cid) {
      throw new BlueskyError("Bluesky returned an incomplete publication receipt. Check your profile before trying again.");
    }
    return { uri, cid, url: postUrl(uri), text };
  }

  private async resolvePostUri({ actor, key }: { actor: string; key: string }): Promise<string> {
    let did = actor;
    if (!isDid(did)) {
      const result = await this.call("com.atproto.identity.resolveHandle", { handle: actor });
      did = string(result.did) ?? "";
      if (!isDid(did)) throw new BlueskyError("The Bluesky handle could not be resolved.");
    }
    return `at://${did}/${POST_COLLECTION}/${key}`;
  }

  private async replyReferences(uri: string) {
    const result = await this.call("app.bsky.feed.getPostThread", { uri, depth: 0, parentHeight: 0 });
    const post = object(object(result.thread).post);
    const cid = string(post.cid);
    if (!cid || post.uri !== uri) throw new BlueskyError("The reply target is unavailable.");
    const parent = { uri, cid };
    const existingReply = object(post.record).reply;
    const root = object(object(existingReply).root);
    const rootUri = string(root.uri);
    const rootCid = string(root.cid);
    if (existingReply && (!rootUri || !rootCid)) throw new BlueskyError("The reply thread root is unavailable.");
    return { parent, root: rootUri && rootCid ? { uri: rootUri, cid: rootCid } : parent };
  }

  private async call(method: string, query: Query, body?: JsonObject): Promise<JsonObject> {
    const session = await this.session();
    try {
      return await this.xrpc(session.pds, method, query, body, session.accessJwt);
    } catch (error) {
      if (!(error instanceof XrpcError && error.code === "ExpiredToken")) throw error;
      if (sessionCache?.session === session) session.expiresAt = 0;
      const replacement = await this.session();
      return this.xrpc(replacement.pds, method, query, body, replacement.accessJwt);
    }
  }

  private async session(): Promise<Session> {
    const identifier = this.env.BLUESKY_IDENTIFIER?.trim();
    const password = this.env.BLUESKY_APP_PASSWORD?.trim();
    if (!identifier || !password) throw new BlueskyError("The Bluesky account has not been configured.");
    const configuredPds = this.env.BLUESKY_PDS?.trim() || ENTRYWAY;
    const loginUrl = httpsOrigin(configuredPds);
    if (!loginUrl) throw new BlueskyError("BLUESKY_PDS must be an HTTPS origin.");
    const expectedDid = this.env.BLUESKY_DID?.trim() || (isDid(identifier) ? identifier : undefined);
    if (expectedDid && !isDid(expectedDid)) throw new BlueskyError("BLUESKY_DID is invalid.");
    const credentials = JSON.stringify([identifier, password, loginUrl, expectedDid]);
    const fingerprint = await crypto.subtle.digest("SHA-256", UTF8.encode(credentials));
    const key = new Uint8Array(fingerprint).join(".");
    const cached = sessionCache?.key === key && sessionCache.fetcher === this.fetcher ? sessionCache.session : undefined;
    if (cached && cached.expiresAt > Date.now() + 15_000) return cached;

    let result: JsonObject | undefined;
    if (cached) {
      try {
        result = await this.xrpc(cached.pds, "com.atproto.server.refreshSession", {}, undefined, cached.refreshJwt);
      } catch (error) {
        if (!(error instanceof XrpcError && [400, 401].includes(error.status))) throw error;
        const updated = sessionCache?.key === key && sessionCache.fetcher === this.fetcher
          ? sessionCache.session : undefined;
        if (updated && updated !== cached && updated.expiresAt > Date.now()) return updated;
      }
    }
    result ??= await this.xrpc(loginUrl, "com.atproto.server.createSession", {}, { identifier, password });
    const did = string(result.did);
    const accessJwt = string(result.accessJwt);
    const refreshJwt = string(result.refreshJwt);
    if (!did || !isDid(did) || !accessJwt || !refreshJwt || result.active === false ||
        (expectedDid && did !== expectedDid) || (cached && cached.did !== did)) {
      throw new BlueskyError("Bluesky returned an inactive or unexpected account.");
    }

    let pds = cached?.pds ?? loginUrl;
    if (loginUrl === ENTRYWAY) {
      const endpoint = array(object(result.didDoc).service).map(object)
        .find(service => service.id === "#atproto_pds" || service.id === `${did}#atproto_pds`)?.serviceEndpoint;
      if (typeof endpoint === "string") {
        const discovered = httpsOrigin(endpoint);
        if (!discovered || (discovered !== ENTRYWAY && !/^https:\/\/[a-z0-9.-]+\.host\.bsky\.network$/.test(discovered))) {
          throw new BlueskyError("Configure BLUESKY_PDS explicitly to use this account's PDS.");
        }
        pds = discovered;
      }
    }
    const session = { did, pds, accessJwt, refreshJwt, expiresAt: expiration(accessJwt) };
    sessionCache = { key, fetcher: this.fetcher, session };
    return session;
  }

  private async xrpc(origin: string, method: string, query: Query, body?: JsonObject, token?: string) {
    const url = new URL(`/xrpc/${method}`, origin);
    for (const [key, value] of Object.entries(query)) {
      if (value !== undefined) url.searchParams.set(key, String(value));
    }
    const headers = new Headers({ Accept: "application/json" });
    if (token) headers.set("Authorization", `Bearer ${token}`);
    if (body) headers.set("Content-Type", "application/json");
    if (method.startsWith("app.bsky.")) headers.set("atproto-proxy", APP_VIEW);
    const publish = method === "com.atproto.repo.createRecord";
    let response: Response;
    try {
      response = await this.fetcher(url, {
        method: body || method === "com.atproto.server.refreshSession" ? "POST" : "GET",
        headers,
        body: body ? JSON.stringify(body) : undefined,
        redirect: "error",
        signal: AbortSignal.timeout(15_000),
      });
    } catch {
      throw new BlueskyError(publish
        ? "Bluesky did not confirm publication. Check your profile before trying again."
        : "Could not reach Bluesky. Try again later.");
    }
    let result: JsonObject;
    try {
      result = object(await response.json());
    } catch {
      result = {};
    }
    if (!response.ok) {
      const code = string(result.error) ?? "";
      throw new XrpcError(response.status, code, errorMessage(method, response.status, code));
    }
    if (Object.keys(result).length === 0) {
      throw new BlueskyError(publish
        ? "Bluesky returned an incomplete publication receipt. Check your profile before trying again."
        : "Bluesky returned an invalid response.");
    }
    return result;
  }
}
