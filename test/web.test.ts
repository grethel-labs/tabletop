// The web layer through fastify.inject: sessions, CSRF, sign-in, pages. The directory, the OIDC
// provider and the table manager are stubs; nothing here opens a network connection.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { FastifyInstance, LightMyRequestResponse } from "fastify";
import { LdapUnavailable } from "../src/auth/ldap.ts";
import { OidcRefused, OidcUnavailable } from "../src/auth/oidc.ts";
import { CampaignStore } from "../src/campaigns.ts";
import type { Config } from "../src/config.ts";
import { ensureLayout } from "../src/layout.ts";
import { People } from "../src/people.ts";
import type { AdminOps, AuthOps, MemberGate, TableOps } from "../src/ports.ts";
import type { Person, TableView } from "../src/rules.ts";
import { type Brand, BRAND_DIR, readBrand } from "../src/brand.ts";
import { buildServer } from "../src/web/server.ts";
import { Cookies } from "../src/web/session.ts";

const FORM = "application/x-www-form-urlencoded";
const ADMIN_PASSWORD = "admin-password-for-tests";
const PORTAL_KEY = "portal-key-for-tests-0123456789";
const LDAP = { url: "ldaps://ldap.test", ca: "-----BEGIN CERTIFICATE-----", bindDn: "uid=r", bindPassword: "bind-secret", userBase: "cn=users", groupBase: "cn=groups" };
const OIDC = { issuer: "https://login.test/app/", clientId: "tabletop", clientSecret: "oidc-client-secret" };
const START = Date.parse("2026-12-19T10:00:00Z");

const person = (uid: string, name: string): Person => ({ uid, name, admin: false });
const GROUP = [person("alice", "Alice A"), person("bob", "Bob B")];
// A Directory admin (docs/design-admins.md): in the admin group, not in the players' group.
const CAROL: Person = { uid: "carol", name: "Carol C", admin: true };

const unstubbed = (name: string) => async (): Promise<never> => {
  throw new Error(`${name} is not stubbed`);
};

// The admin side (release, licenses, installs) is not part of these tests.
const adminOps: AdminOps = {
  status: () => ({ version: "14.371", release: { state: "ok" }, dnd5e: { state: "ok" }, tables: [], modules: [] }),
  eula: () => undefined,
  acceptEula: () => undefined,
  installModule: async () => {
    throw new Error("installModule is not stubbed");
  },
  resetLicense: async () => {
    throw new Error("resetLicense is not stubbed");
  },
  uploadRelease: async () => {
    throw new Error("uploadRelease is not stubbed");
  },
  uploads: () => tmpdir(),
  maxUpload: 2 ** 30,
  log: () => [],
  tableLog: () => [],
};

interface Setup {
  cfg?: Partial<Config>;
  auth?: Partial<AuthOps>;
  views?: TableView[];
  brand?: Brand;
  members?: MemberGate;
  admin?: Partial<AdminOps>;
}

function setup(o: Setup = {}) {
  const root = mkdtempSync(resolve(tmpdir(), "web-"));
  const layout = ensureLayout(resolve(root, "data"), resolve(root, "cache"));
  const campaigns = new CampaignStore(layout, { coreVersion: "14.371", systemVersion: "6.1.2" });
  const people = new People(layout);
  const cfg: Config = {
    dataDir: resolve(root, "data"),
    cacheDir: resolve(root, "cache"),
    port: 8080,
    foundryVersion: "14.371",
    licenseKeys: [],
    group: "tabletop",
    publicUrl: "http://localhost:8080",
    ldap: LDAP,
    ldapSource: "tabletop",
    signIn: ["ldap"],
    adminPassword: ADMIN_PASSWORD,
    portalKey: PORTAL_KEY,
    trustedProxies: [],
    adminGroups: [],
    membershipRefreshMinutes: 15,
    dnd5e: { tag: "release-6.1.2", sha256: "x", size: 1 },
    ...o.cfg,
  };
  const calls = { access: [] as unknown[], ldapSignIn: 0, load: [] as string[], unload: [] as string[], memberChanged: [] as string[], deleteIfUnloaded: [] as string[] };
  const views: TableView[] = o.views ?? [{ n: 1, users: 0 }, { n: 2, users: 0 }];
  // Campaigns the manager holds that views() does not show yet: a load in progress.
  const held = new Set<string>();
  const tables: TableOps = {
    views: async () => views.map((v) => ({ ...v })),
    loaded: (n) => views.find((v) => v.n === n)?.campaignId,
    table: () => undefined,
    load: async (p, id, n) => {
      calls.load.push(`${p.uid} ${id} ${n}`);
      views.find((v) => v.n === n)!.campaignId = id;
    },
    unload: async (p, n) => {
      calls.unload.push(`${p.uid} ${n}`);
      delete views.find((v) => v.n === n)!.campaignId;
    },
    memberChanged: async (id, actor) => {
      calls.memberChanged.push(`${id} ${actor}`);
    },
    deleteIfUnloaded: async (id, remove) => {
      calls.deleteIfUnloaded.push(id);
      if (held.has(id) || views.some((v) => v.campaignId === id)) return false;
      remove();
      return true;
    },
    join: async () => {
      throw new Error("join is not stubbed");
    },
    playerOf: () => undefined,
    watch: () => undefined,
  };
  const auth: AuthOps = {
    ldapSignIn: async (_cfg, access, uid, password) => {
      calls.ldapSignIn++;
      calls.access.push(access);
      return [...GROUP, CAROL].find((p) => p.uid === uid && password === `pw-${uid}`) ?? null;
    },
    ldapMembers: async () => [...GROUP, person("admin", "Directory admin")],
    ldapAccess: async (_cfg, _access, uid) => ({ member: GROUP.some((p) => p.uid === uid), admin: false }),
    oidcStart: unstubbed("oidcStart"),
    oidcFinish: unstubbed("oidcFinish"),
    admitOidc: unstubbed("admitOidc"),
    ...o.auth,
  };
  const time = { now: START };
  const logs: string[] = [];
  const app = buildServer({ cfg, layout, campaigns, tables, auth, people, admin: { ...adminOps, ...o.admin }, brand: o.brand ?? readBrand(), clock: () => time.now, log: (l) => logs.push(l), ...(o.members && { members: o.members }) });
  return { app, cfg, layout, campaigns, people, calls, views, held, time, logs };
}

type Agent = { cookie: string; csrf: string };

function setCookies(res: LightMyRequestResponse): string[] {
  const h = res.headers["set-cookie"];
  return h === undefined ? [] : Array.isArray(h) ? h : [h];
}

function cookieLine(res: LightMyRequestResponse, name: string): string | undefined {
  return setCookies(res).find((c) => c.startsWith(`${name}=`));
}

// "name=value" of a Set-Cookie line, ready for a Cookie header.
function cookiePair(res: LightMyRequestResponse, name: string): string {
  const line = cookieLine(res, name);
  assert.ok(line, `no ${name} cookie set`);
  return line.split(";")[0]!;
}

function csrfOf(body: string): string {
  const m = /name="csrf" value="([^"]+)"/.exec(body);
  assert.ok(m, "no csrf field on the page");
  return m[1]!;
}

const form = (fields: Record<string, string>): string => new URLSearchParams(fields).toString();

async function signInForm(app: FastifyInstance): Promise<Agent> {
  const res = await app.inject({ method: "GET", url: "/signin" });
  return { cookie: cookiePair(res, "tt_form"), csrf: csrfOf(res.body) };
}

async function postSignIn(app: FastifyInstance, path: string, fields: Record<string, string>, remoteAddress = "127.0.0.1"): Promise<LightMyRequestResponse> {
  const f = await signInForm(app);
  return app.inject({ method: "POST", url: path, remoteAddress, headers: { cookie: f.cookie, "content-type": FORM }, payload: form({ csrf: f.csrf, ...fields }) });
}

async function agentFrom(app: FastifyInstance, res: LightMyRequestResponse): Promise<Agent> {
  assert.equal(res.statusCode, 303, res.body);
  const cookie = cookiePair(res, "tt");
  const home = await app.inject({ method: "GET", url: "/", headers: { cookie } });
  assert.equal(home.statusCode, 200);
  return { cookie, csrf: csrfOf(home.body) };
}

const signIn = async (app: FastifyInstance, uid: string): Promise<Agent> =>
  agentFrom(app, await postSignIn(app, "/signin/ldap", { uid, password: `pw-${uid}` }));

const signInAdmin = async (app: FastifyInstance): Promise<Agent> =>
  agentFrom(app, await postSignIn(app, "/signin/admin", { password: ADMIN_PASSWORD }));

