// World users: written into a stopped world and changed live, run against the fake Foundry.
import { test } from "node:test";
import assert from "node:assert/strict";
import { pbkdf2Sync } from "node:crypto";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { ClassicLevel } from "classic-level";
import { io, type Socket } from "socket.io-client";
import { CampaignStore } from "../src/campaigns.ts";
import { JoinRefused, serverJoin, syncLive } from "../src/foundry/live.ts";
import { Table } from "../src/foundry/table.ts";
import { foundryPassword, foundryUserId, syncStopped, type DesiredUser } from "../src/foundry/users.ts";
import { ensureLayout, type Layout } from "../src/layout.ts";
import { FAKE_FOUNDRY } from "./helpers/foundry-dir.ts";

const RELEASE = { dir: FAKE_FOUNDRY, build: "14.371" };
const KEY = "portal-key-for-the-user-tests";

function setup(): { layout: Layout; store: CampaignStore; table: Table } {
  const root = mkdtempSync(resolve(tmpdir(), "users-"));
  const layout = ensureLayout(resolve(root, "data"), resolve(root, "cache"));
  const system = resolve(layout.shared.systems, "dnd5e");
  mkdirSync(system, { recursive: true });
  writeFileSync(resolve(system, "system.json"), JSON.stringify({ id: "dnd5e", version: "6.1.2" }));
  // A license.json the fake takes as signed (it trusts any signature).
  const config = resolve(layout.tables, "1/Config");
  mkdirSync(config, { recursive: true });
  writeFileSync(
    resolve(config, "license.json"),
    JSON.stringify({ host: "test", license: "FAKEKEY00000000000000001", version: "11.293", time: new Date(), signature: "fake" }),
  );
  return {
    layout,
    store: new CampaignStore(layout, { coreVersion: "14.371", systemVersion: "6.1.2" }),
    table: new Table(1, layout, RELEASE, KEY, { readyMs: 20_000 }),
  };
}

const worldDir = (layout: Layout, id: string): string => resolve(layout.campaigns, id, "world");

type Doc = Record<string, any>;

// The users database as stored: key to raw value.
async function rawUsers(world: string): Promise<Map<string, string>> {
  const db = new ClassicLevel<string, string>(resolve(world, "data/users"), { valueEncoding: "utf8" });
  try {
    const out = new Map<string, string>();
    for await (const [key, value] of db.iterator()) out.set(key, value);
    return out;
  } finally {
    await db.close();
  }
}

async function docs(world: string): Promise<Map<string, Doc>> {
  const out = new Map<string, Doc>();
  for (const value of (await rawUsers(world)).values()) {
    const doc = JSON.parse(value);
    out.set(doc._id, doc);
  }
  return out;
}

const verifies = (doc: Doc, password: string): boolean =>
  pbkdf2Sync(password, doc.passwordSalt, 1000, 64, "sha512").toString("hex") === doc.password;

// A join that reports only whether it worked.
async function joins(table: Table, uid: string, worldId: string, portalKey = KEY): Promise<boolean> {
  try {
    await serverJoin(table, uid, worldId, portalKey);
    return true;
  } catch (err) {
    if (err instanceof JoinRefused) return false;
    throw err;
  }
}

// A player's Socket.IO client over the table's Unix socket.
async function connectAs(table: Table, session: string): Promise<Socket> {
  const agent = new http.Agent();
  (agent as unknown as { createConnection: () => net.Socket }).createConnection = () => net.connect(table.socketPath);
  const socket = io("http://localhost", {
    path: `/${table.prefix}/socket.io`,
    transports: ["websocket"],
    upgrade: false,
    reconnection: false,
    agent: agent as never,
    extraHeaders: { cookie: `session=${session}`, origin: "http://localhost" },
  });
  await new Promise<void>((ok, fail) => {
    socket.once("connect", () => ok());
    socket.once("connect_error", fail);
  });
  return socket;
}

const users = async (table: Table): Promise<number> => (await table.status()).users;

