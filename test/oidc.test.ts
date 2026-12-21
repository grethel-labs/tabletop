// OIDC sign-in against an in-process oidc-provider; the Directory is a stub.
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import type { Config, OidcConfig } from "../src/config.ts";
import { LdapUnavailable } from "../src/auth/ldap.ts";
import { admitOidc, oidcFinish, oidcStart, oidcWarnings, OidcRefused, OidcUnavailable, type OidcClaims, type OidcOptions } from "../src/auth/oidc.ts";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { CLIENT_ID, CLIENT_SECRET, ES_CLIENT_ID, HS_CLIENT_ID, REDIRECT_URI, startOidcProvider, type OidcFixture } from "./fixtures/oidc-provider.ts";

const INSECURE = { insecure: true };
const LDAP = { url: "ldaps://x", ca: "", bindDn: "", bindPassword: "", userBase: "", groupBase: "" };
const cfgOf = (over: Partial<Config> = {}): Config => ({ group: "tabletop", adminGroups: [], publicUrl: "http://portal.test", ...over }) as Config;

describe("OIDC", () => {
  let fx: OidcFixture;
  let oidc: OidcConfig;

  before(async () => {
    fx = await startOidcProvider();
    oidc = { issuer: fx.issuer, clientId: CLIENT_ID, clientSecret: CLIENT_SECRET };
  });
  after(async () => {
    await fx?.stop();
  });

  const signIn = async (as: string, cfg: OidcConfig = oidc, tweak?: (saved: Awaited<ReturnType<typeof oidcStart>>) => void, o = INSECURE as OidcOptions) => {
    fx.loginAs = as;
    const started = await oidcStart(cfg, REDIRECT_URI, INSECURE);
    const callback = await fx.browse(started.url);
    tweak?.(started);
    return oidcFinish(cfg, callback, started, o);
  };

  test("oidcStart: PKCE S256, scopes, state, nonce and the redirect uri", async () => {
    const s = await oidcStart(oidc, REDIRECT_URI, INSECURE);
    const u = new URL(s.url);
    assert.equal(u.origin + u.pathname.slice(0, 5), new URL(fx.issuer).origin + "/auth");
    assert.equal(u.searchParams.get("code_challenge_method"), "S256");
    assert.ok(u.searchParams.get("code_challenge"));
    assert.equal(u.searchParams.get("scope"), "openid profile email");
    assert.ok(u.search.includes("scope=openid+profile+email") || u.search.includes("scope=openid%20profile%20email"));
    assert.equal(u.searchParams.get("redirect_uri"), REDIRECT_URI);
    assert.equal(u.searchParams.get("response_type"), "code");
    assert.equal(u.searchParams.get("state"), s.state);
    assert.equal(u.searchParams.get("nonce"), s.nonce);
    assert.notEqual(s.verifier, "");
    assert.ok(!s.url.includes(s.verifier));
  });

  test("oidcFinish: alice's claims, with her groups", async () => {
    assert.deepEqual(await signIn("alice"), { uid: "alice", name: "Alice Archer", groups: ["tabletop"] });
  });

  test("oidcFinish: a token without a groups claim has no groups", async () => {
    const c = await signIn("erin");
    assert.deepEqual(c, { uid: "erin", name: "Erin Ellis" });
    assert.equal("groups" in c, false);
  });

  test("oidcFinish refuses a wrong state", async () => {
    await assert.rejects(signIn("alice", oidc, (s) => { s.state = "not-the-state"; }), OidcRefused);
  });

  test("oidcFinish refuses a wrong nonce", async () => {
    await assert.rejects(signIn("alice", oidc, (s) => { s.nonce = "not-the-nonce"; }), OidcRefused);
  });

  test("oidcFinish refuses a wrong PKCE verifier", async () => {
    await assert.rejects(signIn("alice", oidc, (s) => { s.verifier = "x".repeat(43); }), OidcRefused);
  });

  test("oidcFinish refuses a token signed HS256", async () => {
    await assert.rejects(signIn("alice", { ...oidc, clientId: HS_CLIENT_ID }), OidcRefused);
  });

  test("oidcFinish refuses a callback with an error, and one without a code", async () => {
    const started = await oidcStart(oidc, REDIRECT_URI, INSECURE);
    await assert.rejects(oidcFinish(oidc, `${REDIRECT_URI}?error=access_denied&state=${started.state}`, started, INSECURE), OidcRefused);
    await assert.rejects(oidcFinish(oidc, `${REDIRECT_URI}?state=${started.state}`, started, INSECURE), OidcRefused);
  });

  test("oidcFinish refuses a wrong client secret", async () => {
    await assert.rejects(signIn("alice", { ...oidc, clientSecret: "wrong-secret-wrong-secret" }), OidcRefused);
  });

  test("oidcFinish refuses a missing or empty preferred_username", async () => {
    await assert.rejects(signIn("empty"), OidcRefused);
    await assert.rejects(signIn("nameless"), OidcRefused);
  });

  test("oidcStart over http is refused unless the test option is set", async () => {
    await assert.rejects(oidcStart(oidc, REDIRECT_URI), (e) => e instanceof OidcUnavailable && /OAUTH_HTTP_REQUEST_FORBIDDEN/.test(e.message));
  });

  test("a token signed ES256 signs in", async () => {
    assert.deepEqual(await signIn("alice", { ...oidc, clientId: ES_CLIENT_ID }), { uid: "alice", name: "Alice Archer", groups: ["tabletop"] });
  });

  // Alters the signature of the ID token in the token endpoint's answer.
  const tamper = (): typeof fetch => async (input, init) => {
    const res = await fetch(input, init);
    if (!String((input as Request).url ?? input).endsWith("/token")) return res;
    const body = (await res.json()) as { id_token: string };
    const [h, p, sig] = body.id_token.split(".");
    body.id_token = [h, p, (sig![0] === "A" ? "B" : "A") + sig!.slice(1)].join(".");
    return new Response(JSON.stringify(body), { status: res.status, headers: res.headers });
  };

  test("oidcFinish refuses an ID token with a tampered signature (RS256 and ES256)", async () => {
    await assert.rejects(signIn("alice", oidc, undefined, { ...INSECURE, fetch: tamper() }), OidcRefused);
    await assert.rejects(signIn("alice", { ...oidc, clientId: ES_CLIENT_ID }, undefined, { ...INSECURE, fetch: tamper() }), OidcRefused);
    // The same flow untouched works, so the refusal above is the signature.
    assert.equal((await signIn("alice")).uid, "alice");
  });

  test("a provider that cannot be reached is OidcUnavailable, in both calls", async () => {
    const dead = createServer();
    await new Promise<void>((r) => dead.listen(0, "127.0.0.1", r));
    const issuer = `http://127.0.0.1:${(dead.address() as AddressInfo).port}/`;
    await new Promise<void>((r) => dead.close(() => r()));
    const cfg = { ...oidc, issuer };
    const saved = { state: "s", verifier: "v".repeat(43), nonce: "n" };
    await assert.rejects(oidcStart(cfg, REDIRECT_URI, INSECURE), OidcUnavailable);
    await assert.rejects(oidcFinish(cfg, `${REDIRECT_URI}?code=c&state=s`, saved, INSECURE), OidcUnavailable);
  });

  test("a provider whose metadata names another issuer is OidcUnavailable, without the body in the message", async () => {
    const liar = createServer((_req, res) => {
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ issuer: "http://elsewhere.test/", authorization_endpoint: "http://elsewhere.test/auth", token_endpoint: "http://elsewhere.test/token", secret_marker: "LEAKME" }));
    });
    await new Promise<void>((r) => liar.listen(0, "127.0.0.1", r));
    try {
      const cfg = { ...oidc, issuer: `http://127.0.0.1:${(liar.address() as AddressInfo).port}/` };
      await assert.rejects(oidcStart(cfg, REDIRECT_URI, INSECURE), (e) => e instanceof OidcUnavailable && !/LEAKME|elsewhere/.test(e.message));
    } finally {
      liar.closeAllConnections();
      await new Promise<void>((r) => liar.close(() => r()));
    }
  });

  test("a refusal's message has the library's code and no secret", async () => {
    await assert.rejects(signIn("alice", { ...oidc, clientId: HS_CLIENT_ID }), (e) => e instanceof OidcRefused && /OAUTH_/.test(e.message) && !e.message.includes(CLIENT_SECRET));
  });

  test("discovery is cached per issuer: a second call makes no discovery request", async () => {
    await oidcStart(oidc, REDIRECT_URI, INSECURE);
    const seen = fx.discoveryRequests();
    await oidcStart(oidc, REDIRECT_URI, INSECURE);
    assert.equal(fx.discoveryRequests(), seen);
  });

  test("the callback cannot be replayed", async () => {
    fx.loginAs = "alice";
    const started = await oidcStart(oidc, REDIRECT_URI, INSECURE);
    const callback = await fx.browse(started.url);
    await oidcFinish(oidc, callback, started, INSECURE);
    await assert.rejects(oidcFinish(oidc, callback, started, INSECURE), OidcRefused);
  });
});

