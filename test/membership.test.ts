// The membership refresh: people who left the directory's group are removed from every campaign
// and blocked in a running world; a directory that cannot be read changes nothing.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { io, type Socket } from "socket.io-client";
import { LdapUnavailable, type ldapMembers } from "../src/auth/ldap.ts";
import { CampaignStore, type Role } from "../src/campaigns.ts";
import type { Config } from "../src/config.ts";
import { JoinRefused, serverJoin } from "../src/foundry/live.ts";
import type { Table } from "../src/foundry/table.ts";
import { ensureLayout } from "../src/layout.ts";
import { Membership } from "../src/membership.ts";
import type { Person } from "../src/rules.ts";
import { TableManager } from "../src/tables.ts";
import { FAKE_FOUNDRY } from "./helpers/foundry-dir.ts";

const KEY = "portal-key-for-the-membership-tests";
const LDAP = { url: "ldaps://ldap.test", ca: "-----BEGIN CERTIFICATE-----", bindDn: "uid=r", bindPassword: "bind-secret-for-tests", userBase: "cn=users", groupBase: "cn=groups" };
const OIDC = { issuer: "https://login.test/app/", clientId: "tabletop", clientSecret: "oidc-client-secret" };

const person = (uid: string, name: string): Person => ({ uid, name, admin: false });
const alice = person("alice", "Alice");

type Members = typeof ldapMembers;

function setup(o: { cfg?: Partial<Config>; group: Members }) {
  const root = mkdtempSync(resolve(tmpdir(), "membership-"));
  const layout = ensureLayout(resolve(root, "data"), resolve(root, "cache"));
  const system = resolve(layout.shared.systems, "dnd5e");
  mkdirSync(system, { recursive: true });
  writeFileSync(resolve(system, "system.json"), JSON.stringify({ id: "dnd5e", version: "6.1.2" }));
  mkdirSync(resolve(layout.tables, "1/Config"), { recursive: true });
  writeFileSync(
    resolve(layout.tables, "1/Config/license.json"),
    JSON.stringify({ host: "test", license: "FAKEKEY00000000000000001", version: "11.293", time: new Date(), signature: "fake" }),
  );
  const cfg: Config = {
    dataDir: resolve(root, "data"),
    cacheDir: resolve(root, "cache"),
    port: 8080,
    foundryVersion: "14.371",
    licenseKeys: ["FAKEKEY00000000000000001"],
    group: "tabletop",
    publicUrl: "http://localhost:8080",
    ldap: LDAP,
    ldapSource: "tabletop",
    signIn: ["ldap"],
    adminPassword: "admin-password-for-tests",
    portalKey: KEY,
    trustedProxies: [],
    membershipRefreshMinutes: 15,
    dnd5e: { tag: "release-6.1.2", sha256: "x", size: 1 },
    ...o.cfg,
  };
  const store = new CampaignStore(layout, { coreVersion: "14.371", systemVersion: "6.1.2" });
  const logs: string[] = [];
  const manager = new TableManager(cfg, layout, { dir: FAKE_FOUNDRY, build: "14.371" }, store, {
    table: { readyMs: 20_000, stopMs: 5_000 },
    memoryMax: () => String(16 * 2 ** 30),
    log: (l) => logs.push(l),
  });
  const calls: string[] = [];
  const group: Members = async (ldap, name) => {
    calls.push(`${ldap.url} ${name}`);
    return o.group(ldap, name);
  };
  const membership = new Membership(cfg, group, manager, { log: (l) => logs.push(l), clock: () => Date.parse("2026-12-20T10:00:00Z") });
  return { store, manager, membership, calls, logs };
}

function campaign(store: CampaignStore, members: Record<string, Role>): string {
  const { id } = store.create("Lost Mine", "alice");
  store.update(id, { members });
  return id;
}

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

test("a refresh in which the directory fails changes no campaign and blocks no one", { timeout: 60_000 }, async () => {
  const { store, manager, membership, calls } = setup({
    group: async () => {
      throw new LdapUnavailable("the directory failed: ConnectionError");
    },
  });
  const one = campaign(store, { alice: "gm", bob: "player" });
  const other = campaign(store, { alice: "gm", carol: "gm" });
  const before = [store.get(one), store.get(other)];
  await manager.load(alice, one, 1);
  const table = manager.table(1)!;
  try {
    const socket = await connectAs(table, await serverJoin(table, "bob", one, KEY));
    try {
      await membership.refresh();
      assert.equal(calls.length, 1);
      assert.deepEqual([store.get(one), store.get(other)], before);
      assert.deepEqual(membership.last(), { at: "2026-12-20T10:00:00.000Z", error: "the directory failed: ConnectionError" });
      await new Promise((r) => setTimeout(r, 300));
      assert.equal(socket.connected, true, "bob's socket was dropped");
      assert.ok(await serverJoin(table, "bob", one, KEY));
    } finally {
      socket.close();
    }
  } finally {
    await manager.unload(alice, 1);
  }
});