async function until(what: string, check: () => Promise<boolean> | boolean, ms = 5_000): Promise<void> {
  const start = Date.now();
  while (!(await check())) {
    if (Date.now() - start > ms) throw new Error(`${what} not within ${ms} ms`);
    await new Promise((r) => setTimeout(r, 50));
  }
}

const alice: DesiredUser = { uid: "alice", name: "Alice", role: 4 };
const bob: DesiredUser = { uid: "bob", name: "Bob", role: 1 };
const carol: DesiredUser = { uid: "carol", name: "Carol", role: 1 };
const dave: DesiredUser = { uid: "dave", name: "Dave", role: 1 };

test("ids and passwords are derived: stable, per world, never the same for two people", () => {
  assert.match(foundryUserId("alice"), /^[A-Za-z0-9]{16}$/);
  assert.equal(foundryUserId("alice"), foundryUserId("alice"));
  assert.notEqual(foundryUserId("alice"), foundryUserId("bob"));
  const pw = foundryPassword(KEY, "c-aaaaaaaaaa", "alice");
  assert.match(pw, /^[0-9a-f]{32}$/);
  assert.equal(foundryPassword(KEY, "c-aaaaaaaaaa", "alice"), pw);
  assert.notEqual(foundryPassword(KEY, "c-bbbbbbbbbb", "alice"), pw, "two worlds share a password");
  assert.notEqual(foundryPassword(KEY, "c-aaaaaaaaaa", "bob"), pw, "two people share a password");
  assert.notEqual(foundryPassword("another-key", "c-aaaaaaaaaa", "alice"), pw, "the password does not depend on the portal key");
});

test("after syncStopped every desired user joins with its derived password, and a removed user is refused", { timeout: 60_000 }, async () => {
  const { layout, store, table } = setup();
  const { id } = store.create("Stopped", "alice");
  const world = worldDir(layout, id);
  await syncStopped(world, id, KEY, [alice, bob, carol]);
  // bob is a removed member (role 0); carol is no longer listed at all.
  await syncStopped(world, id, KEY, [alice, { ...bob, role: 0 }]);
  await table.start(id);
  try {
    assert.equal(await joins(table, "alice", id), true, "alice refused");
    assert.equal(await joins(table, "admin", id), true, "the emergency admin refused");
    assert.equal(await joins(table, "tabletop-portal", id), true, "the portal user refused");
    assert.equal(await joins(table, "bob", id), false, "removed bob joined with his old password");
    assert.equal(await joins(table, "carol", id), false, "carol joined after she was dropped");
    assert.equal(await joins(table, "alice", id, "another-key"), false, "alice joined with a password from another key");
  } finally {
    await table.stop();
  }
  const stored = await docs(world);
  assert.equal(stored.size, 5, "a document was deleted or added");
  assert.equal(stored.get(foundryUserId("bob"))?.role, 0);
  assert.equal(stored.get(foundryUserId("carol"))?.role, 0);
  assert.equal(stored.get(foundryUserId("alice"))?.name, "Alice");
  assert.equal(stored.get(foundryUserId("alice"))?.role, 4);
});

test("serverJoin throws JoinRefused without the password, and returns the last session cookie", { timeout: 60_000 }, async () => {
  const { layout, store, table } = setup();
  const { id } = store.create("Join", "alice");
  await syncStopped(worldDir(layout, id), id, KEY, [alice]);
  await table.start(id);
  try {
    const session = await serverJoin(table, "alice", id, KEY);
    assert.match(session, /^[A-Za-z0-9]+$/);
    const game = await table.request("/game", { headers: { cookie: `session=${session}` } });
    assert.equal(game.status, 200, "the session did not open the game");
    const refused = await serverJoin(table, "alice", id, "another-key").then(
      () => assert.fail("a wrong password joined"),
      (err: unknown) => err,
    );
    assert.ok(refused instanceof JoinRefused);
    assert.ok(!refused.message.includes(foundryPassword("another-key", id, "alice")), "the error holds the password");
    await assert.rejects(serverJoin(table, "nobody", id, KEY), JoinRefused);
  } finally {
    await table.stop();
  }
});