describe("admitOidc without LDAP", () => {
  const claims = (uid: string, groups?: string[]): OidcClaims => ({ uid, name: uid.toUpperCase(), ...(groups && { groups }) });

  test("alice, whose groups contain the group, is admitted", async () => {
    assert.deepEqual(await admitOidc(cfgOf(), claims("alice", ["tabletop"])), { uid: "alice", name: "ALICE", admin: false });
  });
  test("dave, with other groups, and erin, with no groups claim, are refused", async () => {
    assert.equal(await admitOidc(cfgOf(), claims("dave", [])), null);
    assert.equal(await admitOidc(cfgOf(), claims("erin")), null);
  });
  test("the group name must match exactly", async () => {
    assert.equal(await admitOidc(cfgOf(), claims("alice", ["Tabletop", "tabletop2"])), null);
  });
  test("a token whose groups hold an admin group is an admin, in the players' group or not", async () => {
    const cfg = cfgOf({ adminGroups: ["fleet-admins", "ops"] });
    assert.deepEqual(await admitOidc(cfg, claims("carol", ["ops"])), { uid: "carol", name: "CAROL", admin: true });
    assert.deepEqual(await admitOidc(cfg, claims("bob", ["tabletop", "fleet-admins"])), { uid: "bob", name: "BOB", admin: true });
    assert.deepEqual(await admitOidc(cfg, claims("alice", ["tabletop"])), { uid: "alice", name: "ALICE", admin: false });
    assert.equal(await admitOidc(cfg, claims("dave", ["Fleet-Admins"])), null, "the group name must match exactly");
  });
  test("without admin groups an admin group in the token admits nobody", async () => {
    assert.equal(await admitOidc(cfgOf(), claims("carol", ["opstend-admins"])), null);
  });
  test("one warning line says a provider without a groups claim admits nobody", () => {
    const w = oidcWarnings(cfgOf());
    assert.equal(w.length, 1);
    assert.match(w[0]!, /groups/);
    assert.match(w[0]!, /nobody/);
  });
});