test("a refresh after bob left the group blocks him in the loaded world within one call", { timeout: 60_000 }, async () => {
  const { store, manager, membership } = setup({ group: async () => [alice, person("carol", "Carol")] });
  const one = campaign(store, { alice: "gm", bob: "player", carol: "player" });
  const other = campaign(store, { alice: "gm", bob: "gm" });
  await manager.load(alice, one, 1);
  const table = manager.table(1)!;
  try {
    const socket = await connectAs(table, await serverJoin(table, "bob", one, KEY));
    let dropped = "";
    socket.on("disconnect", (r) => (dropped = r));
    try {
      await membership.refresh();
      assert.deepEqual(store.get(one)!.members, { alice: "gm", bob: "removed", carol: "player" });
      assert.deepEqual(store.get(other)!.members, { alice: "gm", bob: "removed" });
      await assert.rejects(serverJoin(table, "bob", one, KEY), JoinRefused);
      await new Promise((r) => setTimeout(r, 300));
      assert.notEqual(dropped, "", "bob's socket is still open");
      assert.ok(await serverJoin(table, "carol", one, KEY));
      assert.deepEqual(membership.last(), { at: "2026-12-20T10:00:00.000Z" });
    } finally {
      socket.close();
    }
  } finally {
    await manager.unload(alice, 1);
  }
});

test("an owner who left the group is removed like any member and blocked in the running world", { timeout: 60_000 }, async () => {
  const { store, manager, membership } = setup({ group: async () => [person("bob", "Bob")] });
  const one = campaign(store, { alice: "gm", bob: "gm" });
  await manager.load(alice, one, 1);
  const table = manager.table(1)!;
  try {
    assert.ok(await serverJoin(table, "alice", one, KEY));
    await membership.refresh();
    assert.deepEqual(store.get(one)!.members, { alice: "removed", bob: "gm" });
    assert.equal(store.get(one)!.owner, "alice");
    await assert.rejects(serverJoin(table, "alice", one, KEY), JoinRefused);
    assert.ok(await serverJoin(table, "bob", one, KEY));
  } finally {
    await manager.unload(person("bob", "Bob"), 1);
  }
});

test("a member who only ever signed in with OIDC and left the group is removed by the next refresh", async () => {
  const { store, membership } = setup({
    cfg: { oidc: OIDC, signIn: ["ldap", "oidc"] },
    group: async () => [alice, person("bob", "Bob")],
  });
  // dana's uid came from OIDC's preferred_username, which is the Directory's uid.
  const one = campaign(store, { alice: "gm", bob: "player", dana: "player" });
  await membership.refresh();
  assert.deepEqual(store.get(one)!.members, { alice: "gm", bob: "player", dana: "removed" });
});

test("with OIDC only the refresh asks no directory and changes nothing", async () => {
  const { store, membership, calls } = setup({
    cfg: { ldap: undefined, ldapSource: undefined, oidc: OIDC, signIn: ["oidc"] },
    group: async () => [],
  });
  const one = campaign(store, { alice: "gm", bob: "player" });
  const before = store.get(one);
  await membership.refresh();
  assert.deepEqual(calls, []);
  assert.deepEqual(store.get(one), before);
});

test("left: a session issued before a good read that does not list its person; a failed read keeps the last good one", async () => {
  const AT = Date.parse("2026-12-20T10:00:00Z");
  const bob = person("bob", "Bob");
  let group: Person[] | "down" = "down";
  const { membership } = setup({
    group: async () => {
      if (group === "down") throw new LdapUnavailable("the directory failed: ConnectionError");
      return group;
    },
  });
  let changes = 0;
  membership.watch(() => changes++);
  assert.equal(membership.left("bob", 0), false, "refused before any read");
  await membership.refresh();
  assert.equal(membership.left("bob", 0), false, "refused while the directory never answered");
  group = [alice, bob];
  await membership.refresh();
  assert.equal(changes, 1);
  assert.equal(membership.left("bob", AT - 1), false);
  group = [alice];
  await membership.refresh();
  assert.equal(changes, 2);
  assert.equal(membership.left("bob", AT - 1), true, "bob left and keeps his session");
  assert.equal(membership.left("bob", 0), true, "a cookie from before sessions carried iat");
  assert.equal(membership.left("bob", AT), false, "a session issued after the read was refused");
  assert.equal(membership.left("alice", AT - 1), false);
  group = "down";
  await membership.refresh();
  assert.equal(membership.left("bob", AT - 1), true, "a failed read let bob back in");
  assert.equal(membership.left("alice", AT - 1), false, "a failed read locked alice out");
  group = [alice];
  await membership.refresh();
  assert.equal(changes, 2, "a read without a change was announced");
});

test("left: without a Directory nobody is refused", async () => {
  const { membership } = setup({ cfg: { ldap: undefined, ldapSource: undefined, oidc: OIDC, signIn: ["oidc"] }, group: async () => [] });
  await membership.refresh();
  assert.equal(membership.left("bob", 0), false);
});

test("the last good read gives each member's name from the Directory", async () => {
  let group: Person[] | "down" = [alice, person("bob", "Bob Builder")];
  const { membership } = setup({
    group: async () => {
      if (group === "down") throw new LdapUnavailable("the directory failed: ConnectionError");
      return group;
    },
  });
  assert.equal(membership.name("bob"), undefined);
  await membership.refresh();
  assert.equal(membership.name("bob"), "Bob Builder");
  assert.equal(membership.name("carol"), undefined);
  group = "down";
  await membership.refresh();
  assert.equal(membership.name("bob"), "Bob Builder", "a failed read forgot the names");
});