test("a second syncStopped with the same members changes nothing", { timeout: 60_000 }, async () => {
  const { layout, store } = setup();
  const { id } = store.create("Twice", "alice");
  const world = worldDir(layout, id);
  await syncStopped(world, id, KEY, [alice, bob]);
  await syncStopped(world, id, KEY, [alice]);
  const first = await rawUsers(world);
  await syncStopped(world, id, KEY, [alice]);
  assert.deepEqual(await rawUsers(world), first, "the second run rewrote a document");
});

test("syncStopped gives a portal user whose password was cleared the derived one again", { timeout: 60_000 }, async () => {
  const { layout, store, table } = setup();
  const { id } = store.create("Cleared", "alice");
  const world = worldDir(layout, id);
  await syncStopped(world, id, KEY, [alice, bob]);
  // Someone cleared bob's password while the world ran (Foundry stores empty strings then).
  const db = new ClassicLevel<string, string>(resolve(world, "data/users"), { valueEncoding: "utf8" });
  const key = `!users!${foundryUserId("bob")}`;
  await db.put(key, JSON.stringify({ ...JSON.parse(await db.get(key) as string), password: "", passwordSalt: "" }));
  await db.close();
  await syncStopped(world, id, KEY, [alice, bob]);
  assert.ok(verifies((await docs(world)).get(foundryUserId("bob"))!, foundryPassword(KEY, id, "bob")), "bob's password was not reset");
  await table.start(id);
  try {
    assert.equal(await joins(table, "bob", id), true, "bob is still locked out");
  } finally {
    await table.stop();
  }
});

test("the admin and portal users are Gamemasters in every synced world, with passwords per world", { timeout: 60_000 }, async () => {
  const { layout, store } = setup();
  const worlds = [store.create("One", "alice").id, store.create("Two", "bob").id];
  for (const id of worlds) await syncStopped(worldDir(layout, id), id, KEY, []);
  for (const id of worlds) {
    const stored = await docs(worldDir(layout, id));
    const admin = stored.get(foundryUserId("admin"));
    const portal = stored.get(foundryUserId("tabletop-portal"));
    assert.equal(admin?.role, 4);
    assert.equal(portal?.role, 4);
    assert.equal(portal?.name, "Portal");
    assert.ok(verifies(admin!, foundryPassword(KEY, id, "admin")), "the admin's password is not derived");
    assert.ok(verifies(portal!, foundryPassword(KEY, id, "tabletop-portal")), "the portal's password is not derived");
    for (const other of worlds.filter((w) => w !== id)) {
      assert.ok(!verifies(admin!, foundryPassword(KEY, other, "admin")), "two worlds share the admin's password");
    }
  }
  // A person may not take the admin's or the portal's place.
  const [one] = worlds;
  await syncStopped(worldDir(layout, one), one, KEY, [{ uid: "tabletop-portal", name: "Mallory", role: 0 }, { uid: "admin", name: "Mallory", role: 1 }]);
  const stored = await docs(worldDir(layout, one));
  assert.equal(stored.get(foundryUserId("tabletop-portal"))?.role, 4);
  assert.equal(stored.get(foundryUserId("tabletop-portal"))?.name, "Portal");
  assert.equal(stored.get(foundryUserId("admin"))?.role, 4);
});

