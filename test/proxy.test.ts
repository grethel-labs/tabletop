// The gated proxy under /play/<n>/ and the one-click Join, against two fake Foundry tables behind
// a listening portal. Campaign X runs on table 1, campaign Y on table 2.
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import type { FastifyInstance } from "fastify";
import { io } from "socket.io-client";
import { type Campaign, CampaignStore } from "../src/campaigns.ts";
import type { Config } from "../src/config.ts";
import { serverJoin } from "../src/foundry/live.ts";
import { Table } from "../src/foundry/table.ts";
import { foundryUserId, syncStopped } from "../src/foundry/users.ts";
import { ensureLayout, type Layout } from "../src/layout.ts";
import { People } from "../src/people.ts";
import type { AdminOps, AuthOps, MemberGate, TableOps } from "../src/ports.ts";
import { foundryRole, type Person } from "../src/rules.ts";
import { buildServer } from "../src/web/server.ts";
import { Cookies } from "../src/web/session.ts";
import { trustOf } from "../src/web/trust.ts";
import { FAKE_FOUNDRY } from "./helpers/foundry-dir.ts";

// The fake logs the headers that reach it (test/fixtures/fake-foundry/main.js).
process.env.FAKE_FOUNDRY_LOG_HEADERS = "1";

const RELEASE = { dir: FAKE_FOUNDRY, build: "14.371" };
const KEY = "portal-key-for-the-proxy-tests";
const FORM = "application/x-www-form-urlencoded";

const person = (uid: string, name: string): Person => ({ uid, name, admin: false });
const alice = person("alice", "Alice");
const bob = person("bob", "Bob");
const carol = person("carol", "Carol");
const ADMIN: Person = { uid: "admin", name: "Admin", admin: true };