describe("admitOidc with LDAP", () => {
  const claims = (uid: string, groups?: string[]): OidcClaims => ({ uid, name: uid, ...(groups && { groups }) });
  const calls: unknown[][] = [];
  const members = new Set(["bob"]);
  const admins = new Set(["carol"]);
  const deps = {
    access: async (_l: unknown, access: { group: string; adminGroups: readonly string[] }, uid: string) => {
      calls.push([access.group, [...access.adminGroups], uid]);
      return { member: members.has(uid), admin: admins.has(uid) };
    },
  };
  const cfg = () => cfgOf({ ldap: LDAP, adminGroups: ["fleet-admins"] });

  test("dave is refused although his token says groups tabletop", async () => {
    assert.equal(await admitOidc(cfg(), claims("dave", ["tabletop"]), deps), null);
  });
  test("bob is admitted although his token has no groups claim", async () => {
    assert.deepEqual(await admitOidc(cfg(), claims("bob"), deps), { uid: "bob", name: "bob", admin: false });
  });
  test("the Directory is asked with the configured groups and the uid", async () => {
    calls.length = 0;
    await admitOidc(cfg(), claims("bob"), deps);
    assert.deepEqual(calls, [["tabletop", ["fleet-admins"], "bob"]]);
  });
  test("the Directory, not the token, makes an admin: carol is, dave with the group in his token is not", async () => {
    assert.deepEqual(await admitOidc(cfg(), claims("carol"), deps), { uid: "carol", name: "carol", admin: true });
    assert.equal(await admitOidc(cfg(), claims("dave", ["fleet-admins", "tabletop"]), deps), null);
  });
  test("a directory that cannot be reached propagates LdapUnavailable", async () => {
    const down = { access: async () => { throw new LdapUnavailable("down"); } };
    await assert.rejects(admitOidc(cfg(), claims("bob"), down), LdapUnavailable);
  });
  test("with LDAP there is no warning", () => {
    assert.deepEqual(oidcWarnings(cfg()), []);
  });
});