test("names stay unique, and a user the portal did not create is left as it is", { timeout: 60_000 }, async () => {
  const { layout, store, table } = setup();
  const { id } = store.create("Names", "alice");
  const world = worldDir(layout, id);
  // A first launch with no users: Foundry creates its "Gamemaster".
  await table.start(id);
  await table.stop();
  const [gamemaster] = (await docs(world)).values();
  assert.equal(gamemaster?.name, "Gamemaster");

  await syncStopped(world, id, KEY, [
    { uid: "sam1", name: "Sam", role: 1 },
    { uid: "sam2", name: "Sam", role: 1 },
    { uid: "gm", name: "Gamemaster", role: 4 },
    { uid: "noname", name: " ", role: 1 },
    bob,
  ]);
  const stored = await docs(world);
  assert.deepEqual(stored.get(gamemaster._id), gamemaster, "Foundry's own user was changed");
  assert.equal(stored.get(foundryUserId("sam1"))?.name, "Sam (sam1)");
  assert.equal(stored.get(foundryUserId("sam2"))?.name, "Sam (sam2)");
  assert.equal(stored.get(foundryUserId("gm"))?.name, "Gamemaster (gm)");
  assert.equal(stored.get(foundryUserId("noname"))?.name, "noname");
  assert.equal(stored.get(foundryUserId("bob"))?.name, "Bob");
  const names = [...stored.values()].map((d) => d.name);
  assert.equal(new Set(names).size, names.length, `two users share a name: ${names.join(", ")}`);
  // Foundry loads the world with these names.
  await table.start(id);
  try {
    assert.equal(await joins(table, "sam2", id), true, "sam2 refused");
  } finally {
    await table.stop();
  }
});

test("the admin and portal users keep their names; a member with the same name gets the suffix", { timeout: 60_000 }, async () => {
  const { layout, store } = setup();
  const { id } = store.create("Reserved", "alice");
  const world = worldDir(layout, id);
  await syncStopped(world, id, KEY, [{ uid: "pat", name: "Portal", role: 1 }, { uid: "ada", name: "Admin", role: 4 }]);
  const stored = await docs(world);
  assert.equal(stored.get(foundryUserId("tabletop-portal"))?.name, "Portal");
  assert.equal(stored.get(foundryUserId("admin"))?.name, "Admin");
  assert.equal(stored.get(foundryUserId("pat"))?.name, "Portal (pat)");
  assert.equal(stored.get(foundryUserId("ada"))?.name, "Admin (ada)");
});

// A player's socket that records why it was dropped.
async function watched(table: Table, uid: string, worldId: string): Promise<{ socket: Socket; dropped: () => string }> {
  const socket = await connectAs(table, await serverJoin(table, uid, worldId, KEY));
  let reason = "";
  socket.on("disconnect", (r) => (reason = r));
  return { socket, dropped: () => reason };
}

test("syncLive blocks a removed member even when renames must wait for each other", { timeout: 60_000 }, async () => {
  const { layout, store, table } = setup();
  const { id } = store.create("Renames", "alice");
  const world = worldDir(layout, id);
  const ann: DesiredUser = { uid: "ann", name: "Ann", role: 1 };
  const bea: DesiredUser = { uid: "bea", name: "Bea", role: 1 };
  await syncStopped(world, id, KEY, [alice, ann, bea, bob, carol]);
  await table.start(id);
  try {
    const b = await watched(table, "bob", id);
    const c = await watched(table, "carol", id);
    try {
      // ann takes bea's name while bea moves on; bob is removed.
      await syncLive(table, id, KEY, [alice, { ...ann, name: "Bea" }, { ...bea, name: "Cat" }, { ...bob, role: 0 }, carol]);
      await until("bob's socket dropped", () => b.dropped() !== "");
      assert.equal(await joins(table, "bob", id), false, "bob joined after he was removed live");
      // ann and bea swap names; carol is removed.
      await syncLive(table, id, KEY, [alice, { ...ann, name: "Cat" }, { ...bea, name: "Bea" }, { ...bob, role: 0 }, { ...carol, role: 0 }]);
      await until("carol's socket dropped", () => c.dropped() !== "");
      assert.equal(await joins(table, "carol", id), false, "carol joined after she was removed live");
      assert.equal(await joins(table, "ann", id), true, "ann refused after the renames");
    } finally {
      b.socket.close();
      c.socket.close();
    }
  } finally {
    await table.stop();
  }
  const stored = await docs(world);
  assert.equal(stored.get(foundryUserId("ann"))?.name, "Cat");
  assert.equal(stored.get(foundryUserId("bea"))?.name, "Bea");
});