// A small browser-like cookie jar (the spike's): keyed by name and path, sends the longest path first.
class Jar {
  #cookies = new Map<string, { name: string; value: string; path: string }>();
  add(line: string): void {
    const [pair, ...attrs] = line.split(";").map((s) => s.trim());
    const [name, value] = [pair!.slice(0, pair!.indexOf("=")), pair!.slice(pair!.indexOf("=") + 1)];
    const path = attrs.find((a) => a.toLowerCase().startsWith("path="))?.slice(5) ?? "/";
    this.#cookies.set(`${name}|${path}`, { name, value, path });
  }
  header(url: string): string {
    const path = new URL(url).pathname;
    return [...this.#cookies.values()]
      .filter((c) => path === c.path.replace(/\/$/, "") || path.startsWith(c.path.endsWith("/") ? c.path : `${c.path}/`))
      .sort((a, b) => b.path.length - a.path.length)
      .map((c) => `${c.name}=${c.value}`)
      .join("; ");
  }
  async fetch(url: string, init: RequestInit = {}): Promise<Response> {
    const headers = new Headers(init.headers);
    const cookie = this.header(url);
    if (cookie) headers.set("cookie", cookie);
    const res = await fetch(url, { ...init, headers, redirect: "manual" });
    for (const line of res.headers.getSetCookie()) this.add(line);
    return res;
  }
}

interface Portal {
  app: FastifyInstance;
  origin: string;
  logs: string[];
}

let root: string;
let layout: Layout;
let campaigns: CampaignStore;
let x: Campaign;
let y: Campaign;
let z: Campaign;
const tables = new Map<number, { table: Table; campaignId?: string }>();
const portals: Portal[] = [];
let portal: Portal;
let trustedPortal: Portal;
const cookies = new Cookies(KEY, false, Date.now, "admin-password-for-the-proxy-tests");

// Foundry sessions join handed out: "<n> <session>" to the uid, as the table manager keeps them.
const handed = new Map<string, string>();

const ops: TableOps = {
  views: async () => [...tables].map(([n, t]) => ({ n, campaignId: t.campaignId, users: 0 })),
  loaded: (n) => tables.get(n)?.campaignId,
  table: (n) => tables.get(n)?.table,
  load: async () => assert.fail("load is not part of these tests"),
  unload: async () => assert.fail("unload is not part of these tests"),
  memberChanged: async () => undefined,
  deleteIfUnloaded: async () => assert.fail("delete is not part of these tests"),
  join: async (p, campaignId, n) => {
    const session = await serverJoin(tables.get(n)!.table, p.uid, campaignId, KEY);
    handed.set(`${n} ${session}`, p.uid);
    return session;
  },
  playerOf: (n, session) => handed.get(`${n} ${session}`),
  watch: () => undefined,
};

const unstubbed = async (): Promise<never> => {
  throw new Error("sign-in is not part of these tests");
};
const auth: AuthOps = { ldapSignIn: unstubbed, ldapMembers: unstubbed, ldapAccess: unstubbed, oidcStart: unstubbed, oidcFinish: unstubbed, admitOidc: unstubbed };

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

function config(over: Partial<Config> = {}): Config {
  return {
    dataDir: resolve(root, "data"),
    cacheDir: resolve(root, "cache"),
    port: 8080,
    foundryVersion: "14.371",
    licenseKeys: ["FAKEKEY00000000000000001", "FAKEKEY00000000000000002"],
    group: "tabletop",
    // Only the scheme matters to the proxy: it becomes X-Forwarded-Proto.
    publicUrl: "http://tabletop.test",
    signIn: [],
    adminPassword: "admin-password-for-the-proxy-tests",
    portalKey: KEY,
    trustedProxies: [],
    adminGroups: [],
    membershipRefreshMinutes: 15,
    dnd5e: { tag: "release-6.1.2", sha256: "x", size: 1 },
    ...over,
  };
}

function build(over: Partial<Config> = {}, members?: MemberGate): { app: FastifyInstance; logs: string[] } {
  const logs: string[] = [];
  const app = buildServer({ cfg: config(over), layout, campaigns, tables: ops, auth, people: new People(layout), admin: adminOps, members, clock: Date.now, log: (l) => logs.push(l) });
  return { app, logs };
}

async function listen(over: Partial<Config> = {}, members?: MemberGate): Promise<Portal> {
  const { app, logs } = build(over, members);
  await app.listen({ host: "127.0.0.1", port: 0 });
  const { port } = app.server.address() as AddressInfo;
  const p = { app, origin: `http://127.0.0.1:${port}`, logs };
  portals.push(p);
  return p;
}

// A jar signed in to the portal as p, and the CSRF token of that session.
function signedIn(p: Person): { jar: Jar; csrf: string } {
  const jar = new Jar();
  const line = cookies.issueSession(p);
  jar.add(line);
  const csrf = cookies.session(line.split(";")[0])!.csrf;
  return { jar, csrf };
}

async function join(at: Portal, jar: Jar, csrf: string, c: Campaign): Promise<Response> {
  return jar.fetch(`${at.origin}/campaigns/${c.id}/join`, {
    method: "POST",
    headers: { "content-type": FORM },
    body: new URLSearchParams({ csrf }).toString(),
  });
}

async function start(n: number, c: Campaign): Promise<void> {
  const desired = Object.entries(c.members).map(([uid, role]) => ({
    uid,
    name: [alice, bob, carol].find((p) => p.uid === uid)!.name,
    role: role === "removed" ? (0 as const) : foundryRole(role),
  }));
  await syncStopped(resolve(layout.campaigns, c.id, "world"), c.id, KEY, desired);
  // A license.json the fake takes as signed (it trusts any signature).
  const config = resolve(layout.tables, String(n), "Config");
  mkdirSync(config, { recursive: true });
  writeFileSync(
    resolve(config, "license.json"),
    JSON.stringify({ host: "test", license: `FAKEKEY0000000000000000${n}`, version: "11.293", time: new Date(), signature: "fake" }),
  );
  const table = new Table(n, layout, RELEASE, KEY, { readyMs: 20_000 });
  await table.start(c.id);
  tables.set(n, { table, campaignId: c.id });
}

// The requests that reached the fake on table n: the target exactly as forwarded, and the headers.
function arrivals(n: number): { target: string; headers: Record<string, unknown> }[] {
  const out = [];
  for (const line of tables.get(n)!.table.log(1_000)) {
    const m = /fake-headers \S+ \S+ ("(?:[^"\\]|\\.)*") (\{.*\})$/.exec(line);
    if (m) out.push({ target: JSON.parse(m[1]!) as string, headers: JSON.parse(m[2]!) as Record<string, unknown> });
  }
  return out;
}

