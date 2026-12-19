// An in-process oidc-provider on 127.0.0.1 (random port, plain http), for the OIDC tests only.
// It has a confidential client for the portal (RS256), a second client whose ID tokens are
// signed HS256, and an interaction stub that logs in the account set in `loginAs`.
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { generateKeyPairSync } from "node:crypto";
import Provider from "oidc-provider";

// A minimal in-memory adapter, so the provider has nothing to warn about.
const store = new Map<string, Record<string, unknown>>();
class MemoryAdapter {
  constructor(private name: string) {}
  private k = (id: string) => `${this.name}:${id}`;
  async upsert(id: string, payload: Record<string, unknown>) { store.set(this.k(id), payload); }
  async find(id: string) { return store.get(this.k(id)); }
  async findByUid(uid: string) { return [...store.entries()].find(([k, v]) => k.startsWith(`${this.name}:`) && v.uid === uid)?.[1]; }
  async findByUserCode(code: string) { return [...store.entries()].find(([k, v]) => k.startsWith(`${this.name}:`) && v.userCode === code)?.[1]; }
  async consume(id: string) { const v = store.get(this.k(id)); if (v) v.consumed = Math.floor(Date.now() / 1000); }
  async destroy(id: string) { store.delete(this.k(id)); }
  async revokeByGrantId(grantId: string) { for (const [k, v] of store) if (v.grantId === grantId) store.delete(k); }
}


export const REDIRECT_URI = "http://portal.test/signin/oidc/callback";
export const CLIENT_ID = "tabletop";
export const CLIENT_SECRET = "oidc-test-client-secret-0123456789";
export const HS_CLIENT_ID = "tabletop-hs";
export const ES_CLIENT_ID = "tabletop-es";

type Account = { sub: string; name: string; preferred_username: string; groups?: string[] };

export const ACCOUNTS: Record<string, Account> = {
  alice: { sub: "alice", name: "Alice Archer", preferred_username: "alice", groups: ["tabletop"] },
  dave: { sub: "dave", name: "Dave Dunn", preferred_username: "dave", groups: [] },
  erin: { sub: "erin", name: "Erin Ellis", preferred_username: "erin" },
  carol: { sub: "carol", name: "Carol Cole", preferred_username: "carol", groups: ["tabletop"] },
  bob: { sub: "bob", name: "Bob Brown", preferred_username: "bob" },
  admin: { sub: "admin", name: "Imposter", preferred_username: " Admin ", groups: ["tabletop"] },
  portal: { sub: "portal", name: "Imposter", preferred_username: "TABLETOP-portal", groups: ["tabletop"] },
  empty: { sub: "empty", name: "Nobody", preferred_username: "", groups: ["tabletop"] },
  nameless: { sub: "nameless", name: "No Username", preferred_username: undefined as unknown as string, groups: ["tabletop"] },
};

export interface OidcFixture {
  issuer: string;
  loginAs: string;
  // Plays the browser: follows the authorization url through the provider's login and consent
  // and returns the url the browser would be sent back to (the portal's callback, with the code).
  discoveryRequests(): number;
  browse(authorizationUrl: string): Promise<string>;
  stop(): Promise<void>;
}

