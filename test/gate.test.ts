// Who stays let in: people who left the group lose their sessions, open WebSockets are checked
// again when the members change, and a Foundry session goes through only for the person it was
// handed to. The real table manager, membership refresh and admin page on the fake Foundry, behind
// a listening portal; the directory is a stub.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import http from "node:http";
import net, { type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { io, type Socket } from "socket.io-client";
import { Admin, controlStatus, PortalLog } from "../src/admin.ts";
import { LdapUnavailable } from "../src/auth/ldap.ts";
import { CampaignStore } from "../src/campaigns.ts";
import type { Config } from "../src/config.ts";
import { JoinRefused, serverJoin } from "../src/foundry/live.ts";
import { foundryUserId, PORTAL_UID } from "../src/foundry/users.ts";
import { ensureLayout } from "../src/layout.ts";
import { Membership } from "../src/membership.ts";
import { People } from "../src/people.ts";
import type { AuthOps } from "../src/ports.ts";
import type { Person } from "../src/rules.ts";
import { TableManager } from "../src/tables.ts";
import { buildServer } from "../src/web/server.ts";
import { FAKE_FOUNDRY } from "./helpers/foundry-dir.ts";

const FORM = "application/x-www-form-urlencoded";
const SECRETS = {
  adminPassword: "admin-password-for-the-gate-tests",
  portalKey: "portal-key-for-the-gate-tests-0123",
  licenseKey: "GATEKEY00000000000000001",
};
const person = (uid: string, name: string): Person => ({ uid, name, admin: false });
const ALICE = person("alice", "Alice");
const BOB = person("bob", "Bob");
const LEFT = "You are no longer a member of the group.";
const WARNING = "the portal could not update the users of the running world";

// A small browser-like cookie jar: keyed by name and path, sends the longest path first; a cookie
// set with Max-Age=0 is gone.
class Jar {
  #cookies = new Map<string, { name: string; value: string; path: string }>();
  add(line: string): void {
    const [pair, ...attrs] = line.split(";").map((s) => s.trim());
    const [name, value] = [pair!.slice(0, pair!.indexOf("=")), pair!.slice(pair!.indexOf("=") + 1)];
    const path = attrs.find((a) => a.toLowerCase().startsWith("path="))?.slice(5) ?? "/";
    if (attrs.some((a) => a.toLowerCase() === "max-age=0")) this.#cookies.delete(`${name}|${path}`);
    else this.#cookies.set(`${name}|${path}`, { name, value, path });
  }
  get(name: string, path: string): string | undefined {
    return this.#cookies.get(`${name}|${path}`)?.value;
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

const csrfOf = (body: string): string => /name="csrf" value="([^"]+)"/.exec(body)?.[1] ?? "";

// The promise's value, or "open" when it has not settled within ms (a socket nobody closed).
const within = <T>(p: Promise<T>, ms = 5_000): Promise<T | "open"> => Promise.race([p, new Promise<"open">((r) => setTimeout(() => r("open"), ms))]);

async function setup() {
  const root = mkdtempSync(resolve(tmpdir(), "gate-"));
  const layout = ensureLayout(resolve(root, "data"), resolve(root, "cache"));
  const system = resolve(layout.shared.systems, "dnd5e");
  mkdirSync(system, { recursive: true });
  writeFileSync(resolve(system, "system.json"), JSON.stringify({ id: "dnd5e", version: "6.1.2" }));
  mkdirSync(resolve(layout.tables, "1/Config"), { recursive: true });
  writeFileSync(
    resolve(layout.tables, "1/Config/license.json"),
    JSON.stringify({ host: "test", license: SECRETS.licenseKey, version: "11.293", time: new Date(), signature: "fake" }),
  );
  const cfg: Config = {
    dataDir: resolve(root, "data"),
    cacheDir: resolve(root, "cache"),
    port: 8080,
    foundryVersion: "14.371",
    licenseKeys: [SECRETS.licenseKey],
    group: "tabletop",
    publicUrl: "http://tabletop.test",
    ldap: { url: "ldaps://ldap.test", ca: "-----BEGIN CERTIFICATE-----", bindDn: "uid=r", bindPassword: "bind-password-for-gate-tests", userBase: "cn=users", groupBase: "cn=groups" },
    ldapSource: "tabletop",
    signIn: ["ldap"],
    adminPassword: SECRETS.adminPassword,
    portalKey: SECRETS.portalKey,
    trustedProxies: [],
    adminGroups: [],
    membershipRefreshMinutes: 15,
    dnd5e: { tag: "release-6.1.2", sha256: "x", size: 1 },
  };
  const store = new CampaignStore(layout, { coreVersion: "14.371", systemVersion: "6.1.2" });
  const people = new People(layout);
  const portalLog = new PortalLog(1000, () => undefined);
  const log = portalLog.line;
  // The directory: who is in the group now, or down.
  const dir: { group: Person[] | "down" } = { group: [ALICE, BOB] };
  const members = async (): Promise<Person[]> => {
    if (dir.group === "down") throw new LdapUnavailable("the directory failed: ConnectionError");
    return dir.group;
  };
  const manager = new TableManager(cfg, layout, { dir: FAKE_FOUNDRY, build: "14.371" }, store, {
    table: { readyMs: 20_000, stopMs: 5_000 },
    memoryMax: () => String(16 * 2 ** 30),
    names: (uid) => people.name(uid),
    log,
  });
  const membership = new Membership(cfg, members, manager, { log });
  const admin = new Admin({ cfg, layout, manager, membership, log: portalLog });
  const unstubbed = async (): Promise<never> => {
    throw new Error("not stubbed");
  };
  const auth: AuthOps = {
    // Everyone signs in with "pw-<uid>" while the group lists them.
    ldapSignIn: async (_cfg, _access, uid, password) => ((await members()).find((p) => p.uid === uid && password === `pw-${uid}`) ?? null),
    ldapMembers: members,
    ldapAccess: async (_cfg, _access, uid) => ({ member: (await members()).some((p) => p.uid === uid), admin: false }),
    oidcStart: unstubbed,
    oidcFinish: unstubbed,
    admitOidc: unstubbed,
  };
  const app = buildServer({ cfg, layout, campaigns: store, tables: manager, auth, people, admin, members: membership, clock: Date.now, log });
  await app.listen({ host: "127.0.0.1", port: 0 });
  const origin = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
  const x = store.create("Campaign X", "alice");
  store.update(x.id, { members: { alice: "gm", bob: "player" } });
  const stop = async (): Promise<void> => {
    await app.close();
    await manager.unloadAll("test").catch(() => undefined);
  };
  return { cfg, layout, store, manager, membership, admin, portalLog, dir, app, origin, x: x.id, stop };
}

type Setup = Awaited<ReturnType<typeof setup>>;

// A browser signed in through the sign-in form: its jar and the session's csrf.
async function signIn(g: Setup, uid: string, jar = new Jar()): Promise<{ jar: Jar; csrf: string }> {
  const form = await jar.fetch(`${g.origin}/signin`);
  const fields: Record<string, string> = uid === "admin" ? { password: SECRETS.adminPassword } : { uid, password: `pw-${uid}` };
  const res = await jar.fetch(`${g.origin}/signin/${uid === "admin" ? "admin" : "ldap"}`, {
    method: "POST",
    headers: { "content-type": FORM },
    body: new URLSearchParams({ csrf: csrfOf(await form.text()), ...fields }).toString(),
  });
  assert.equal(res.status, 303, `${uid} did not sign in`);
  return { jar, csrf: csrfOf(await (await jar.fetch(`${g.origin}/`)).text()) };
}

const postForm = (g: Setup, jar: Jar, path: string, fields: Record<string, string>): Promise<Response> =>
  jar.fetch(`${g.origin}${path}`, { method: "POST", headers: { "content-type": FORM }, body: new URLSearchParams(fields).toString() });

// A player's Socket.IO connection through the portal's proxy to table 1, signed in to the world.
async function play(g: Setup, jar: Jar): Promise<{ socket: Socket; closed: Promise<string> }> {
  const socket = io(g.origin, {
    path: "/play/1/socket.io",
    transports: ["websocket"],
    upgrade: false,
    reconnection: false,
    extraHeaders: { cookie: jar.header(`${g.origin}/play/1/socket.io/`), origin: g.origin },
  });
  const user = await new Promise<string | null>((ok, fail) => {
    socket.once("session", (s: { userId: string | null } | null) => ok(s?.userId ?? null));
    socket.once("connect_error", fail);
  });
  assert.ok(user, "the socket is not signed in to the world");
  const closed = new Promise<string>((done) => socket.once("disconnect", (reason) => done(reason)));
  return { socket, closed };
}

// An upgrade request through the portal: the status it answered with (101 when it went through).
function upgrade(g: Setup, cookie: string): Promise<number> {
  const { port } = new URL(g.origin);
  return new Promise((done, fail) => {
    const req = http.request({
      host: "127.0.0.1",
      port,
      path: "/play/1/socket.io/?EIO=4&transport=websocket",
      headers: { connection: "Upgrade", upgrade: "websocket", "sec-websocket-version": "13", "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==", origin: g.origin, cookie },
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

// A Gamemaster's change to a user of the world running on table 1, as Foundry's user settings
// make it (here through the portal's own Gamemaster).
async function changeUser(g: Setup, changes: Record<string, unknown>): Promise<void> {
  const table = g.manager.table(1)!;
  const session = await serverJoin(table, PORTAL_UID, g.x, g.cfg.portalKey);
  const agent = new http.Agent();
  (agent as unknown as { createConnection: () => net.Socket }).createConnection = () => net.connect(table.socketPath);
  const socket = io("http://localhost", {
    path: "/play/1/socket.io",
    transports: ["websocket"],
    upgrade: false,
    reconnection: false,
    agent: agent as never,
    extraHeaders: { cookie: `session=${session}`, origin: "http://localhost" },
  });
  try {
    await new Promise<void>((ok, fail) => {
      socket.once("session", () => ok());
      socket.once("connect_error", fail);
    });
    const operation = { updates: [changes], diff: true, modifiedTime: Date.now(), render: true };
    const reply = await new Promise<{ error?: { message?: string } }>((ok) => socket.emit("modifyDocument", { type: "User", action: "update", operation }, ok));
    assert.equal(reply.error, undefined, reply.error?.message);
  } finally {
    socket.close();
  }
}

const joined = async (g: Setup, a: { jar: Jar; csrf: string }): Promise<void> => {
  const res = await postForm(g, a.jar, `/campaigns/${g.x}/join`, { csrf: a.csrf });
  assert.equal(res.status, 303, `join answered ${res.status}: ${await res.text()}`);
};

test("someone who left the group: after the next refresh no page, form or table lets them in; others keep their sessions", { timeout: 60_000 }, async () => {
  const g = await setup();
  try {
    await g.manager.load(ALICE, g.x, 1);
    const alice = await signIn(g, "alice");
    const admin = await signIn(g, "admin");
    const bob = await signIn(g, "bob");
    await joined(g, bob);
    const { closed } = await play(g, bob.jar);
    // Bob's cookies as they are now, for the requests after he was signed out.
    const old = { page: bob.jar.header(`${g.origin}/`), play: bob.jar.header(`${g.origin}/play/1/game`) };

    g.dir.group = [ALICE];
    await g.membership.refresh();

    const home = await bob.jar.fetch(`${g.origin}/`);
    assert.equal(home.status, 303);
    assert.equal(home.headers.get("location"), "/signin?notice=left");
    assert.equal(bob.jar.get("tt", "/"), undefined, "the session cookie was not cleared");
    const notice = await bob.jar.fetch(`${g.origin}/signin?notice=left`);
    assert.equal(notice.status, 200);
    assert.ok((await notice.text()).includes(LEFT));

    const create = await fetch(`${g.origin}/campaigns`, {
      method: "POST",
      redirect: "manual",
      headers: { cookie: old.page, "content-type": FORM },
      body: new URLSearchParams({ csrf: bob.csrf, title: "Bob's" }).toString(),
    });
    assert.equal(create.status, 303);
    assert.equal(create.headers.get("location"), "/signin?notice=left");
    assert.deepEqual(g.store.list().map((c) => c.id), [g.x], "a campaign was created");

    assert.equal((await fetch(`${g.origin}/play/1/game`, { headers: { cookie: old.play }, redirect: "manual" })).status, 403);
    assert.equal(await upgrade(g, old.play), 403);
    assert.notEqual(await within(closed), "open", "bob's socket is still open");

    assert.equal((await alice.jar.fetch(`${g.origin}/`)).status, 200, "alice lost her session");
    assert.equal((await admin.jar.fetch(`${g.origin}/admin`)).status, 200, "the admin lost the session");
  } finally {
    await g.stop();
  }
});

test("with the directory down the last good read stands; someone added back signs in again and is in", { timeout: 60_000 }, async () => {
  const g = await setup();
  try {
    const alice = await signIn(g, "alice");
    const bob = await signIn(g, "bob");
    // Down before any good read: nobody is refused.
    g.dir.group = "down";
    await g.membership.refresh();
    assert.equal((await bob.jar.fetch(`${g.origin}/`)).status, 200);

    g.dir.group = [ALICE];
    await g.membership.refresh();
    const old = bob.jar.header(`${g.origin}/`);
    g.dir.group = "down";
    await g.membership.refresh();
    assert.equal((await fetch(`${g.origin}/`, { headers: { cookie: old }, redirect: "manual" })).headers.get("location"), "/signin?notice=left");
    assert.equal((await alice.jar.fetch(`${g.origin}/`)).status, 200, "alice was locked out by a failed read");

    // Bob is in the group again and signs in before the next refresh.
    g.dir.group = [ALICE, BOB];
    const again = await signIn(g, "bob");
    assert.equal((await again.jar.fetch(`${g.origin}/`)).status, 200);
    await g.membership.refresh();
    assert.equal((await again.jar.fetch(`${g.origin}/`)).status, 200);
  } finally {
    await g.stop();
  }
});

test("a live update Foundry refuses: the portal closes the removed player's socket and /admin and ctl status warn", { timeout: 60_000 }, async () => {
  const g = await setup();
  try {
    await g.manager.load(ALICE, g.x, 1);
    const alice = await signIn(g, "alice");
    const bob = await signIn(g, "bob");
    await joined(g, bob);
    const { closed } = await play(g, bob.jar);
    // The world's portal user no longer takes the portal's password: every live update fails.
    g.cfg.portalKey = "a-rotated-portal-key-for-the-gate-test";

    const edit = await postForm(g, alice.jar, `/campaigns/${g.x}`, { csrf: alice.csrf, members: "1", "m.bob": "none" });
    assert.equal(edit.status, 303);
    assert.equal(g.store.get(g.x)!.members.bob, "removed");
    assert.notEqual(await within(closed), "open", "bob's socket is still open");
    // Foundry never blocked him: the portal closed his connection.
    assert.ok(await serverJoin(g.manager.table(1)!, "bob", g.x, SECRETS.portalKey));

    const admin = await signIn(g, "admin");
    const page = await (await admin.jar.fetch(`${g.origin}/admin`)).text();
    assert.ok(page.includes(WARNING), "the admin page shows no warning");
    assert.ok(!page.includes(g.cfg.portalKey) && !page.includes(SECRETS.portalKey), "the warning holds the portal key");
    const status = controlStatus(g.admin.status(), await g.manager.views(), g.cfg.signIn) as { tables: { warning?: string }[] };
    assert.match(status.tables[0]!.warning ?? "", new RegExp(`^${WARNING}: `));
  } finally {
    await g.stop();
  }
});

test("a refresh whose live update Foundry refuses: the portal closes the socket of the one who left", { timeout: 60_000 }, async () => {
  const g = await setup();
  try {
    await g.manager.load(ALICE, g.x, 1);
    const bob = await signIn(g, "bob");
    await joined(g, bob);
    const { closed } = await play(g, bob.jar);
    g.cfg.portalKey = "a-rotated-portal-key-for-the-gate-test";
    g.dir.group = [ALICE];
    await g.membership.refresh();
    assert.notEqual(await within(closed), "open", "bob's socket is still open");
    assert.ok(await serverJoin(g.manager.table(1)!, "bob", g.x, SECRETS.portalKey), "Foundry blocked bob after all");
    assert.match(g.admin.status().tables[0]!.warning ?? "", new RegExp(`^${WARNING}: `));
  } finally {
    await g.stop();
  }
});

test("a Foundry session goes through only for the person it was handed to: a shared browser keeps no one else's", { timeout: 60_000 }, async () => {
  const g = await setup();
  try {
    await g.manager.load(ALICE, g.x, 1);
    const shared = new Jar();
    const alice = await signIn(g, "alice", shared);
    await joined(g, alice);
    const hers = shared.get("session", "/play/1/");
    assert.ok(hers, "alice got no Foundry session");
    const game = await shared.fetch(`${g.origin}/play/1/game`);
    assert.equal(game.status, 200);
    assert.ok((await game.text()).includes(`data-user="${foundryUserId("alice")}"`));

    // Alice's portal session has ended; bob signs in on the same browser. The sign-in clears
    // Foundry's session on every table's path.
    shared.add("tt=; Path=/; Max-Age=0");
    await signIn(g, "bob", shared);
    assert.equal(shared.get("session", "/play/1/"), undefined, "the sign-in left alice's Foundry session");
    // Had it stayed, the proxy would not pass it on for bob.
    shared.add(`session=${hers}; Path=/play/1/`);
    const as = await shared.fetch(`${g.origin}/play/1/game`);
    assert.notEqual(as.status, 200, "bob plays as alice");
    assert.equal(as.headers.get("location"), "/play/1/join");

    // Signing out clears it as well.
    const csrf = csrfOf(await (await shared.fetch(`${g.origin}/`)).text());
    shared.add(`session=${hers}; Path=/play/1/`);
    await postForm(g, shared, "/signout", { csrf });
    assert.equal(shared.get("session", "/play/1/"), undefined, "the sign-out left a Foundry session");
  } finally {
    await g.stop();
  }
});

test("join refuses someone who may not play, and gives a refused join as JoinRefused", { timeout: 60_000 }, async () => {
  const g = await setup();
  try {
    await g.manager.load(ALICE, g.x, 1);
    await assert.rejects(g.manager.join(person("carol", "Carol"), g.x, 1), /Only members of this campaign join it/);
    const s = await g.manager.join(BOB, g.x, 1);
    assert.equal(g.manager.playerOf(1, s), "bob");
    assert.equal(g.manager.playerOf(1, "someone-elses"), undefined);
    g.cfg.portalKey = "a-rotated-portal-key-for-the-gate-test";
    await assert.rejects(g.manager.join(BOB, g.x, 1), JoinRefused);
    await g.manager.unload(ALICE, 1);
    assert.equal(g.manager.playerOf(1, s), undefined, "a session outlived its world");
  } finally {
    await g.stop();
  }
});

test("a member whose Foundry password was changed joins again: the portal sets it back once; one Foundry blocks gets 502", { timeout: 60_000 }, async () => {
  const g = await setup();
  try {
    await g.manager.load(ALICE, g.x, 1);
    await changeUser(g, { _id: foundryUserId("bob"), password: "bobs-own-password" });
    await assert.rejects(serverJoin(g.manager.table(1)!, "bob", g.x, SECRETS.portalKey), JoinRefused);
    const bob = await signIn(g, "bob");
    await joined(g, bob);
    const game = await bob.jar.fetch(`${g.origin}/play/1/game`);
    assert.equal(game.status, 200);
    assert.ok((await game.text()).includes(`data-user="${foundryUserId("bob")}"`));
    assert.ok(g.portalLog.last().some((l) => l.includes("bob") && l.includes("password")), g.portalLog.last().join("\n"));

    // Foundry blocks bob though the campaign lets him play: setting the password back does not let him in.
    await changeUser(g, { _id: foundryUserId("bob"), role: 0 });
    const res = await postForm(g, bob.jar, `/campaigns/${g.x}/join`, { csrf: bob.csrf });
    assert.equal(res.status, 502);
    assert.ok(g.portalLog.last().some((l) => l.includes("table refused the join of bob")), g.portalLog.last().join("\n"));
    assert.ok(!g.portalLog.last().join("\n").includes(SECRETS.portalKey));
  } finally {
    await g.stop();
  }
});