// The request to table n that carried x-test-mark: mark. The fake's log arrives over a pipe, so
// the line may come a moment after the answer.
async function arrival(n: number, mark: string): Promise<{ target: string; headers: Record<string, unknown> }> {
  const deadline = Date.now() + 5_000;
  for (;;) {
    const found = arrivals(n).find((a) => a.headers["x-test-mark"] === mark);
    if (found) return found;
    if (Date.now() > deadline) return assert.fail(`no request marked ${mark} reached table ${n}`);
    await new Promise((r) => setTimeout(r, 50));
  }
}

const reached = async (n: number, mark: string): Promise<Record<string, unknown>> => (await arrival(n, mark)).headers;

const UPGRADE_HEADERS = {
  connection: "Upgrade",
  upgrade: "websocket",
  "sec-websocket-version": "13",
  "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==",
};

// A request written byte for byte on a raw socket, so the client normalizes nothing (fetch and
// http.request would). Gives the status the portal answered with, or 0 if it only closed.
function rawRequest(at: Portal, target: string, headers: Record<string, string>): Promise<number> {
  const { port } = at.app.server.address() as AddressInfo;
  return new Promise((done) => {
    const socket = net.connect(port, "127.0.0.1");
    let data = "";
    socket.setEncoding("latin1");
    socket.on("data", (d: string) => {
      data += d;
      const m = /^HTTP\/1\.1 (\d{3})/.exec(data);
      if (m) {
        socket.destroy();
        done(Number(m[1]));
      }
    });
    socket.on("error", () => done(0));
    socket.on("close", () => done(0));
    const lines = [`GET ${target} HTTP/1.1`, `Host: 127.0.0.1:${port}`, ...Object.entries(headers).map(([k, v]) => `${k}: ${v}`)];
    socket.write(`${lines.join("\r\n")}\r\n\r\n`, "latin1");
  });
}

// An upgrade request: the status line the portal answered with (101 when it went through).
function upgrade(at: Portal, path: string, headers: Record<string, string>): Promise<number> {
  const { port } = at.app.server.address() as AddressInfo;
  return new Promise((done, fail) => {
    const req = http.request({
      host: "127.0.0.1",
      port,
      path,
      headers: {
        connection: "Upgrade",
        upgrade: "websocket",
        "sec-websocket-version": "13",
        "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==",
        origin: at.origin,
        ...headers,
      },
    });
    req.on("upgrade", (res, socket) => {
      socket.destroy();
      done(res.statusCode ?? 0);
    });
    req.on("response", (res) => {
      res.resume();
      done(res.statusCode ?? 0);
    });
    req.on("error", fail);
    req.end();
  });
}

const SOCKET_IO = "socket.io/?EIO=4&transport=websocket";

before(async () => {
  root = mkdtempSync(resolve(tmpdir(), "proxy-"));
  layout = ensureLayout(resolve(root, "data"), resolve(root, "cache"));
  const system = resolve(layout.shared.systems, "dnd5e");
  mkdirSync(system, { recursive: true });
  writeFileSync(resolve(system, "system.json"), JSON.stringify({ id: "dnd5e", version: "6.1.2" }));
  campaigns = new CampaignStore(layout, { coreVersion: "14.371", systemVersion: "6.1.2" });
  // X: alice and carol. Y: bob and alice. Z: alice, loaded nowhere.
  x = campaigns.create("Campaign X", "alice");
  campaigns.update(x.id, { members: { alice: "gm", carol: "player" } });
  x = campaigns.get(x.id)!;
  y = campaigns.create("Campaign Y", "bob");
  campaigns.update(y.id, { members: { bob: "gm", alice: "player" } });
  y = campaigns.get(y.id)!;
  z = campaigns.create("Campaign Z", "alice");
  await start(1, x);
  await start(2, y);
  portal = await listen();
  trustedPortal = await listen({ trustedProxies: ["127.0.0.1"] });
});

after(async () => {
  for (const p of portals) await p.app.close();
  for (const { table } of tables.values()) await table.stop();
});