export async function startOidcProvider(): Promise<OidcFixture> {
  const fx = { loginAs: "alice" } as { loginAs: string };
  let issuer = "";
  // The port is only known after listen(); the provider is built once it is bound.
  const server: Server = createServer();
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  issuer = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;

  const provider = new Provider(issuer, {
    clients: [
      {
        client_id: CLIENT_ID,
        client_secret: CLIENT_SECRET,
        redirect_uris: [REDIRECT_URI],
        response_types: ["code"],
        grant_types: ["authorization_code"],
        id_token_signed_response_alg: "RS256",
        token_endpoint_auth_method: "client_secret_basic",
      },
      {
        client_id: ES_CLIENT_ID,
        client_secret: CLIENT_SECRET,
        redirect_uris: [REDIRECT_URI],
        response_types: ["code"],
        grant_types: ["authorization_code"],
        id_token_signed_response_alg: "ES256",
        token_endpoint_auth_method: "client_secret_basic",
      },
      {
        client_id: HS_CLIENT_ID,
        client_secret: CLIENT_SECRET,
        redirect_uris: [REDIRECT_URI],
        response_types: ["code"],
        grant_types: ["authorization_code"],
        id_token_signed_response_alg: "HS256",
        token_endpoint_auth_method: "client_secret_basic",
      },
    ],
    claims: { openid: ["sub"], profile: ["name", "preferred_username", "groups"], email: [] },
    scopes: ["openid", "profile", "email"],
    pkce: { required: () => true },
    interactions: { url: (_ctx, interaction) => `/interaction/${interaction.uid}` },
    adapter: MemoryAdapter as never,
    jwks: {
      keys: [
        { ...generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ format: "jwk" }), alg: "RS256", use: "sig", kid: "rs" },
        { ...generateKeyPairSync("ec", { namedCurve: "P-256" }).privateKey.export({ format: "jwk" }), alg: "ES256", use: "sig", kid: "es" },
      ],
    },
    features: { devInteractions: { enabled: false } },
    conformIdTokenClaims: false,
    enabledJWA: { idTokenSigningAlgValues: ["RS256", "ES256", "HS256"] },
    renderError: async (ctx, out) => { ctx.type = "text/plain"; ctx.body = `${out.error}: ${out.error_description ?? ""}`; },
    ttl: Object.fromEntries(["AccessToken", "AuthorizationCode", "IdToken", "Interaction", "Session", "Grant"].map((n) => [n, 300])),
    cookies: { keys: ["oidc-test-cookie-key-0123456789"] },
    findAccount: async (_ctx, id) => {
      const a = ACCOUNTS[id];
      return a && { accountId: id, claims: async () => ({ ...a }) };
    },
  });

  // The stub: whatever interaction is asked for is answered by logging in `loginAs` and granting
  // every scope.
  let discoveries = 0;
  provider.use(async (ctx, next) => {
    if (ctx.path.includes(".well-known")) discoveries++;
    const m = /^\/interaction\/([^/]+)$/.exec(ctx.path);
    if (!m) return next();
    const details = await provider.interactionDetails(ctx.req, ctx.res);
    const result: Record<string, unknown> = { login: { accountId: fx.loginAs } };
    if (details.prompt.name === "consent" || details.prompt.name === "login") {
      const grant = new provider.Grant({ accountId: fx.loginAs, clientId: details.params.client_id as string });
      grant.addOIDCScope("openid profile email");
      result.consent = { grantId: await grant.save() };
    }
    await provider.interactionFinished(ctx.req, ctx.res, result, { mergeWithLastSubmission: false });
  });

  server.on("request", provider.callback());

  const browse = async (start: string): Promise<string> => {
    const jar = new Map<string, string>();
    let url = start;
    for (let hops = 0; hops < 12; hops++) {
      if (url.startsWith(REDIRECT_URI)) return url;
      const res = await fetch(url, {
        redirect: "manual",
        headers: { cookie: [...jar].map(([k, v]) => `${k}=${v}`).join("; ") },
      });
      for (const c of res.headers.getSetCookie()) {
        const [pair] = c.split(";");
        const i = pair!.indexOf("=");
        jar.set(pair!.slice(0, i), pair!.slice(i + 1));
      }
      const loc = res.headers.get("location");
      if (!loc) throw new Error(`the provider answered ${res.status}: ${await res.text()}`);
      url = new URL(loc, url).toString();
    }
    throw new Error("too many redirects");
  };

  return {
    issuer,
    get loginAs() { return fx.loginAs; },
    set loginAs(v: string) { fx.loginAs = v; },
    discoveryRequests: () => discoveries,
    browse,
    stop: () => new Promise<void>((r) => { server.closeAllConnections(); server.close(() => r()); }),
  };
}