const get = (app: FastifyInstance, a: Agent | undefined, url: string) =>
  app.inject({ method: "GET", url, headers: a ? { cookie: a.cookie } : {} });

const post = (app: FastifyInstance, a: Agent, url: string, fields: Record<string, string> = {}, withCsrf = true) =>
  app.inject({
    method: "POST",
    url,
    headers: { cookie: a.cookie, "content-type": FORM },
    payload: form(withCsrf ? { csrf: a.csrf, ...fields } : fields),
  });

async function newCampaign(app: FastifyInstance, a: Agent, title: string): Promise<string> {
  const res = await post(app, a, "/campaigns", { title });
  assert.equal(res.statusCode, 303, res.body);
  const m = /^\/campaigns\/(c-[a-z2-7]{10})$/.exec(String(res.headers.location));
  assert.ok(m, `unexpected location ${res.headers.location}`);
  return m[1]!;
}

// --- health, sessions, cookies

test("/healthz gives 200 {ok:true} with no session and no cookie", async () => {
  const { app } = setup();
  const res = await app.inject({ method: "GET", url: "/healthz" });
  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.json(), { ok: true });
  assert.equal(res.headers["set-cookie"], undefined);
});

test("without a session, / redirects to /signin", async () => {
  const { app } = setup();
  const res = await get(app, undefined, "/");
  assert.equal(res.statusCode, 302);
  assert.equal(res.headers.location, "/signin");
});

test("the session cookie is tt: HttpOnly, SameSite=Lax, 12 h, not Secure on http", async () => {
  const { app } = setup();
  const res = await postSignIn(app, "/signin/ldap", { uid: "alice", password: "pw-alice" });
  assert.equal(res.statusCode, 303);
  assert.equal(res.headers.location, "/");
  const line = cookieLine(res, "tt")!;
  assert.match(line, /; HttpOnly/);
  assert.match(line, /; SameSite=Lax/);
  assert.match(line, /; Path=\/(;|$)/);
  assert.match(line, /; Max-Age=43200/);
  assert.doesNotMatch(line, /Secure/);
});

test("the session cookie is Secure when publicUrl is https", async () => {
  const { app } = setup({ cfg: { publicUrl: "https://tabletop.example.test" } });
  const res = await postSignIn(app, "/signin/ldap", { uid: "alice", password: "pw-alice" });
  assert.match(cookieLine(res, "tt")!, /; Secure/);
});

test("a tampered cookie is treated as no session", async () => {
  const { app } = setup();
  const alice = await signIn(app, "alice");
  const [name, value] = alice.cookie.split("=") as [string, string];
  const [payload, mac] = value.split(".") as [string, string];
  const claims = JSON.parse(Buffer.from(payload, "base64url").toString());
  const forged = Buffer.from(JSON.stringify({ ...claims, admin: true })).toString("base64url");
  for (const cookie of [`${name}=${forged}.${mac}`, `${name}=${payload}.${mac.slice(0, -2)}AA`, `${name}=${payload}`]) {
    const res = await app.inject({ method: "GET", url: "/", headers: { cookie } });
    assert.equal(res.statusCode, 302, cookie);
    assert.equal(res.headers.location, "/signin");
  }
});

test("a session ends after 12 hours", async () => {
  const { app, time } = setup();
  const alice = await signIn(app, "alice");
  time.now += 12 * 3600_000 - 1000;
  assert.equal((await get(app, alice, "/")).statusCode, 200);
  time.now += 2000;
  assert.equal((await get(app, alice, "/")).headers.location, "/signin");
});

test("a session signed under another portal key is not accepted", async () => {
  const one = setup();
  const two = setup({ cfg: { portalKey: "another-portal-key-0123456789" } });
  const alice = await signIn(one.app, "alice");
  assert.equal((await get(two.app, alice, "/")).headers.location, "/signin");
});

// --- CSRF

test("a POST without a csrf field gives 403 and changes nothing", async () => {
  const { app, campaigns } = setup();
  const alice = await signIn(app, "alice");
  const res = await post(app, alice, "/campaigns", { title: "Lost Mine" }, false);
  assert.equal(res.statusCode, 403);
  assert.deepEqual(campaigns.list(), []);
});

test("a POST with another session's csrf gives 403", async () => {
  const { app, campaigns } = setup();
  const alice = await signIn(app, "alice");
  const bob = await signIn(app, "bob");
  const res = await post(app, { cookie: alice.cookie, csrf: bob.csrf }, "/campaigns", { title: "Lost Mine" });
  assert.equal(res.statusCode, 403);
  assert.deepEqual(campaigns.list(), []);
});

test("a POST without a session gives 403", async () => {
  const { app, campaigns } = setup();
  const res = await app.inject({ method: "POST", url: "/campaigns", headers: { "content-type": FORM }, payload: form({ title: "x", csrf: "x" }) });
  assert.equal(res.statusCode, 403);
  assert.deepEqual(campaigns.list(), []);
});

test("a sign-in POST without the sign-in form's csrf gives 403 and does not ask the directory", async () => {
  const { app, calls } = setup();
  const f = await signInForm(app);
  for (const [cookie, fields] of [
    [f.cookie, { uid: "alice", password: "pw-alice" }],
    ["", { uid: "alice", password: "pw-alice", csrf: f.csrf }],
    [f.cookie, { uid: "alice", password: "pw-alice", csrf: "wrong" }],
  ] as const) {
    const res = await app.inject({ method: "POST", url: "/signin/ldap", headers: { cookie, "content-type": FORM }, payload: form(fields) });
    assert.equal(res.statusCode, 403);
    assert.equal(cookieLine(res, "tt"), undefined);
  }
  assert.equal(calls.ldapSignIn, 0);
});

// --- sign-in

test("the sign-in page shows only the admin form when no sign-in method is set", async () => {
  const { app } = setup({ cfg: { ldap: undefined, signIn: [], publicUrl: "http://localhost:8080" } });
  const res = await get(app, undefined, "/signin");
  assert.equal(res.statusCode, 200);
  assert.match(res.body, /action="\/signin\/admin"/);
  assert.doesNotMatch(res.body, /action="\/signin\/ldap"/);
  assert.doesNotMatch(res.body, /href="\/signin\/oidc"/);
});

test("the sign-in page shows the LDAP form and the OIDC link when both are set", async () => {
  const { app } = setup({ cfg: { signIn: ["ldap", "oidc"], oidc: OIDC } });
  const res = await get(app, undefined, "/signin");
  assert.match(res.body, /action="\/signin\/ldap"/);
  assert.match(res.body, /href="\/signin\/oidc"/);
  assert.match(res.body, /action="\/signin\/admin"/);
});

test("a wrong LDAP password gives 401 and no session", async () => {
  const { app } = setup();
  const res = await postSignIn(app, "/signin/ldap", { uid: "alice", password: "wrong" });
  assert.equal(res.statusCode, 401);
  assert.equal(cookieLine(res, "tt"), undefined);
});

test("the eleventh wrong LDAP password for alice within 5 minutes gives 429; the directory saw ten", async () => {
  const { app, calls } = setup();
  for (let i = 0; i < 10; i++) {
    const res = await postSignIn(app, "/signin/ldap", { uid: "alice", password: "wrong" });
    assert.equal(res.statusCode, 401, `try ${i + 1}`);
  }
  const res = await postSignIn(app, "/signin/ldap", { uid: "alice", password: "pw-alice" });
  assert.equal(res.statusCode, 429);
  assert.equal(cookieLine(res, "tt"), undefined);
  assert.equal(calls.ldapSignIn, 10);
});

test("the rate limit window is five minutes on the portal's clock", async () => {
  const { app, calls, time } = setup();
  for (let i = 0; i < 10; i++) await postSignIn(app, "/signin/ldap", { uid: "alice", password: "wrong" });
  time.now += 5 * 60_000 + 1;
  const res = await postSignIn(app, "/signin/ldap", { uid: "alice", password: "pw-alice" });
  assert.equal(res.statusCode, 303);
  assert.equal(calls.ldapSignIn, 11);
});

test("a directory that cannot be reached gives 503 with that message, never 'wrong password'", async () => {
  const { app } = setup({
    auth: {
      ldapSignIn: async () => {
        throw new LdapUnavailable("down");
      },
    },
  });
  const res = await postSignIn(app, "/signin/ldap", { uid: "alice", password: "pw-alice" });
  assert.equal(res.statusCode, 503);
  assert.match(res.body, /The directory cannot be reached; try again later\./);
  assert.doesNotMatch(res.body, /wrong/i);
  assert.equal(cookieLine(res, "tt"), undefined);
});