test("trusted proxies: addresses and ranges, IPv4 peers on a dual-stack socket, nothing when the list is empty", () => {
  const trusted = trustOf(["10.0.0.0/8", "192.0.2.7", "2001:db8::/32"]);
  assert.equal(trusted("10.1.2.3"), true);
  assert.equal(trusted("::ffff:10.1.2.3"), true);
  assert.equal(trusted("192.0.2.7"), true);
  assert.equal(trusted("192.0.2.8"), false);
  assert.equal(trusted("2001:db8::1"), true);
  assert.equal(trusted("2001:db9::1"), false);
  assert.equal(trusted("11.0.0.1"), false);
  assert.equal(trusted(undefined), false);
  assert.equal(trusted("not an address"), false);
  assert.equal(trustOf([])("127.0.0.1"), false);
});

test("a member joins with one click and plays: 303 to the game, the session cookie on /play/1/", { timeout: 30_000 }, async () => {
  const { jar, csrf } = signedIn(carol);
  // Before the join Foundry sends her to its join page and sets a fresh session on Path=/: the
  // proxy moves it under the table's prefix.
  const first = await jar.fetch(`${portal.origin}/play/1/game`);
  assert.equal(first.status, 302);
  const fresh = first.headers.getSetCookie();
  assert.ok(fresh.length > 0, "Foundry set no cookie");
  for (const line of fresh) assert.match(line, /; Path=\/play\/1\/(;|$)/, `a table cookie left its prefix: ${line.split("=")[0]}`);

  const res = await join(portal, jar, csrf, x);
  assert.equal(res.status, 303);
  assert.equal(res.headers.get("location"), "/play/1/game");
  const lines = res.headers.getSetCookie();
  assert.equal(lines.length, 1, `cookies set: ${lines.map((l) => l.split("=")[0]).join(", ")}`);
  assert.match(lines[0]!, /^session=[A-Za-z0-9]+; Path=\/play\/1\/; HttpOnly; SameSite=Strict$/);

  const game = await jar.fetch(`${portal.origin}/play/1/game`);
  assert.equal(game.status, 200, `game answered ${game.status} ${game.headers.get("location") ?? ""}`);
  assert.match(await game.text(), new RegExp(`data-user="${foundryUserId("carol")}"`));
  for (const line of game.headers.getSetCookie()) assert.match(line, /Path=\/play\/1\//, "a table cookie left its prefix");
  assert.ok(!portal.logs.some((l) => l.includes(lines[0]!.split(";")[0]!.slice(8))), "the session value was logged");
});

test("on https the join cookie is Secure", { timeout: 30_000 }, async () => {
  const { app } = build({ publicUrl: "https://tabletop.test" });
  try {
    const { jar, csrf } = signedIn(carol);
    const res = await app.inject({
      method: "POST",
      url: `/campaigns/${x.id}/join`,
      headers: { cookie: jar.header("https://tabletop.test/"), "content-type": FORM },
      payload: new URLSearchParams({ csrf }).toString(),
    });
    assert.equal(res.statusCode, 303);
    assert.match(String(res.headers["set-cookie"]), /^session=[A-Za-z0-9]+; Path=\/play\/1\/; HttpOnly; SameSite=Strict; Secure$/);
  } finally {
    await app.close();
  }
});

test("join is refused: without the form's token, for a campaign not loaded, for a non-member, for the admin", { timeout: 30_000 }, async () => {
  const { jar } = signedIn(alice);
  assert.equal((await join(portal, jar, "wrong", x)).status, 403, "join without the CSRF token");
  const a = signedIn(alice);
  assert.equal((await join(portal, a.jar, a.csrf, z)).status, 409, "join of a campaign that runs nowhere");
  const c = signedIn(carol);
  assert.equal((await join(portal, c.jar, c.csrf, y)).status, 404, "carol joined a campaign she is not in");
  const admin = signedIn(ADMIN);
  const res = await join(portal, admin.jar, admin.csrf, x);
  assert.equal(res.status, 403, "the emergency admin joined as a player");
  assert.deepEqual(res.headers.getSetCookie().filter((l) => l.startsWith("session=")), []);
});

test("a member of campaign X gets 403 on table 2 while Y runs there, also for a socket.io upgrade", { timeout: 30_000 }, async () => {
  const { jar, csrf } = signedIn(carol);
  assert.equal((await join(portal, jar, csrf, x)).status, 303);
  assert.equal((await jar.fetch(`${portal.origin}/play/2/game`)).status, 403);
  assert.equal((await jar.fetch(`${portal.origin}/play/2/join`)).status, 403);
  const cookie = jar.header(`${portal.origin}/play/2/socket.io/`);
  assert.equal(await upgrade(portal, `/play/2/${SOCKET_IO}`, { cookie }), 403);
  // The same upgrade on her own table goes through.
  assert.equal(await upgrade(portal, `/play/1/${SOCKET_IO}`, { cookie: jar.header(`${portal.origin}/play/1/socket.io/`) }), 101);
});

test("someone who left the group gets 403 at the table, and the portal closes their open socket", { timeout: 30_000 }, async () => {
  const gone = new Set<string>();
  const watchers: (() => void)[] = [];
  const at = await listen({}, { left: (uid) => gone.has(uid), watch: (fn) => void watchers.push(fn) });
  const { jar, csrf } = signedIn(carol);
  assert.equal((await join(at, jar, csrf, x)).status, 303);
  const socket = io(at.origin, {
    path: "/play/1/socket.io",
    transports: ["websocket"],
    upgrade: false,
    reconnection: false,
    extraHeaders: { cookie: jar.header(`${at.origin}/play/1/socket.io/`), origin: at.origin },
  });
  try {
    const user = await new Promise<string | null>((ok, fail) => {
      socket.once("session", (s: { userId: string | null } | null) => ok(s?.userId ?? null));
      socket.once("connect_error", fail);
    });
    assert.equal(user, foundryUserId("carol"));
    const closed = new Promise<string>((done) => socket.once("disconnect", (reason) => done(reason)));
    // Carol is still in campaign X; only the group says she left.
    gone.add("carol");
    for (const fn of watchers) fn();
    assert.equal(await Promise.race([closed, new Promise((r) => setTimeout(() => r("open"), 3_000))]), "transport close");
    assert.equal((await jar.fetch(`${at.origin}/play/1/game`)).status, 403);
    assert.equal(await upgrade(at, `/play/1/${SOCKET_IO}`, { cookie: jar.header(`${at.origin}/play/1/socket.io/`) }), 403);
    assert.ok(at.logs.some((l) => l.includes("carol")), at.logs.join("\n"));
  } finally {
    socket.close();
  }
});

test("a browser's page request the gate refuses goes back home with a notice; other requests and upgrades keep 403", { timeout: 30_000 }, async () => {
  const page = { accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8" };
  const { jar, csrf } = signedIn(carol);
  assert.equal((await join(portal, jar, csrf, x)).status, 303);
  for (const path of ["/play/1/join", "/play/1/setup", "/play/2/game", "/play/2/join"]) {
    const res = await jar.fetch(`${portal.origin}${path}`, { headers: page });
    assert.equal(res.status, 303, `${path} answered ${res.status}`);
    assert.equal(res.headers.get("location"), "/?notice=table", path);
  }
  assert.equal((await fetch(`${portal.origin}/play/1/game`, { headers: page, redirect: "manual" })).headers.get("location"), "/?notice=table");
  assert.equal((await jar.fetch(`${portal.origin}/play/1/join`)).status, 403, "a request that is not for a page");
  const post = await jar.fetch(`${portal.origin}/play/1/join`, { method: "POST", headers: { ...page, "content-type": FORM }, body: "action=join" });
  assert.equal(post.status, 403);
  assert.equal(await upgrade(portal, `/play/2/${SOCKET_IO}`, { ...page, cookie: jar.header(`${portal.origin}/play/2/socket.io/`) }), 403);
  // Her own game still loads.
  assert.equal((await jar.fetch(`${portal.origin}/play/1/game`, { headers: page })).status, 200);
});

test("without a portal session every /play request and upgrade gets 403", { timeout: 30_000 }, async () => {
  assert.equal((await fetch(`${portal.origin}/play/1/game`, { redirect: "manual" })).status, 403);
  assert.equal((await fetch(`${portal.origin}/play/1`, { redirect: "manual" })).status, 403);
  assert.equal(await upgrade(portal, `/play/1/${SOCKET_IO}`, {}), 403);
});

test("joining table 1 and then table 2 keeps both sessions in one jar", { timeout: 30_000 }, async () => {
  const { jar, csrf } = signedIn(alice);
  assert.equal((await join(portal, jar, csrf, x)).status, 303);
  assert.equal((await join(portal, jar, csrf, y)).status, 303);
  for (const n of [1, 2]) {
    const game = await jar.fetch(`${portal.origin}/play/${n}/game`);
    assert.equal(game.status, 200, `table ${n} game: ${game.status} ${game.headers.get("location") ?? ""}`);
    assert.match(await game.text(), new RegExp(`data-user="${foundryUserId("alice")}"`));
  }
});

test("Foundry's join, setup, auth and license pages are closed to players; the admin reaches only setup", { timeout: 30_000 }, async () => {
  const { jar, csrf } = signedIn(carol);
  assert.equal((await join(portal, jar, csrf, x)).status, 303);
  for (const path of ["setup", "join", "auth", "license", "Setup", "JOIN/", "setup?x=1"]) {
    const res = await jar.fetch(`${portal.origin}/play/1/${path}`);
    assert.equal(res.status, 403, `/play/1/${path} answered ${res.status} for a player`);
  }
  const post = await jar.fetch(`${portal.origin}/play/1/join`, {
    method: "POST",
    headers: { origin: portal.origin, "content-type": FORM },
    body: new URLSearchParams({ action: "join", userId: foundryUserId("carol"), password: "x" }).toString(),
  });
  assert.equal(post.status, 403);

  const admin = signedIn(ADMIN);
  // With a world running, Foundry sends setup on to join: the request reached the table.
  const setup = await admin.jar.fetch(`${portal.origin}/play/1/setup`);
  assert.equal(setup.status, 302, `setup answered ${setup.status} for the admin`);
  assert.equal(setup.headers.get("location"), "/play/1/join");
  for (const path of ["join", "auth", "license"]) {
    assert.equal((await admin.jar.fetch(`${portal.origin}/play/1/${path}`)).status, 403, `${path} for the admin`);
  }
});

test("Foundry's create, update and quit views are closed to players and to the admin (R29)", { timeout: 30_000 }, async () => {
  const { jar, csrf } = signedIn(carol);
  assert.equal((await join(portal, jar, csrf, x)).status, 303);
  const admin = signedIn(ADMIN);
  for (const path of ["create", "update", "quit", "Create", "UPDATE/", "quit?x=1", "%71uit", "game/../update"]) {
    for (const [who, j] of [["a player", jar], ["the admin", admin.jar]] as const) {
      const res = await j.fetch(`${portal.origin}/play/1/${path}`);
      assert.equal(res.status, 403, `/play/1/${path} answered ${res.status} for ${who}`);
    }
  }
  const post = await jar.fetch(`${portal.origin}/play/1/quit`, { method: "POST", headers: { origin: portal.origin, "content-type": FORM }, body: "" });
  assert.equal(post.status, 403);
  // The game itself still reaches the table.
  assert.equal((await jar.fetch(`${portal.origin}/play/1/game`)).status, 200);
});

// Request targets the HTTP parser takes but WHATWG URL parsing (which http-proxy-3 uses to build
// the forwarded path) rewrites: fragments, backslashes, tab and CR, encoded dots, repeated
// slashes, and climbs above the prefix.
const SNEAKY = [
  "/play/1/setup#x",
  "/play/1/join#",
  "/play/1/license#/",
  "/play/1/Setup#",
  "/play/1/auth#?a=1",
  "/play/1/x/../setup",
  "/play/1/x\\..\\setup",
  "/play/1/\\setup",
  "/play/1/se\ttup",
  "/play/1/set\rup",
  "/play/1/%2e%2e/1/setup",
  "/play/1/.%2e/1/join",
  "/play/1/..%2fsetup",
  "/play/1/x/..%2f..%2fsetup",
  "/play/1//setup",
  "/play/1/%73etup",
  "/play/1/SETUP/",
  "/play/1/..",
  "/play/1/%2e%2e/2/game",
  "/play/1/x/../../2/game",
  "/play/1/../../setup",
];

test("a player gets 400 or 403 for every disguised Foundry page, and the table sees none of them", { timeout: 30_000 }, async () => {
  const { jar, csrf } = signedIn(carol);
  assert.equal((await join(portal, jar, csrf, x)).status, 303);
  const cookie = jar.header(`${portal.origin}/play/1/game`);
  for (const [i, target] of SNEAKY.entries()) {
    const status = await rawRequest(portal, target, { cookie, "x-test-mark": `sneaky-http-${i}`, connection: "close" });
    assert.ok([400, 403].includes(status), `GET ${JSON.stringify(target)} answered ${status} for a player`);
    const up = await rawRequest(portal, target, { cookie, "x-test-mark": `sneaky-upgrade-${i}`, ...UPGRADE_HEADERS });
    assert.ok([400, 403].includes(up), `upgrade ${JSON.stringify(target)} answered ${up} for a player`);
  }
  // A last request that does reach the table: once it is in the log, every earlier one would be.
  assert.equal(await rawRequest(portal, "/play/1/game", { cookie, "x-test-mark": "sneaky-done", connection: "close" }), 200);
  await arrival(1, "sneaky-done");
  for (const n of [1, 2]) {
    const sneaked = arrivals(n).filter((a) => String(a.headers["x-test-mark"]).startsWith("sneaky-") && a.headers["x-test-mark"] !== "sneaky-done");
    assert.deepEqual(sneaked.map((a) => `${a.headers["x-test-mark"]} ${a.target}`), [], `table ${n} saw disguised requests`);
  }
});

test("the proxy forwards exactly the path it checked", { timeout: 30_000 }, async () => {
  const { jar, csrf } = signedIn(carol);
  assert.equal((await join(portal, jar, csrf, x)).status, 303);
  const cookie = jar.header(`${portal.origin}/play/1/game`);
  const cases: [string, string][] = [
    ["/play/1/x/../game", "/play/1/game"],
    ["/play/1/./game?a=1", "/play/1/game?a=1"],
    ["/play/1/x\\..\\game", "/play/1/game"],
    ["/play/1/%2e/game", "/play/1/game"],
  ];
  for (const [i, [target, forwarded]] of cases.entries()) {
    assert.equal(await rawRequest(portal, target, { cookie, "x-test-mark": `exact-${i}`, connection: "close" }), 200, target);
    assert.equal((await arrival(1, `exact-${i}`)).target, forwarded, `${JSON.stringify(target)} was forwarded differently`);
  }
});

test("a refused upgrade from a silent client is closed by the portal", { timeout: 30_000 }, async () => {
  const lone = await listen();
  const { port } = lone.app.server.address() as AddressInfo;
  const connections = (): Promise<number> => new Promise((ok, fail) => lone.app.server.getConnections((e, c) => (e ? fail(e) : ok(c))));
  for (const target of ["/play/1/socket.io/?EIO=4&transport=websocket", "/nowhere", "/play/1/setup#x"]) {
    // allowHalfOpen: the client never answers the portal's FIN with its own.
    const socket = net.connect({ port, host: "127.0.0.1", allowHalfOpen: true });
    let answer = "";
    socket.setEncoding("latin1");
    socket.on("data", (d: string) => (answer += d));
    socket.on("error", () => undefined);
    try {
      await new Promise<void>((ok) => socket.once("connect", () => ok()));
      const headers = Object.entries(UPGRADE_HEADERS).map(([k, v]) => `${k}: ${v}`).join("\r\n");
      socket.write(`GET ${target} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\n${headers}\r\n\r\n`);
      const deadline = Date.now() + 1_000;
      while ((await connections()) > 0 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 25));
      assert.equal(await connections(), 0, `the refused upgrade on ${target} still holds its connection`);
      assert.match(answer, /^HTTP\/1\.1 40[034] /, `no refusal written for ${target}`);
    } finally {
      // Never leave the connection to the portal's close, which would wait for it.
      socket.destroy();
    }
  }
});

test("from an untrusted peer, x-admin-*, x-forwarded-*, forwarded and x-real-ip never reach Foundry", { timeout: 30_000 }, async () => {
  const { jar, csrf } = signedIn(carol);
  assert.equal((await join(portal, jar, csrf, x)).status, 303);
  const forged = {
    "x-admin-user": "admin",
    "x-admin-secret": "let-me-in",
    "x-forwarded-proto": "https",
    "x-forwarded-host": "evil.test",
    "x-forwarded-for": "203.0.113.9",
    forwarded: "for=203.0.113.9;proto=https",
    "x-real-ip": "203.0.113.9",
  };
  assert.equal((await jar.fetch(`${portal.origin}/play/1/game`, { headers: { ...forged, "x-test-mark": "untrusted-http" } })).status, 200);
  const cookie = jar.header(`${portal.origin}/play/1/socket.io/`);
  assert.equal(await upgrade(portal, `/play/1/${SOCKET_IO}`, { cookie, ...forged, "x-test-mark": "untrusted-upgrade" }), 101);

  for (const mark of ["untrusted-http", "untrusted-upgrade"]) {
    const got = await reached(1, mark);
    for (const name of ["x-admin-user", "x-admin-secret", "x-forwarded-host", "x-forwarded-for", "forwarded", "x-real-ip"]) {
      assert.equal(got[name], undefined, `${mark}: ${name} reached Foundry`);
    }
    assert.equal(got["x-forwarded-proto"], "http", `${mark}: X-Forwarded-Proto is not the public URL's`);
    assert.equal(got.host, new URL(portal.origin).host, `${mark}: Host changed`);
    assert.deepEqual(got["cookie-names"], ["session"], `${mark}: the portal's own cookie reached Foundry`);
  }
});

test("from a trusted proxy the forwarded headers pass; x-admin-* still never does", { timeout: 30_000 }, async () => {
  const { jar, csrf } = signedIn(carol);
  assert.equal((await join(trustedPortal, jar, csrf, x)).status, 303);
  const res = await jar.fetch(`${trustedPortal.origin}/play/1/game`, {
    headers: {
      "x-test-mark": "trusted-http",
      "x-admin-user": "admin",
      "x-forwarded-proto": "https",
      "x-forwarded-host": "tabletop.test",
      "x-forwarded-for": "203.0.113.9",
      forwarded: "for=203.0.113.9",
      "x-real-ip": "203.0.113.9",
    },
  });
  assert.equal(res.status, 200);
  const got = await reached(1, "trusted-http");
  assert.equal(got["x-forwarded-host"], "tabletop.test");
  assert.equal(got["x-forwarded-for"], "203.0.113.9");
  assert.equal(got.forwarded, "for=203.0.113.9");
  assert.equal(got["x-real-ip"], "203.0.113.9");
  assert.equal(got["x-forwarded-proto"], "http", "X-Forwarded-Proto comes from the public URL");
  assert.equal(got["x-admin-user"], undefined, "x-admin-user reached Foundry from a trusted proxy");
});

test("(slow) an idle socket through the proxy stays open 75 s", { timeout: 120_000 }, async () => {
  const { jar, csrf } = signedIn(carol);
  assert.equal((await join(portal, jar, csrf, x)).status, 303);
  const socket = io(portal.origin, {
    path: "/play/1/socket.io",
    transports: ["websocket"],
    upgrade: false,
    reconnection: false,
    extraHeaders: { cookie: jar.header(`${portal.origin}/play/1/socket.io/`), origin: portal.origin },
  });
  try {
    const signedInAs = await new Promise<unknown>((ok, fail) => {
      socket.once("session", (s: { userId?: unknown } | null) => ok(s?.userId));
      socket.once("connect_error", (e) => fail(e));
    });
    assert.equal(signedInAs, foundryUserId("carol"), "the socket is not signed in");
    let dropped = "";
    socket.once("disconnect", (reason) => (dropped = reason));
    await new Promise((r) => setTimeout(r, 75_000));
    assert.equal(dropped, "", `socket dropped: ${dropped}`);
    assert.ok(socket.connected, "socket not connected after 75 s idle");
  } finally {
    socket.close();
  }
});