test("syncLive blocks a member who is left out of the desired users", { timeout: 60_000 }, async () => {
  const { layout, store, table } = setup();
  const { id } = store.create("Dropped", "alice");
  await syncStopped(worldDir(layout, id), id, KEY, [alice, bob]);
  await table.start(id);
  try {
    const b = await watched(table, "bob", id);
    try {
      await syncLive(table, id, KEY, [alice]);
      await until("bob's socket dropped", () => b.dropped() !== "");
      assert.equal(await joins(table, "bob", id), false, "bob joined after he was left out");
    } finally {
      b.socket.close();
    }
  } finally {
    await table.stop();
  }
  assert.equal((await docs(worldDir(layout, id))).get(foundryUserId("bob"))?.role, 0);
});

test("syncLive adds a member who can join at once and blocks a removed one, whose socket is dropped", { timeout: 60_000 }, async () => {
  const { layout, store, table } = setup();
  const { id } = store.create("Live", "alice");
  const world = worldDir(layout, id);
  await syncStopped(world, id, KEY, [alice, bob, carol]);
  await table.start(id);
  try {
    const bobSocket = await connectAs(table, await serverJoin(table, "bob", id, KEY));
    let dropped = "";
    bobSocket.on("disconnect", (reason) => (dropped = reason));
    // carol watches what changes in the world.
    const watcher = await connectAs(table, await serverJoin(table, "carol", id, KEY));
    const seen: unknown[] = [];
    watcher.on("modifyDocument", (event: unknown) => seen.push(event));
    try {
      await syncLive(table, id, KEY, [alice, { ...bob, role: 0 }, carol, dave]);
      assert.equal(await joins(table, "dave", id), true, "dave refused right after syncLive");
      await until("bob's socket dropped", () => dropped !== "");
      assert.equal(await joins(table, "bob", id), false, "bob joined after he was removed live");
      assert.ok(seen.length > 0, "carol saw no change");

      // The same members again: nothing is sent.
      const before = seen.length;
      await syncLive(table, id, KEY, [alice, { ...bob, role: 0 }, carol, dave]);
      await new Promise((r) => setTimeout(r, 300));
      assert.equal(seen.length, before, "an unchanged sync changed users");

      // bob is added back: he joins with his derived password again.
      await syncLive(table, id, KEY, [alice, bob, carol, dave]);
      assert.equal(await joins(table, "bob", id), true, "bob refused after he was added back");
    } finally {
      watcher.close();
      bobSocket.close();
    }
  } finally {
    await table.stop();
  }
  // What the live sync wrote is what a stopped sync would write: a stopped sync changes nothing.
  const after = await rawUsers(world);
  await syncStopped(world, id, KEY, [alice, bob, carol, dave]);
  assert.deepEqual(await rawUsers(world), after, "a stopped sync after the live one rewrote a document");
  assert.equal((await docs(world)).get(foundryUserId("dave"))?.role, 1);
});

test("after syncLive the portal's socket is closed: api/status users is back to the count before", { timeout: 60_000 }, async () => {
  const { layout, store, table } = setup();
  const { id } = store.create("Count", "alice");
  await syncStopped(worldDir(layout, id), id, KEY, [alice, bob]);
  await table.start(id);
  try {
    assert.equal(await users(table), 0);
    await syncLive(table, id, KEY, [alice, bob, carol]);
    assert.equal(await users(table), 0, "the portal's socket is still counted");

    const bobSocket = await connectAs(table, await serverJoin(table, "bob", id, KEY));
    try {
      await until("bob counted", async () => (await users(table)) === 1);
      await syncLive(table, id, KEY, [alice, bob]);
      assert.equal(await users(table), 1, "the portal's socket is still counted");
    } finally {
      bobSocket.close();
    }
  } finally {
    await table.stop();
  }
});