test("an LDAP sign-in records the person in people.json; logs hold no password", async () => {
  const { app, people, layout, logs } = setup();
  await signIn(app, "alice");
  assert.deepEqual(people.list(), [person("alice", "Alice A")]);
  assert.ok(existsSync(resolve(layout.portal, "people.json")));
  await postSignIn(app, "/signin/ldap", { uid: "bob", password: "not-bobs-password" });
  assert.ok(logs.length > 0);
  for (const line of logs) {
    assert.doesNotMatch(line, /pw-alice|not-bobs-password|admin-password|portal-key/);
  }
});

test("LDAP sign-in is 404 without LDAP", async () => {
  const { app, calls } = setup({ cfg: { ldap: undefined, signIn: [] } });
  const res = await postSignIn(app, "/signin/ldap", { uid: "alice", password: "pw-alice" });
  assert.equal(res.statusCode, 404);
  assert.equal(calls.ldapSignIn, 0);
});

test("the emergency admin signs in with the admin password; a wrong one gives 401", async () => {
  const { app, people } = setup();
  const wrong = await postSignIn(app, "/signin/admin", { password: "nope" });
  assert.equal(wrong.statusCode, 401);
  assert.equal(cookieLine(wrong, "tt"), undefined);
  const admin = await signInAdmin(app);
  assert.equal((await get(app, admin, "/admin")).statusCode, 200);
  assert.deepEqual(people.list(), []);
});

test("the eleventh wrong admin password gives 429", async () => {
  const { app } = setup();
  for (let i = 0; i < 10; i++) assert.equal((await postSignIn(app, "/signin/admin", { password: "nope" })).statusCode, 401);
  assert.equal((await postSignIn(app, "/signin/admin", { password: ADMIN_PASSWORD })).statusCode, 429);
});

test("the admin sign-in is limited per address only: ten failures from A do not lock out B", async () => {
  const { app } = setup();
  const A = "203.0.113.7";
  const B = "198.51.100.9";
  for (let i = 0; i < 10; i++) assert.equal((await postSignIn(app, "/signin/admin", { password: "nope" }, A)).statusCode, 401);
  assert.equal((await postSignIn(app, "/signin/admin", { password: ADMIN_PASSWORD }, B)).statusCode, 303);
  assert.equal((await postSignIn(app, "/signin/admin", { password: ADMIN_PASSWORD }, A)).statusCode, 429);
});

test("the client address comes from X-Forwarded-For only behind a trusted proxy", async () => {
  const { app } = setup({ cfg: { trustedProxies: ["10.0.0.0/8", "::1", "fd00::/8"] } });
  const viaProxy = async (forwarded: string, password: string, peer = "10.1.2.3") => {
    const f = await signInForm(app);
    return app.inject({
      method: "POST",
      url: "/signin/admin",
      remoteAddress: peer,
      headers: { cookie: f.cookie, "content-type": FORM, "x-forwarded-for": forwarded },
      payload: form({ csrf: f.csrf, password }),
    });
  };
  for (let i = 0; i < 10; i++) assert.equal((await viaProxy("203.0.113.7", "nope")).statusCode, 401);
  assert.equal((await viaProxy("203.0.113.7", ADMIN_PASSWORD)).statusCode, 429);
  assert.equal((await viaProxy("198.51.100.9", ADMIN_PASSWORD)).statusCode, 303);
  // An untrusted peer cannot pick its address with the header.
  for (let i = 0; i < 10; i++) await viaProxy(`198.51.100.${i + 20}`, "nope", "192.0.2.1");
  assert.equal((await viaProxy("198.51.100.99", ADMIN_PASSWORD, "192.0.2.1")).statusCode, 429);
});

test("LDAP failures for the uid admin do not lock out the emergency admin", async () => {
  const { app } = setup();
  for (let i = 0; i < 10; i++) await postSignIn(app, "/signin/ldap", { uid: "admin", password: "nope" }, `203.0.113.${i + 1}`);
  assert.equal((await postSignIn(app, "/signin/admin", { password: ADMIN_PASSWORD }, "198.51.100.9")).statusCode, 303);
});

test("the sign-in form cookie is Secure when publicUrl is https", async () => {
  const { app } = setup({ cfg: { publicUrl: "https://tabletop.example.test" } });
  const line = cookieLine(await get(app, undefined, "/signin"), "tt_form")!;
  assert.match(line, /; Secure/);
  assert.match(line, /; HttpOnly/);
  assert.match(line, /; Path=\/signin/);
});

test("a damaged people.json does not block sign-in; the campaign page falls back to uids", async () => {
  const { app, layout, campaigns, logs } = setup();
  writeFileSync(resolve(layout.portal, "people.json"), "{ damaged");
  const alice = await signIn(app, "alice");
  const id = await newCampaign(app, alice, "Lost Mine");
  campaigns.update(id, { members: { alice: "gm", dave: "player" } });
  const page = await get(app, alice, `/campaigns/${id}`);
  assert.equal(page.statusCode, 200);
  assert.match(page.body, /dave/);
  assert.ok(logs.some((l) => /people/.test(l)));
  assert.ok(logs.every((l) => !l.includes("damaged")));
});