describe("admitOidc and reserved uids (R25)", () => {
  const throwing = { access: async () => { throw new Error("the Directory must not be asked"); } };
  for (const uid of ["admin", "Admin", " ADMIN ", "tabletop-portal", "TABLETOP-Portal "]) {
    test(`${JSON.stringify(uid)} is refused before any directory call, with and without LDAP`, async () => {
      const c: OidcClaims = { uid, name: "x", groups: ["tabletop", "fleet-admins"] };
      assert.equal(await admitOidc(cfgOf({ ldap: LDAP, adminGroups: ["fleet-admins"] }), c, throwing), null);
      assert.equal(await admitOidc(cfgOf({ adminGroups: ["fleet-admins"] }), c, throwing), null);
    });
  }
  test("a token uid that differs from the Directory's uid in case is refused", async () => {
    const exact = { access: async (_l: unknown, _a: unknown, uid: string) => ({ member: uid === "bob", admin: false }) };
    assert.equal(await admitOidc(cfgOf({ ldap: LDAP }), { uid: "Bob", name: "x" }, exact), null);
    assert.equal(await admitOidc(cfgOf({ ldap: LDAP }), { uid: " bob", name: "x" }, exact), null);
    assert.equal((await admitOidc(cfgOf({ ldap: LDAP }), { uid: "bob", name: "x" }, exact))?.uid, "bob");
  });

  test("an empty uid is refused", async () => {
    assert.equal(await admitOidc(cfgOf({ ldap: LDAP }), { uid: " ", name: "x" }, throwing), null);
  });
});

describe("OIDC end to end: reserved accounts from the provider", () => {
  let fx: OidcFixture;
  before(async () => { fx = await startOidcProvider(); });
  after(async () => { await fx?.stop(); });

  test("a token with preferred_username ' Admin ' is refused by admitOidc", async () => {
    const cfg: OidcConfig = { issuer: fx.issuer, clientId: CLIENT_ID, clientSecret: CLIENT_SECRET };
    fx.loginAs = "admin";
    const s = await oidcStart(cfg, REDIRECT_URI, INSECURE);
    const claims = await oidcFinish(cfg, await fx.browse(s.url), s, INSECURE);
    assert.equal(await admitOidc(cfgOf({ ldap: LDAP }), claims, { access: async () => ({ member: true, admin: true }) }), null);
  });
});