test("without LDAP a damaged people.json shows a notice instead of the picker", async () => {
  const { app, layout, campaigns } = setup({ cfg: { ldap: undefined, signIn: ["oidc"], oidc: OIDC } });
  writeFileSync(resolve(layout.portal, "people.json"), "{ damaged");
  const c = campaigns.create("Lost Mine", "alice");
  const admin = await signInAdmin(app);
  const page = await get(app, admin, `/campaigns/${c.id}`);
  assert.equal(page.statusCode, 200);
  assert.match(page.body, /cannot be read/);
  assert.doesNotMatch(page.body, /name="m\./);
  assert.match(page.body, /name="title"/);
  assert.equal((await post(app, admin, `/campaigns/${c.id}`, { members: "1", "m.bob": "player" })).statusCode, 503);
  assert.deepEqual(campaigns.get(c.id)!.members, { alice: "gm" });
});

test("a damaged people.json does not block an OIDC sign-in", async () => {
  const s = setup({
    cfg: { signIn: ["oidc"], oidc: OIDC, ldap: undefined },
    auth: {
      oidcStart: async () => ({ url: "https://login.test/a", state: "s", verifier: "v", nonce: "n" }),
      oidcFinish: async () => ({ uid: "bob", name: "Bob B" }),
      admitOidc: async (_c, cl) => person(cl.uid, cl.name),
    },
  });
  writeFileSync(resolve(s.layout.portal, "people.json"), "{ damaged");
  const started = await get(s.app, undefined, "/signin/oidc");
  const res = await s.app.inject({ method: "GET", url: "/signin/oidc/callback?code=x&state=s", headers: { cookie: cookiePair(started, "tt_oidc") } });
  await agentFrom(s.app, res);
  assert.equal(readFileSync(resolve(s.layout.portal, "people.json"), "utf8"), "{ damaged");
});

test("sign out clears the session cookie", async () => {
  const { app } = setup();
  const alice = await signIn(app, "alice");
  const res = await post(app, alice, "/signout");
  assert.equal(res.statusCode, 303);
  assert.equal(res.headers.location, "/signin");
  assert.match(cookieLine(res, "tt")!, /^tt=;.*Max-Age=0/);
});

test("sign out without a live session just clears the cookie", async () => {
  const { app, time } = setup();
  const alice = await signIn(app, "alice");
  time.now += 13 * 3600_000;
  for (const headers of [{ cookie: alice.cookie, "content-type": FORM }, { "content-type": FORM }]) {
    const res = await app.inject({ method: "POST", url: "/signout", headers, payload: "" });
    assert.equal(res.statusCode, 303);
    assert.equal(res.headers.location, "/signin");
    assert.match(cookieLine(res, "tt")!, /^tt=;.*Max-Age=0/);
  }
});

test("sign out with a live session still needs its csrf", async () => {
  const { app } = setup();
  const alice = await signIn(app, "alice");
  const res = await post(app, alice, "/signout", {}, false);
  assert.equal(res.statusCode, 403);
  assert.equal((await get(app, alice, "/")).statusCode, 200);
});

test("a duplicated csrf field is refused", async () => {
  const { app, campaigns } = setup();
  const alice = await signIn(app, "alice");
  const payload = `csrf=${encodeURIComponent(alice.csrf)}&csrf=${encodeURIComponent(alice.csrf)}&title=x`;
  const res = await app.inject({ method: "POST", url: "/campaigns", headers: { cookie: alice.cookie, "content-type": FORM }, payload });
  assert.equal(res.statusCode, 403);
  assert.deepEqual(campaigns.list(), []);
  const f = await signInForm(app);
  const signin = await app.inject({
    method: "POST",
    url: "/signin/ldap",
    headers: { cookie: f.cookie, "content-type": FORM },
    payload: `csrf=${f.csrf}&csrf=${f.csrf}&uid=alice&password=pw-alice`,
  });
  assert.equal(signin.statusCode, 403);
});

// --- OIDC

function oidcSetup(admit: AuthOps["admitOidc"], finish?: AuthOps["oidcFinish"]) {
  const seen: { redirectUri?: string; callbackUrl?: string; saved?: unknown } = {};
  const s = setup({
    cfg: { signIn: ["ldap", "oidc"], oidc: OIDC, publicUrl: "https://tabletop.example.test/" },
    auth: {
      oidcStart: async (_cfg, redirectUri, opts) => {
        assert.equal(opts, undefined);
        seen.redirectUri = redirectUri;
        return { url: "https://login.test/authorize?x=1", state: "st-1", verifier: "ver-1", nonce: "no-1" };
      },
      oidcFinish:
        finish ??
        (async (_cfg, callbackUrl, saved, opts) => {
          assert.equal(opts, undefined);
          seen.callbackUrl = callbackUrl;
          seen.saved = saved;
          return { uid: "bob", name: "Bob B" };
        }),
      admitOidc: admit,
    },
  });
  const start = async () => {
    const res = await get(s.app, undefined, "/signin/oidc");
    return { res, cookie: cookiePair(res, "tt_oidc") };
  };
  const callback = (cookie: string, query = "?code=abc&state=st-1") =>
    s.app.inject({ method: "GET", url: `/signin/oidc/callback${query}`, headers: { cookie } });
  return { ...s, seen, start, callback };
}

test("GET /signin/oidc redirects to the provider and keeps state, verifier and nonce in a signed cookie", async () => {
  const { start, seen } = oidcSetup(async () => null);
  const { res } = await start();
  assert.equal(res.statusCode, 302);
  assert.equal(res.headers.location, "https://login.test/authorize?x=1");
  assert.equal(seen.redirectUri, "https://tabletop.example.test/signin/oidc/callback");
  const line = cookieLine(res, "tt_oidc")!;
  assert.match(line, /; Path=\/signin\/oidc/);
  assert.match(line, /; HttpOnly/);
  assert.match(line, /; SameSite=Lax/);
  assert.match(line, /; Max-Age=600/);
  assert.match(line, /; Secure/);
});

test("an OIDC callback for an admitted person signs them in and records them", async () => {
  const { start, callback, seen, people, app } = oidcSetup(async (_cfg, claims) => ({ uid: claims.uid, name: claims.name, admin: false }));
  const { cookie } = await start();
  const res = await callback(cookie);
  assert.equal(seen.callbackUrl, "https://tabletop.example.test/signin/oidc/callback?code=abc&state=st-1");
  assert.deepEqual(seen.saved, { state: "st-1", verifier: "ver-1", nonce: "no-1" });
  assert.match(cookieLine(res, "tt_oidc")!, /Max-Age=0/);
  const bob = await agentFrom(app, res);
  assert.ok(bob.csrf);
  assert.deepEqual(people.list(), [person("bob", "Bob B")]);
});

test("an OIDC callback that admitOidc refuses gives the sign-in page with 'not a member' and no session", async () => {
  const { start, callback, people } = oidcSetup(async () => null);
  const { cookie } = await start();
  const res = await callback(cookie);
  assert.equal(res.statusCode, 403);
  assert.match(res.body, /not a member/);
  assert.match(res.body, /action="\/signin\/admin"/);
  assert.equal(cookieLine(res, "tt"), undefined);
  assert.deepEqual(people.list(), []);
});

test("an OIDC callback with the directory down gives 503 with the directory message", async () => {
  const { start, callback } = oidcSetup(async () => {
    throw new LdapUnavailable("down");
  });
  const res = await callback((await start()).cookie);
  assert.equal(res.statusCode, 503);
  assert.match(res.body, /The directory cannot be reached; try again later\./);
  assert.equal(cookieLine(res, "tt"), undefined);
});

test("a refused OIDC callback gives the sign-in page and no session", async () => {
  const { start, callback } = oidcSetup(async () => person("bob", "Bob B"), async () => {
    throw new OidcRefused("bad state");
  });
  const res = await callback((await start()).cookie);
  assert.equal(res.statusCode, 400);
  assert.match(res.body, /action="\/signin\/admin"/);
  assert.equal(cookieLine(res, "tt"), undefined);
});

test("an OIDC callback without the saved cookie never asks the provider", async () => {
  let finished = 0;
  const { callback, start } = oidcSetup(async () => person("bob", "Bob B"), async () => {
    finished++;
    return { uid: "bob", name: "Bob B" };
  });
  const { cookie } = await start();
  const tampered = cookie.slice(0, -3) + (cookie.endsWith("AAA") ? "BBB" : "AAA");
  for (const c of ["", tampered]) {
    const res = await callback(c);
    assert.equal(res.statusCode, 400);
    assert.equal(cookieLine(res, "tt"), undefined);
  }
  assert.equal(finished, 0);
});

test("an OIDC provider that cannot be reached gives 503", async () => {
  const s = setup({
    cfg: { signIn: ["oidc"], oidc: OIDC, ldap: undefined },
    auth: {
      oidcStart: async () => {
        throw new OidcUnavailable("down");
      },
    },
  });
  const res = await get(s.app, undefined, "/signin/oidc");
  assert.equal(res.statusCode, 503);
  assert.match(res.body, /The sign-in provider cannot be reached/);
});

test("OIDC routes are 404 without OIDC", async () => {
  const { app } = setup();
  assert.equal((await get(app, undefined, "/signin/oidc")).statusCode, 404);
  assert.equal((await get(app, undefined, "/signin/oidc/callback?code=x")).statusCode, 404);
});

// --- pages

test("bob's home page does not list alice's campaign that he is not in", async () => {
  const { app } = setup();
  const alice = await signIn(app, "alice");
  const bob = await signIn(app, "bob");
  await newCampaign(app, alice, "Alices Secret Table");
  assert.match((await get(app, alice, "/")).body, /Alices Secret Table/);
  assert.doesNotMatch((await get(app, bob, "/")).body, /Alices Secret Table/);
});

test("a table running a campaign bob is not in does not show its title to bob", async () => {
  const { app } = setup();
  const alice = await signIn(app, "alice");
  const bob = await signIn(app, "bob");
  const id = await newCampaign(app, alice, "Alices Secret Table");
  assert.equal((await post(app, alice, `/campaigns/${id}/load`, { table: "1" })).statusCode, 303);
  const home = (await get(app, bob, "/")).body;
  assert.doesNotMatch(home, /Alices Secret Table/);
  assert.doesNotMatch(home, new RegExp(id));
});

test("a campaign title <script> is rendered escaped", async () => {
  const { app } = setup();
  const alice = await signIn(app, "alice");
  const id = await newCampaign(app, alice, `<script>alert("x")</script>`);
  for (const url of ["/", `/campaigns/${id}`]) {
    const body = (await get(app, alice, url)).body;
    assert.doesNotMatch(body, /<script>alert/);
    assert.match(body, /&lt;script&gt;alert\(&quot;x&quot;\)&lt;\/script&gt;/);
  }
});

test("a campaign needs a title", async () => {
  const { app, campaigns } = setup();
  const alice = await signIn(app, "alice");
  assert.equal((await post(app, alice, "/campaigns", { title: "   " })).statusCode, 400);
  assert.equal((await post(app, alice, "/campaigns", { title: "x".repeat(101) })).statusCode, 400);
  assert.deepEqual(campaigns.list(), []);
});

test("a non-member asking for GET /campaigns/:id gets 404, as for a campaign that does not exist", async () => {
  const { app } = setup();
  const alice = await signIn(app, "alice");
  const bob = await signIn(app, "bob");
  const id = await newCampaign(app, alice, "Lost Mine");
  assert.equal((await get(app, alice, `/campaigns/${id}`)).statusCode, 200);
  const hidden = await get(app, bob, `/campaigns/${id}`);
  const missing = await get(app, bob, "/campaigns/c-aaaaaaaaaa");
  assert.equal(hidden.statusCode, 404);
  assert.equal(missing.statusCode, 404);
  assert.equal(hidden.body, missing.body);
});

test("only the owner sees Delete", async () => {
  const { app, campaigns } = setup();
  const alice = await signIn(app, "alice");
  const bob = await signIn(app, "bob");
  const id = await newCampaign(app, alice, "Lost Mine");
  campaigns.update(id, { members: { alice: "gm", bob: "gm" } });
  assert.match((await get(app, alice, `/campaigns/${id}`)).body, /Delete/);
  const asBob = await get(app, bob, `/campaigns/${id}`);
  assert.equal(asBob.statusCode, 200);
  assert.doesNotMatch(asBob.body, /Delete/);
  assert.equal((await post(app, bob, `/campaigns/${id}/delete`)).statusCode, 403);
  assert.ok(campaigns.get(id));
});

test("the owner deletes a campaign: it moves to the trash", async () => {
  const { app, campaigns, layout } = setup();
  const alice = await signIn(app, "alice");
  const id = await newCampaign(app, alice, "Lost Mine");
  const res = await post(app, alice, `/campaigns/${id}/delete`);
  assert.equal(res.statusCode, 303);
  assert.equal(campaigns.get(id), undefined);
  assert.equal(readdirSync(layout.trash).length, 1);
});

test("the delete asks the table manager: a campaign it holds while loading is kept", async () => {
  const { app, campaigns, calls, held } = setup();
  const alice = await signIn(app, "alice");
  const id = await newCampaign(app, alice, "Lost Mine");
  held.add(id);
  const res = await post(app, alice, `/campaigns/${id}/delete`);
  assert.equal(res.statusCode, 409);
  assert.match(res.body, /Unload it first/);
  assert.deepEqual(calls.deleteIfUnloaded, [id]);
  assert.ok(campaigns.get(id));
  held.delete(id);
  assert.equal((await post(app, alice, `/campaigns/${id}/delete`)).statusCode, 303);
  assert.equal(campaigns.get(id), undefined);
});

test("a loaded campaign cannot be deleted", async () => {
  const { app, campaigns } = setup();
  const alice = await signIn(app, "alice");
  const id = await newCampaign(app, alice, "Lost Mine");
  await post(app, alice, `/campaigns/${id}/load`, { table: "1" });
  assert.equal((await post(app, alice, `/campaigns/${id}/delete`)).statusCode, 409);
  assert.ok(campaigns.get(id));
});

test("the member picker offers only current group members, never a reserved uid", async () => {
  const { app, people } = setup();
  people.record(person("carol", "Carol C"), new Date(START));
  const alice = await signIn(app, "alice");
  const id = await newCampaign(app, alice, "Lost Mine");
  const body = (await get(app, alice, `/campaigns/${id}`)).body;
  assert.match(body, /name="m\.bob"/);
  assert.doesNotMatch(body, /name="m\.carol"/);
  assert.doesNotMatch(body, /name="m\.admin"/);
  assert.doesNotMatch(body, /name="m\.alice"/, "the owner stays game master");
});

test("without LDAP the member picker offers the people who signed in", async () => {
  const { app, people, campaigns } = setup({ cfg: { ldap: undefined, signIn: ["oidc"], oidc: OIDC } });
  people.record(person("alice", "Alice A"), new Date(START));
  people.record(person("carol", "Carol C"), new Date(START));
  const c = campaigns.create("Lost Mine", "alice");
  const admin = await signInAdmin(app);
  const body = (await get(app, admin, `/campaigns/${c.id}`)).body;
  assert.match(body, /name="m\.carol"/);
  assert.doesNotMatch(body, /name="m\.bob"/);
});

test("with the directory down the campaign page shows the error and still edits the title", async () => {
  const { app, campaigns } = setup({
    auth: {
      ldapMembers: async () => {
        throw new LdapUnavailable("down");
      },
    },
  });
  const alice = await signIn(app, "alice");
  const id = await newCampaign(app, alice, "Lost Mine");
  const page = await get(app, alice, `/campaigns/${id}`);
  assert.equal(page.statusCode, 200);
  assert.match(page.body, /The directory cannot be reached/);
  assert.match(page.body, /name="title"/);
  assert.equal((await post(app, alice, `/campaigns/${id}`, { title: "Found Mine" })).statusCode, 303);
  assert.equal(campaigns.get(id)!.title, "Found Mine");
  assert.equal((await post(app, alice, `/campaigns/${id}`, { members: "1", "m.bob": "player" })).statusCode, 503);
  assert.deepEqual(campaigns.get(id)!.members, { alice: "gm" });
});

test("a game master adds and takes off members; taken off is 'removed'; outsiders are ignored", async () => {
  const { app, campaigns, calls } = setup();
  const alice = await signIn(app, "alice");
  const id = await newCampaign(app, alice, "Lost Mine");
  let res = await post(app, alice, `/campaigns/${id}`, { members: "1", "m.bob": "player", "m.carol": "gm", "m.admin": "gm" });
  assert.equal(res.statusCode, 303);
  assert.deepEqual(campaigns.get(id)!.members, { alice: "gm", bob: "player" });
  assert.deepEqual(calls.memberChanged, [`${id} alice`], "the edit is not told to the manager as alice's");
  res = await post(app, alice, `/campaigns/${id}`, { members: "1", "m.bob": "none" });
  assert.equal(res.statusCode, 303);
  assert.deepEqual(campaigns.get(id)!.members, { alice: "gm", bob: "removed" });
  assert.equal(calls.memberChanged.length, 2);
  assert.equal((await post(app, alice, `/campaigns/${id}`, { members: "1", "m.bob": "owner" })).statusCode, 400);
});

test("an owner who left stays removed through an edit that leaves them out", async () => {
  const { app, campaigns } = setup({ auth: { ldapMembers: async () => [person("bob", "Bob B"), person("carol", "Carol C")] } });
  const bob = await signIn(app, "bob");
  const { id } = campaigns.create("Lost Mine", "alice");
  campaigns.update(id, { members: { alice: "removed", bob: "gm" } });
  const page = await get(app, bob, `/campaigns/${id}`);
  assert.doesNotMatch(page.body, /name="m\.alice"/);
  assert.equal((await post(app, bob, `/campaigns/${id}`, { members: "1", "m.carol": "player" })).statusCode, 303);
  assert.equal(campaigns.get(id)!.members.carol, "player");
  assert.equal(campaigns.get(id)!.members.alice, "removed");
  assert.equal(campaigns.get(id)!.owner, "alice");
});

test("no web edit makes the owner a player or removes them: only the directory does (R31)", async () => {
  const { app, campaigns, calls } = setup();
  const bob = await signIn(app, "bob");
  const admin = await signInAdmin(app);
  const { id } = campaigns.create("Lost Mine", "alice");
  for (const stored of ["gm", "removed"] as const) {
    for (const editor of [bob, admin]) {
      for (const want of ["player", "none"]) {
        campaigns.update(id, { members: { alice: stored, bob: "gm" } });
        const before = campaigns.get(id);
        const res = await post(app, editor, `/campaigns/${id}`, { members: "1", "m.alice": want, "m.bob": "player" });
        assert.equal(res.statusCode, 400, `${want} for a ${stored} owner`);
        assert.match(res.body, /Only the directory removes the owner, and the owner is never a player\./);
        assert.deepEqual(campaigns.get(id), before, "a refused edit wrote something");
      }
    }
  }
  assert.deepEqual(calls.memberChanged, []);
});

test("the page offers only to set a removed owner back to game master", async () => {
  const { app, campaigns } = setup();
  const bob = await signIn(app, "bob");
  const { id } = campaigns.create("Lost Mine", "alice");
  campaigns.update(id, { members: { alice: "removed", bob: "gm" } });
  const body = (await get(app, bob, `/campaigns/${id}`)).body;
  assert.match(body, /<input type="checkbox" name="m\.alice" value="gm">/);
  assert.doesNotMatch(body, /name="m\.alice" value="(none|player)"/);
  assert.doesNotMatch(body, /<select name="m\.alice"/);
  // Saving the form as it is keeps the owner removed.
  assert.equal((await post(app, bob, `/campaigns/${id}`, { members: "1", "m.bob": "gm" })).statusCode, 303);
  assert.equal(campaigns.get(id)!.members.alice, "removed");
});

test("a game master or the admin sets a returning owner back to game master", async () => {
  const { app, campaigns, calls } = setup();
  const bob = await signIn(app, "bob");
  const { id } = campaigns.create("Lost Mine", "alice");
  campaigns.update(id, { members: { alice: "removed", bob: "gm" } });
  assert.match((await get(app, bob, `/campaigns/${id}`)).body, /name="m\.alice"/);
  assert.equal((await post(app, bob, `/campaigns/${id}`, { members: "1", "m.alice": "gm" })).statusCode, 303);
  assert.equal(campaigns.get(id)!.members.alice, "gm");
  assert.deepEqual(calls.memberChanged, [`${id} bob`]);
  campaigns.update(id, { members: { alice: "removed", bob: "gm" } });
  const admin = await signInAdmin(app);
  assert.equal((await post(app, admin, `/campaigns/${id}`, { members: "1", "m.alice": "gm" })).statusCode, 303);
  assert.equal(campaigns.get(id)!.members.alice, "gm");
});

test("a removed member set back to player is a member again", async () => {
  const { app, campaigns } = setup();
  const alice = await signIn(app, "alice");
  const id = await newCampaign(app, alice, "Lost Mine");
  campaigns.update(id, { members: { alice: "gm", bob: "removed" } });
  assert.equal((await post(app, alice, `/campaigns/${id}`, { members: "1", "m.bob": "player" })).statusCode, 303);
  assert.deepEqual(campaigns.get(id)!.members, { alice: "gm", bob: "player" });
});

test("a member edit builds on the campaign as stored after the directory answered", async () => {
  // bob leaves the group; a membership refresh marks him removed while the form post waits on the directory.
  let campaignId = "";
  let store: CampaignStore | undefined;
  const s = setup({
    auth: {
      ldapMembers: async () => {
        if (campaignId) store!.update(campaignId, { members: { ...store!.get(campaignId)!.members, bob: "removed" } });
        return [person("alice", "Alice A"), person("carol", "Carol C")];
      },
    },
  });
  store = s.campaigns;
  const alice = await signIn(s.app, "alice");
  const id = await newCampaign(s.app, alice, "Lost Mine");
  s.campaigns.update(id, { members: { alice: "gm", bob: "player" } });
  campaignId = id;
  const res = await post(s.app, alice, `/campaigns/${id}`, { members: "1", "m.bob": "player", "m.carol": "player" });
  assert.equal(res.statusCode, 303);
  assert.deepEqual(s.campaigns.get(id)!.members, { alice: "gm", bob: "removed", carol: "player" });
});

test("a campaign deleted while the directory answered gives 404 and is not written again", async () => {
  let campaignId = "";
  let store: CampaignStore | undefined;
  const s = setup({
    auth: {
      ldapMembers: async () => {
        if (campaignId) store!.remove(campaignId, new Date(START));
        return GROUP;
      },
    },
  });
  store = s.campaigns;
  const alice = await signIn(s.app, "alice");
  const id = await newCampaign(s.app, alice, "Lost Mine");
  campaignId = id;
  const res = await post(s.app, alice, `/campaigns/${id}`, { members: "1", "m.bob": "player" });
  assert.equal(res.statusCode, 404);
  assert.equal(s.campaigns.get(id), undefined);
  assert.equal(existsSync(resolve(s.layout.campaigns, id)), false);
});

test("the emergency admin cannot create a campaign", async () => {
  const { app, campaigns } = setup();
  const admin = await signInAdmin(app);
  assert.doesNotMatch((await get(app, admin, "/")).body, /action="\/campaigns"/);
  assert.equal((await post(app, admin, "/campaigns", { title: "Admin's" })).statusCode, 403);
  assert.deepEqual(campaigns.list(), []);
});

test("a new campaign needs the person in the group now: the directory is asked; down gives 503, outside 403", async () => {
  const asked: string[] = [];
  let answer: boolean | "down" = false;
  const { app, campaigns } = setup({
    auth: {
      ldapAccess: async (_cfg, _access, uid) => {
        asked.push(uid);
        if (answer === "down") throw new LdapUnavailable("the directory failed: ConnectionError");
        return { member: answer, admin: false };
      },
    },
  });
  const alice = await signIn(app, "alice");
  const out = await post(app, alice, "/campaigns", { title: "Not hers" });
  assert.equal(out.statusCode, 403);
  assert.match(out.body, /no longer a member of the group/);
  answer = "down";
  const down = await post(app, alice, "/campaigns", { title: "Not now" });
  assert.equal(down.statusCode, 503);
  assert.match(down.body, /The directory cannot be reached; try again later\./);
  assert.deepEqual(campaigns.list(), []);
  answer = true;
  assert.equal((await post(app, alice, "/campaigns", { title: "Hers" })).statusCode, 303);
  assert.deepEqual(asked, ["alice", "alice", "alice"]);
  assert.equal(campaigns.list().length, 1);
});

test("without a Directory a new campaign asks no directory", async () => {
  const { app, campaigns } = setup({ cfg: { ldap: undefined, ldapSource: undefined, signIn: [] }, auth: { ldapAccess: unstubbed("ldapAccess") } });
  // A person's session as an OIDC sign-in would issue it.
  const cookies = new Cookies(PORTAL_KEY, false, () => START, ADMIN_PASSWORD);
  const cookie = cookies.issueSession(person("alice", "Alice A")).split(";")[0]!;
  const res = await post(app, { cookie, csrf: cookies.session(cookie)!.csrf }, "/campaigns", { title: "Hers" });
  assert.equal(res.statusCode, 303, res.body);
  assert.equal(campaigns.list().length, 1);
});

test("sign-in and sign-out clear Foundry's session on every table's path", async () => {
  const { app } = setup({ cfg: { licenseKeys: ["KEY1", "KEY2"] } });
  const res = await postSignIn(app, "/signin/ldap", { uid: "alice", password: "pw-alice" });
  const cleared = (r: LightMyRequestResponse) => setCookies(r).filter((l) => l.startsWith("session="));
  assert.deepEqual(cleared(res), [
    "session=; Path=/play/1/; Max-Age=0; HttpOnly; SameSite=Strict",
    "session=; Path=/play/2/; Max-Age=0; HttpOnly; SameSite=Strict",
  ]);
  const alice = await agentFrom(app, res);
  const out = await post(app, alice, "/signout");
  assert.equal(out.statusCode, 303);
  assert.deepEqual(cleared(out), cleared(res));
  const stale = await app.inject({ method: "POST", url: "/signout", headers: { "content-type": FORM }, payload: "" });
  assert.deepEqual(cleared(stale), cleared(res));
});

test("a player cannot change a campaign", async () => {
  const { app, campaigns } = setup();
  const alice = await signIn(app, "alice");
  const bob = await signIn(app, "bob");
  const id = await newCampaign(app, alice, "Lost Mine");
  campaigns.update(id, { members: { alice: "gm", bob: "player" } });
  assert.doesNotMatch((await get(app, bob, `/campaigns/${id}`)).body, /name="title"/);
  assert.equal((await post(app, bob, `/campaigns/${id}`, { title: "Mine" })).statusCode, 403);
  assert.equal(campaigns.get(id)!.title, "Lost Mine");
});

test("a load request from a non-member gives 404 and never reaches the manager", async () => {
  const { app, calls } = setup();
  const alice = await signIn(app, "alice");
  const bob = await signIn(app, "bob");
  const id = await newCampaign(app, alice, "Lost Mine");
  const res = await post(app, bob, `/campaigns/${id}/load`, { table: "1" });
  assert.equal(res.statusCode, 404);
  assert.deepEqual(calls.load, []);
});

test("a member loads a campaign onto a table and unloads it", async () => {
  const { app, calls } = setup();
  const alice = await signIn(app, "alice");
  const id = await newCampaign(app, alice, "Lost Mine");
  const res = await post(app, alice, `/campaigns/${id}/load`, { table: "2" });
  assert.equal(res.statusCode, 303);
  assert.deepEqual(calls.load, [`alice ${id} 2`]);
  assert.match((await get(app, alice, "/")).body, /Table 2/);
  assert.equal((await post(app, alice, "/tables/2/unload")).statusCode, 303);
  assert.deepEqual(calls.unload, ["alice 2"]);
});

test("a load onto a table where people play is refused for a member", async () => {
  const { app, calls } = setup({ views: [{ n: 1, users: 1, campaignId: "c-bbbbbbbbbb" }] });
  const alice = await signIn(app, "alice");
  const id = await newCampaign(app, alice, "Lost Mine");
  const res = await post(app, alice, `/campaigns/${id}/load`, { table: "1" });
  assert.equal(res.statusCode, 409);
  assert.deepEqual(calls.load, []);
});

test("an unload by someone who is not in the loaded campaign is refused", async () => {
  const { app, calls } = setup();
  const alice = await signIn(app, "alice");
  const bob = await signIn(app, "bob");
  const id = await newCampaign(app, alice, "Lost Mine");
  await post(app, alice, `/campaigns/${id}/load`, { table: "1" });
  assert.equal((await post(app, bob, "/tables/1/unload")).statusCode, 403);
  assert.deepEqual(calls.unload, []);
});

test("/admin is for admins only, not for players", async () => {
  const { app } = setup();
  const alice = await signIn(app, "alice");
  assert.equal((await get(app, alice, "/admin")).statusCode, 403);
  assert.equal((await get(app, undefined, "/admin")).headers.location, "/signin");
});

// --- admins from Directory groups (docs/design-admins.md)

test("the LDAP sign-in asks with the players' group and the admin groups", async () => {
  const { app, calls } = setup({ cfg: { adminGroups: ["fleet-admins", "ops"] } });
  await signIn(app, "alice");
  assert.deepEqual(calls.access, [{ group: "tabletop", adminGroups: ["fleet-admins", "ops"] }]);
});

test("a Directory admin signs in with a person's session: the admin page, every campaign, and recorded in people.json", async () => {
  const { app, people } = setup({ cfg: { adminGroups: ["fleet-admins"] } });
  const alice = await signIn(app, "alice");
  const id = await newCampaign(app, alice, "Alice's");
  const carol = await signIn(app, "carol");
  assert.equal((await get(app, carol, "/admin")).statusCode, 200);
  assert.match((await get(app, carol, "/")).body, /<a href="\/admin">Admin<\/a>/);
  assert.equal((await get(app, carol, `/campaigns/${id}`)).statusCode, 200);
  assert.ok(people.list().some((p) => p.uid === "carol"), "carol was not recorded");
});

test("a Directory admin's session is a person's: a new emergency password does not end it, it ends the emergency admin's", async () => {
  const one = new Cookies(PORTAL_KEY, false, () => START, ADMIN_PASSWORD);
  const two = new Cookies(PORTAL_KEY, false, () => START, "another-admin-password-0123");
  const carol = one.issueSession(CAROL).split(";")[0]!;
  assert.deepEqual(two.session(carol) && { uid: two.session(carol)!.uid, admin: two.session(carol)!.admin }, { uid: "carol", admin: true });
  const emergency = one.issueSession({ uid: "admin", name: "Administrator", admin: true }).split(";")[0]!;
  assert.equal(one.session(emergency)?.admin, true);
  assert.equal(two.session(emergency), undefined);
});

test("a person's session for a reserved uid is never accepted, admin or not", () => {
  const cookies = new Cookies(PORTAL_KEY, false, () => START, ADMIN_PASSWORD);
  for (const p of [person("admin", "x"), person("tabletop-portal", "x"), { uid: "tabletop-portal", name: "x", admin: true }, { uid: "Admin", name: "x", admin: true }]) {
    assert.equal(cookies.session(cookies.issueSession(p).split(";")[0]!), undefined, JSON.stringify(p));
  }
});

test("a Directory admin who left the admin groups is signed out at the refresh; the emergency admin never is", async () => {
  const left: [string, number, boolean][] = [];
  let gone = false;
  const members: MemberGate = {
    left: (uid, iat, admin) => {
      left.push([uid, iat, admin]);
      return gone && uid === "carol";
    },
    watch: () => undefined,
  };
  const { app, logs } = setup({ cfg: { adminGroups: ["fleet-admins"] }, members });
  const carol = await signIn(app, "carol");
  const admin = await signInAdmin(app);
  assert.equal((await get(app, carol, "/admin")).statusCode, 200);
  assert.ok(left.some(([uid, , a]) => uid === "carol" && a), "the gate was not asked about carol as an admin");
  gone = true;
  const res = await get(app, carol, "/admin");
  assert.equal(res.statusCode, 303);
  assert.equal(res.headers.location, "/signin?notice=left-admins");
  assert.match((await get(app, undefined, "/signin?notice=left-admins")).body, /You are no longer an admin\./);
  assert.match(cookieLine(res, "tt")!, /Max-Age=0/);
  assert.ok(logs.includes("session: carol is no longer in an admin group; signed out"), logs.join("\n"));
  assert.equal((await get(app, admin, "/admin")).statusCode, 200);
  assert.ok(!left.some(([uid]) => uid === "admin"), "the gate was asked about the emergency admin");
});

test("a Directory admin may create a campaign; the Directory is asked whether they may still come in", async () => {
  const asked: string[] = [];
  const { app, campaigns } = setup({
    cfg: { adminGroups: ["fleet-admins"] },
    auth: {
      ldapAccess: async (_cfg, _access, uid) => {
        asked.push(uid);
        return { member: false, admin: uid === "carol" };
      },
    },
  });
  const carol = await signIn(app, "carol");
  assert.match((await get(app, carol, "/")).body, /action="\/campaigns"/);
  assert.equal((await post(app, carol, "/campaigns", { title: "Carol's" })).statusCode, 303);
  assert.deepEqual(asked, ["carol"]);
  assert.equal(campaigns.list()[0]?.owner, "carol");
});

test("a Directory admin sees Join on a running campaign; the emergency admin does not", async () => {
  const { app, views } = setup({ cfg: { adminGroups: ["fleet-admins"] } });
  const alice = await signIn(app, "alice");
  const id = await newCampaign(app, alice, "Running");
  views[0]!.campaignId = id;
  const join = new RegExp(`action="/campaigns/${id}/join"`);
  assert.match((await get(app, await signIn(app, "carol"), "/")).body, join);
  assert.doesNotMatch((await get(app, await signInAdmin(app), "/")).body, join);
});

test("a Directory admin passes Join's admin check; the emergency admin is refused there", async () => {
  const s = setup({ cfg: { adminGroups: ["fleet-admins"] } });
  const alice = await signIn(s.app, "alice");
  const id = await newCampaign(s.app, alice, "Running");
  s.views[0]!.campaignId = id;
  // The stub manager has no table objects, so a Join that passes the checks stops at "Not running".
  const carol = await post(s.app, await signIn(s.app, "carol"), `/campaigns/${id}/join`);
  assert.equal(carol.statusCode, 409, carol.body);
  const admin = await post(s.app, await signInAdmin(s.app), `/campaigns/${id}/join`);
  assert.equal(admin.statusCode, 403);
  assert.match(admin.body, /The emergency admin does not play/);
});

test("the admin page names the admin groups and the ones the Directory does not have", async () => {
  const status = adminOps.status();
  const { app } = setup({
    cfg: { adminGroups: ["fleet-admins", "ops"] },
    admin: { status: () => ({ ...status, membership: { at: "2026-12-21T10:00:00.000Z", missing: ["ops"] } }) },
  });
  const page = (await get(app, await signIn(app, "carol"), "/admin")).body;
  assert.match(page, /Admin groups: fleet-admins, ops\./);
  assert.match(page, /Not found in the Directory, counted as empty: ops\./);
  const none = setup({ cfg: { adminGroups: [] } });
  assert.match((await get(none.app, await signInAdmin(none.app), "/admin")).body, /Admin groups: none; only the emergency admin is an admin\./);
});

test("the stylesheet needs no session", async () => {
  const { app } = setup();
  const res = await get(app, undefined, "/style.css");
  assert.equal(res.statusCode, 200);
  assert.match(String(res.headers["content-type"]), /^text\/css/);
});

test("every pattern the stylesheet names is served same-origin as SVG, without a session; others are 404", async () => {
  const { app } = setup();
  const css = (await get(app, undefined, "/style.css")).body;
  const named = [...css.matchAll(/url\((\/pattern-[a-z]+\.svg)\)/g)].map((m) => m[1]!);
  assert.deepEqual([...new Set(named)].sort(), ["/pattern-band.svg", "/pattern-corner.svg", "/pattern-knot.svg", "/pattern-seal.svg", "/pattern-vignette.svg"]);
  assert.doesNotMatch(css, /url\((?!\/pattern-)/, "the stylesheet loads something else");
  for (const path of named) {
    const res = await get(app, undefined, path);
    assert.equal(res.statusCode, 200, path);
    assert.equal(res.headers["content-type"], "image/svg+xml", path);
    assert.match(String(res.headers["content-security-policy"]), /default-src 'none'/, path);
    assert.match(res.body, /^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg"/, path);
  }
  for (const path of ["/pattern-nope.svg", "/pattern-seal.svgz", "/pattern-SEAL.svg", "/pattern-constructor.svg", "/pattern-.svg"]) {
    assert.equal((await get(app, undefined, path)).statusCode, 404, path);
  }
});

// --- people.json

test("People keeps the people who signed in, newest name wins, reserved uids never", () => {
  const root = mkdtempSync(resolve(tmpdir(), "people-"));
  const layout = ensureLayout(resolve(root, "data"), resolve(root, "cache"));
  const people = new People(layout);
  people.record(person("bob", "Bob"), new Date(START));
  people.record(person("alice", "Alice"), new Date(START));
  people.record(person("bob", "Bob B"), new Date(START + 1000));
  people.record(person("admin", "Admin"), new Date(START));
  people.record(person("__proto__", "Proto"), new Date(START));
  const again = new People(layout);
  assert.deepEqual(again.list().map((p) => p.uid).sort(), ["__proto__", "alice", "bob"]);
  assert.equal(again.name("bob"), "Bob B");
  assert.equal(again.name("admin"), undefined);
  const saved = JSON.parse(readFileSync(resolve(layout.portal, "people.json"), "utf8"));
  assert.equal(saved.bob.seen, new Date(START + 1000).toISOString());
});

// --- brand

const BRAND_FILES: [string, RegExp][] = [
  ["icon.svg", /^image\/svg\+xml/],
  ["icon-512.png", /^image\/png$/],
  ["logo-light.svg", /^image\/svg\+xml/],
  ["logo-dark.svg", /^image\/svg\+xml/],
];

test("the brand files are served with their type, a day's caching and the security headers, without a session", async () => {
  const { app } = setup();
  for (const [name, type] of BRAND_FILES) {
    const res = await get(app, undefined, `/brand/${name}`);
    assert.equal(res.statusCode, 200, name);
    assert.match(String(res.headers["content-type"]), type, name);
    assert.equal(res.headers["cache-control"], "public, max-age=86400", name);
    assert.match(String(res.headers["content-security-policy"]), /default-src 'none'/, name);
    assert.equal(res.headers["x-content-type-options"], "nosniff", name);
    assert.equal(res.headers["set-cookie"], undefined, name);
    assert.deepEqual(res.rawPayload, readFileSync(resolve(import.meta.dirname, "../assets/brand", name)), name);
  }
  assert.equal((await get(app, undefined, "/brand/banner.svg")).statusCode, 404);
  assert.equal((await get(app, undefined, "/brand/..%2fpackage.json")).statusCode, 404);
});

test("every page carries the favicon, the touch icon and the logo for light and dark", async () => {
  const { app } = setup();
  const alice = await signIn(app, "alice");
  for (const [who, url] of [[undefined, "/signin"], [alice, "/"], [alice, "/nothing-here"]] as const) {
    const body = (await get(app, who, url)).body;
    assert.match(body, /<link rel="icon" type="image\/svg\+xml" href="\/brand\/icon.svg">/, url);
    assert.match(body, /<link rel="apple-touch-icon" href="\/brand\/icon-512.png">/, url);
    assert.match(
      body,
      /<picture><source media="\(prefers-color-scheme: dark\)" srcset="\/brand\/logo-dark.svg"><img src="\/brand\/logo-light.svg" alt="tabletop by Grethel Labs"><\/picture>/,
      url,
    );
  }
});

test("the brand is read from the package root, not the working directory", () => {
  assert.equal(resolve(fileURLToPath(BRAND_DIR)), resolve(import.meta.dirname, "../assets/brand"));
  const cwd = process.cwd();
  process.chdir(tmpdir());
  try {
    const logs: string[] = [];
    const brand = readBrand(undefined, (l) => logs.push(l));
    assert.deepEqual([...brand.keys()].sort(), BRAND_FILES.map(([n]) => n).sort());
    assert.deepEqual(logs, []);
  } finally {
    process.chdir(cwd);
  }
});

test("without the brand folder pages have no logo or favicon, after one log line", async () => {
  const logs: string[] = [];
  const brand = readBrand(resolve(mkdtempSync(resolve(tmpdir(), "brand-")), "missing"), (l) => logs.push(l));
  assert.equal(brand.size, 0);
  assert.equal(logs.length, 1);
  assert.match(logs[0]!, /^brand: /);
  const { app } = setup({ brand });
  const page = (await get(app, undefined, "/signin")).body;
  assert.doesNotMatch(page, /\/brand\//);
  assert.match(page, /<strong>Tabletop<\/strong>/);
  assert.equal((await get(app, undefined, "/brand/icon.svg")).statusCode, 404);
});

test("a missing logo-dark leaves the light logo alone; one log line names the file", async () => {
  const dir = mkdtempSync(resolve(tmpdir(), "brand-"));
  for (const name of ["icon.svg", "icon-512.png", "logo-light.svg"]) {
    writeFileSync(resolve(dir, name), readFileSync(resolve(import.meta.dirname, "../assets/brand", name)));
  }
  const logs: string[] = [];
  const brand = readBrand(dir, (l) => logs.push(l));
  assert.equal(logs.length, 1);
  assert.match(logs[0]!, /logo-dark\.svg/);
  const { app } = setup({ brand });
  const page = (await get(app, undefined, "/signin")).body;
  assert.match(page, /<picture><img src="\/brand\/logo-light.svg" alt="tabletop by Grethel Labs"><\/picture>/);
  assert.doesNotMatch(page, /logo-dark/);
});

// --- tables that cannot be loaded

test("the home page shows busy, over-memory and not-set-up tables and offers none of them for a load", async () => {
  const { app } = setup({
    views: [
      { n: 1, users: 0 },
      { n: 2, users: 0, blocked: "busy" },
      { n: 3, users: 0, blocked: "memory" },
      { n: 4, users: 0, blocked: "setup" },
    ],
  });
  const alice = await signIn(app, "alice");
  await newCampaign(app, alice, "Lost Mine");
  const body = (await get(app, alice, "/")).body;
  assert.match(body, /<td>Table 2<\/td><td><span class="badge warn">Held by a process the portal did not start<\/span><\/td>/);
  assert.match(body, /<td>Table 3<\/td><td><span class="badge warn">Not enough memory<\/span><\/td>/);
  assert.match(body, /<td>Table 4<\/td><td><span class="badge warn">Not ready yet<\/span><\/td>/);
  const options = [...body.matchAll(/<option value="(\d+)"/g)].map((m) => m[1]);
  assert.deepEqual(options, ["1"]);
});

test("the home page shows tables that are loading or stopping and offers neither for a load", async () => {
  const { app } = setup({
    views: [
      { n: 1, users: 0 },
      { n: 2, users: 0, blocked: "loading" },
      { n: 3, users: 0, blocked: "stopping" },
    ],
  });
  const alice = await signIn(app, "alice");
  await newCampaign(app, alice, "Lost Mine");
  const body = (await get(app, alice, "/")).body;
  assert.match(body, /<td>Table 2<\/td><td><span class="badge warn">Loading a campaign<\/span><\/td>/);
  assert.match(body, /<td>Table 3<\/td><td><span class="badge warn">Unloading<\/span><\/td>/);
  const options = [...body.matchAll(/<option value="(\d+)"/g)].map((m) => m[1]);
  assert.deepEqual(options, ["1"]);
});

test("the table picker starts on the first free table; with none free, on the first in use", async () => {
  const pick = async (views: TableView[]) => {
    const { app } = setup({ views });
    const alice = await signIn(app, "alice");
    await newCampaign(app, alice, "Lost Mine");
    const body = (await get(app, alice, "/")).body;
    return {
      options: [...body.matchAll(/<option value="(\d+)"/g)].map((m) => m[1]),
      selected: [...body.matchAll(/<option value="(\d+)" selected>/g)].map((m) => m[1]),
    };
  };
  assert.deepEqual(await pick([{ n: 1, users: 1, campaignId: "c-other" }, { n: 2, users: 0 }, { n: 3, users: 0 }]), {
    options: ["1", "2", "3"],
    selected: ["2"],
  });
  assert.deepEqual(await pick([{ n: 1, users: 1, campaignId: "c-other" }, { n: 2, users: 0, campaignId: "c-third" }]), {
    options: ["1", "2"],
    selected: [],
  });
});

// --- minor fixes

test("the admin, who never plays, sees no Join button; a member does", async () => {
  const { app, views } = setup();
  const alice = await signIn(app, "alice");
  const id = await newCampaign(app, alice, "Lost Mine");
  views[0]!.campaignId = id;
  assert.match((await get(app, alice, "/")).body, new RegExp(`action="/campaigns/${id}/join"`));
  const admin = await signInAdmin(app);
  const body = (await get(app, admin, "/")).body;
  assert.match(body, /Lost Mine/);
  assert.doesNotMatch(body, /\/join"/);
});

test("a new admin password ends the admin's sessions; people's sessions stay", async () => {
  const one = setup();
  const alice = await signIn(one.app, "alice");
  const admin = await signInAdmin(one.app);
  assert.equal((await get(one.app, admin, "/admin")).statusCode, 200);
  const two = setup({ cfg: { adminPassword: "another-admin-password-0123" } });
  assert.equal((await get(two.app, admin, "/admin")).headers.location, "/signin");
  assert.equal((await get(two.app, admin, "/")).headers.location, "/signin");
  assert.equal((await get(two.app, alice, "/")).statusCode, 200);
});

test("home shows the table notice the proxy sends a refused browser to; unknown notices show nothing", async () => {
  const { app } = setup();
  const alice = await signIn(app, "alice");
  assert.match((await get(app, alice, "/?notice=table")).body, /<p class="notice info">The table was unloaded or you are not let in; join again from here\.<\/p>/);
  assert.doesNotMatch((await get(app, alice, "/?notice=%3Cb%3E")).body, /class="notice"/);
});
