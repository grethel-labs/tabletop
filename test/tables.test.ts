// The table manager: loads and unloads one at a time per table, on the fake Foundry.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { ClassicLevel } from "classic-level";
import { io, type Socket } from "socket.io-client";
import { CampaignStore, type Role } from "../src/campaigns.ts";
import type { Config } from "../src/config.ts";
import { JoinRefused, serverJoin } from "../src/foundry/live.ts";
import { foundryUserId } from "../src/foundry/users.ts";
import type { Table } from "../src/foundry/table.ts";
import { ensureLayout, type Layout } from "../src/layout.ts";
import { TableRefused } from "../src/ports.ts";
import type { Person } from "../src/rules.ts";
import { TableManager, type ManagerOptions } from "../src/tables.ts";
import { stubRelease } from "./fixtures/stub-foundry.ts";
import { FAKE_FOUNDRY } from "./helpers/foundry-dir.ts";

const RELEASE = { dir: FAKE_FOUNDRY, build: "14.371" };
const GIB = 2 ** 30;
const SECRETS = {
  portalKey: "portal-key-secret-for-table-manager",
  adminPassword: "admin-password-secret-for-tables",
  licenseKeys: ["LICENSEKEYSECRET0000000001", "LICENSEKEYSECRET0000000002", "LICENSEKEYSECRET0000000003"],
  foundryPassword: "foundry-account-password-secret",
};

const alice: Person = { uid: "alice", name: "Alice", admin: false };
const bob: Person = { uid: "bob", name: "Bob", admin: false };
const admin: Person = { uid: "admin", name: "Administrator", admin: true };

interface Setup {
  layout: Layout;
  store: CampaignStore;
  cfg: Config;
  logs: string[];
  manager: (o?: ManagerOptions) => TableManager;
}

function setup(): Setup {
  const root = mkdtempSync(resolve(tmpdir(), "tables-"));
  const layout = ensureLayout(resolve(root, "data"), resolve(root, "cache"));
  const system = resolve(layout.shared.systems, "dnd5e");
  mkdirSync(system, { recursive: true });
  writeFileSync(resolve(system, "system.json"), JSON.stringify({ id: "dnd5e", version: "6.1.2" }));
  // A license.json the fake takes as signed (it trusts any signature).
  for (const n of [1, 2, 3]) {
    mkdirSync(resolve(layout.tables, String(n), "Config"), { recursive: true });
    writeFileSync(
      resolve(layout.tables, String(n), "Config/license.json"),
      JSON.stringify({ host: "test", license: `FAKEKEY0000000000000000${n}`, version: "11.293", time: new Date(), signature: "fake" }),
    );
  }
  const cfg: Config = {
    dataDir: resolve(root, "data"),
    cacheDir: resolve(root, "cache"),
    port: 8080,
    foundryVersion: "14.371",
    foundryUsername: "foundry-account",
    foundryPassword: SECRETS.foundryPassword,
    licenseKeys: SECRETS.licenseKeys,
    group: "tabletop",
    publicUrl: "http://localhost:8080",
    signIn: [],
    adminPassword: SECRETS.adminPassword,
    portalKey: SECRETS.portalKey,
    trustedProxies: [],
    adminGroups: [],
    membershipRefreshMinutes: 15,
    dnd5e: { tag: "release-6.1.2", sha256: "x", size: 1 },
  };
  const store = new CampaignStore(layout, { coreVersion: "14.371", systemVersion: "6.1.2" });
  const logs: string[] = [];
  const manager = (o: ManagerOptions = {}) =>
    new TableManager(cfg, layout, RELEASE, store, {
      table: { readyMs: 20_000, stopMs: 5_000 },
      memoryMax: () => String(16 * GIB),
      log: (l) => logs.push(l),
      ...o,
    });
  return { layout, store, cfg, logs, manager };
}

function campaign(store: CampaignStore, title: string, members: Record<string, Role>): string {
  const { id } = store.create(title, "alice");
  store.update(id, { members });
  return id;
}

// A player's Socket.IO client over the table's Unix socket: api/status counts it in users.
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

async function until(what: string, check: () => Promise<boolean> | boolean, ms = 5_000): Promise<void> {
  const start = Date.now();
  while (!(await check())) {
    if (Date.now() - start > ms) throw new Error(`${what} not within ${ms} ms`);
    await new Promise((r) => setTimeout(r, 50));
  }
}

type AuditLine = { at: string; actor: string; action: string; table: number; campaign?: string; replaced?: string; code?: number | null; signal?: string | null };

function audit(layout: Layout): AuditLine[] {
  const file = resolve(layout.portal, "audit.log");
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l));
}

const refused = (pattern: RegExp) => (e: unknown) => e instanceof TableRefused && pattern.test(e.message);

async function unloadAll(m: TableManager, ns = [1, 2, 3]): Promise<void> {
  for (const n of ns) await m.unload(admin, n).catch(() => undefined);
}

test("two loads onto one table run one after the other; the second sees the first's world", { timeout: 60_000 }, async () => {
  const { layout, store, manager } = setup();
  const m = manager();
  const one = campaign(store, "One", { alice: "gm" });
  const two = campaign(store, "Two", { alice: "gm" });
  try {
    await Promise.all([m.load(alice, one, 1), m.load(alice, two, 1)]);
    assert.equal(m.loaded(1), two);
    assert.equal((await m.table(1)!.status()).world, two);
    const loads = audit(layout).filter((l) => l.action === "load");
    assert.deepEqual(
      loads.map((l) => [l.actor, l.table, l.campaign, l.replaced]),
      [
        ["alice", 1, one, undefined],
        ["alice", 1, two, one],
      ],
    );
    assert.ok(!Number.isNaN(Date.parse(loads[0]!.at)));
  } finally {
    await unloadAll(m);
  }
});

test("a load onto a table with a player is refused for a member and done for the admin", { timeout: 60_000 }, async () => {
  const { store, manager } = setup();
  const m = manager();
  const one = campaign(store, "One", { alice: "gm" });
  const two = campaign(store, "Two", { alice: "gm", bob: "gm" });
  try {
    await m.load(alice, one, 1);
    const table = m.table(1)!;
    const socket = await connectAs(table, await serverJoin(table, "alice", one, SECRETS.portalKey));
    try {
      await until("alice counted", async () => (await table.status()).users === 1);
      assert.deepEqual((await m.views()).find((v) => v.n === 1), { n: 1, campaignId: one, users: 1 });
      await assert.rejects(m.load(bob, two, 1), refused(/People are playing/));
      assert.equal(m.loaded(1), one);
      assert.equal(socket.connected, true, "a refused load stopped the table");
      await assert.rejects(m.unload(bob, 1), refused(/nobody plays/));
      await m.load(admin, two, 1);
      assert.equal(m.loaded(1), two);
    } finally {
      socket.close();
    }
  } finally {
    await unloadAll(m);
  }
});

test("a campaign loaded on table 1 cannot be loaded on table 2, also when both loads race", { timeout: 60_000 }, async () => {
  const { store, manager } = setup();
  const m = manager();
  const one = campaign(store, "One", { alice: "gm" });
  try {
    await m.load(alice, one, 1);
    await assert.rejects(m.load(alice, one, 2), refused(/already runs at another table/));
    assert.equal(m.table(2)!.pid, undefined);
    await m.unload(alice, 1);

    const results = await Promise.allSettled([m.load(alice, one, 1), m.load(alice, one, 2)]);
    assert.equal(results.filter((r) => r.status === "fulfilled").length, 1, JSON.stringify(results));
    assert.equal([m.loaded(1), m.loaded(2)].filter((id) => id === one).length, 1);
  } finally {
    await unloadAll(m);
  }
});

test("a portal restart starts no process and cleans what a crash left", { timeout: 60_000 }, async () => {
  const { layout, store, manager } = setup();
  const one = campaign(store, "One", { alice: "gm" });
  const first = manager();
  await first.load(alice, one, 1);
  // The portal crashes: its Foundry child is killed and leaves the socket and its lock behind.
  const pid = first.table(1)!.pid!;
  process.kill(pid, "SIGKILL");
  await until("the child gone", () => first.table(1)!.pid === undefined);
  const socket = resolve(layout.tables, "1/foundry.sock");
  assert.ok(existsSync(socket), "the crash left no socket to clean");

  const second = manager();
  await second.prepare();
  try {
    assert.equal(existsSync(socket), false, "the stale socket was not removed");
    assert.equal(existsSync(resolve(layout.tables, "1/Data/worlds", one)), false, "the world link was not removed");
    assert.deepEqual(await second.views(), [
      { n: 1, users: 0 },
      { n: 2, users: 0 },
      { n: 3, users: 0 },
    ]);
    for (const n of [1, 2, 3]) {
      assert.equal(second.loaded(n), undefined);
      assert.equal(second.table(n)!.pid, undefined);
    }
    await second.load(alice, one, 1);
    assert.equal(second.loaded(1), one);
  } finally {
    await unloadAll(second);
  }
});

test("a table whose process outlived the portal is busy after a restart: loads there are refused", { timeout: 60_000 }, async () => {
  const { store, manager } = setup();
  const one = campaign(store, "One", { alice: "gm" });
  const two = campaign(store, "Two", { alice: "gm" });
  const first = manager();
  await first.load(alice, one, 1);
  try {
    const second = manager();
    await second.prepare();
    await assert.rejects(second.load(admin, two, 1), refused(/process the portal did not start/));
    assert.equal(second.table(1)!.pid, undefined);
    assert.equal((await first.table(1)!.status()).world, one, "the outliving process was touched");
  } finally {
    await unloadAll(first);
  }
});

test("maxTables follows memory.max: 2 GiB gives 1 table, 2560 MiB gives 2, with 3 keys", () => {
  const { manager } = setup();
  assert.equal(manager({ memoryMax: () => `${2 * GIB}\n` }).maxTables(), 1);
  assert.equal(manager({ memoryMax: () => `${2560 * 2 ** 20}\n` }).maxTables(), 2);
  assert.equal(manager({ memoryMax: () => "max\n", totalMemory: () => 4 * GIB }).maxTables(), 3);
  assert.equal(manager({ memoryMax: () => undefined, totalMemory: () => 2 * GIB }).maxTables(), 1);
  assert.equal(manager({ memoryMax: () => `${GIB}\n` }).maxTables(), 0);
});

test("a table beyond the memory limit is never started", { timeout: 60_000 }, async () => {
  const { store, manager } = setup();
  const m = manager({ memoryMax: () => `${2 * GIB}\n` });
  const one = campaign(store, "One", { alice: "gm" });
  await assert.rejects(m.load(admin, one, 2), refused(/not enough memory/));
  assert.equal(m.table(2)!.pid, undefined);
  assert.equal(m.loaded(2), undefined);
});

test("a delete waits for a load in progress and is refused; a load after a delete is refused", { timeout: 60_000 }, async () => {
  const { store, manager } = setup();
  const m = manager();
  const one = campaign(store, "One", { alice: "gm" });
  const two = campaign(store, "Two", { alice: "gm" });
  try {
    let removed = false;
    const loading = m.load(alice, one, 1);
    const deleted = await m.deleteIfUnloaded(one, () => (removed = true));
    await loading;
    assert.equal(deleted, false);
    assert.equal(removed, false);
    assert.equal(m.loaded(1), one);

    assert.equal(await m.deleteIfUnloaded(two, () => store.remove(two, new Date())), true);
    await assert.rejects(m.load(alice, two, 2), refused(/no longer exists/));
    assert.equal(m.table(2)!.pid, undefined);
  } finally {
    await unloadAll(m);
  }
});

test("memberChanged updates the running world: a new member joins, a removed one is blocked", { timeout: 60_000 }, async () => {
  const { layout, store, manager } = setup();
  const m = manager();
  const one = campaign(store, "One", { alice: "gm", bob: "player" });
  try {
    await m.load(alice, one, 1);
    const table = m.table(1)!;
    const socket = await connectAs(table, await serverJoin(table, "bob", one, SECRETS.portalKey));
    let dropped = "";
    socket.on("disconnect", (r) => (dropped = r));
    try {
      store.update(one, { members: { alice: "gm", bob: "removed", carol: "player" } });
      await m.memberChanged(one, "alice");
      assert.ok(await serverJoin(table, "carol", one, SECRETS.portalKey));
      await until("bob's socket dropped", () => dropped !== "");
      await assert.rejects(serverJoin(table, "bob", one, SECRETS.portalKey), JoinRefused);
    } finally {
      socket.close();
    }
    assert.deepEqual(
      audit(layout).filter((l) => l.action === "member-sync").map((l) => [l.actor, l.table, l.campaign]),
      [["alice", 1, one]],
    );
  } finally {
    await unloadAll(m);
  }
});

test("memberChanged after a portal key rotation logs the refusal and changes nothing", { timeout: 60_000 }, async () => {
  const { cfg, store, logs, manager } = setup();
  const m = manager();
  const one = campaign(store, "One", { alice: "gm" });
  try {
    await m.load(alice, one, 1);
    const before = store.get(one);
    cfg.portalKey = "a-rotated-portal-key-for-the-test";
    await m.memberChanged(one, "alice");
    assert.deepEqual(store.get(one), before);
    assert.ok(logs.some((l) => l.includes(one) && l.includes("JoinRefused")), logs.join("\n"));
    assert.ok(!logs.join("\n").includes(cfg.portalKey));
  } finally {
    await unloadAll(m);
  }
});

test("the admin force-unloads a table in use; the audit log names who, never a secret", { timeout: 60_000 }, async () => {
  const { layout, store, logs, manager } = setup();
  const m = manager();
  const one = campaign(store, "One", { alice: "gm", bob: "player" });
  try {
    await m.load(alice, one, 1);
    const table = m.table(1)!;
    const socket = await connectAs(table, await serverJoin(table, "bob", one, SECRETS.portalKey));
    try {
      await until("bob counted", async () => (await table.status()).users === 1);
      await m.unload(admin, 1);
    } finally {
      socket.close();
    }
    assert.equal(m.loaded(1), undefined);
    assert.equal(table.pid, undefined);
    await m.load(alice, one, 2);
    await m.unload(alice, 2);
  } finally {
    await unloadAll(m);
  }
  const lines = audit(layout);
  assert.deepEqual(
    lines.map((l) => [l.actor, l.action, l.table, l.campaign]),
    [
      ["alice", "load", 1, one],
      ["admin", "force-unload", 1, one],
      ["alice", "load", 2, one],
      ["alice", "unload", 2, one],
    ],
  );
  const text = readFileSync(resolve(layout.portal, "audit.log"), "utf8") + logs.join("\n");
  for (const secret of [SECRETS.portalKey, SECRETS.adminPassword, SECRETS.foundryPassword, ...SECRETS.licenseKeys]) {
    assert.ok(!text.includes(secret), "the audit log or the log holds a secret");
  }
});

test("a delete racing a load onto a table that runs another campaign: whichever comes first wins", { timeout: 60_000 }, async () => {
  const { store, manager } = setup();
  const m = manager();
  const one = campaign(store, "One", { alice: "gm" });
  const two = campaign(store, "Two", { alice: "gm" });
  const three = campaign(store, "Three", { alice: "gm" });
  try {
    await m.load(alice, one, 1);
    // Delete first: the load finds the campaign gone and the running world stays up.
    const deleted = m.deleteIfUnloaded(two, () => store.remove(two, new Date()));
    const loading = m.load(alice, two, 1);
    assert.equal(await deleted, true);
    await assert.rejects(loading, (e: unknown) => e instanceof TableRefused && e.message === "This campaign no longer exists.");
    assert.equal(m.loaded(1), one);
    assert.equal((await m.table(1)!.status()).world, one);

    // Load first: it reads the running world's users before it holds the campaign; the delete waits.
    const loadingThree = m.load(alice, three, 1);
    let removed = false;
    const deletedThree = m.deleteIfUnloaded(three, () => {
      removed = true;
      store.remove(three, new Date());
    });
    await loadingThree;
    assert.equal(await deletedThree, false);
    assert.equal(removed, false);
    assert.ok(store.get(three));
    assert.equal(m.loaded(1), three);
  } finally {
    await unloadAll(m);
  }
});

test("a load that fails after the old world stopped leaves an audit line", { timeout: 60_000 }, async () => {
  const { layout, store, manager } = setup();
  const m = manager();
  const one = campaign(store, "One", { alice: "gm" });
  const two = campaign(store, "Two", { alice: "gm" });
  try {
    await m.load(alice, one, 1);
    // Table.start refuses without the dnd5e system.
    rmSync(resolve(layout.shared.systems, "dnd5e/system.json"));
    await assert.rejects(m.load(alice, two, 1), /dnd5e system is not installed/);
    assert.equal(m.loaded(1), undefined);
    assert.equal(m.table(1)!.pid, undefined);
  } finally {
    await unloadAll(m);
  }
  assert.deepEqual(
    audit(layout).map((l) => [l.actor, l.action, l.table, l.campaign, l.replaced]),
    [
      ["alice", "load", 1, one, undefined],
      ["alice", "load-failed", 1, two, one],
    ],
  );
});

test("a crashed Foundry frees its table: a game master loads another campaign there", { timeout: 60_000 }, async () => {
  const { layout, store, manager } = setup();
  const m = manager();
  const one = campaign(store, "One", { alice: "gm" });
  const two = campaign(store, "Two", { alice: "gm", bob: "gm" });
  try {
    await m.load(alice, one, 1);
    process.kill(m.table(1)!.pid!, "SIGKILL");
    await until("the child gone", () => m.table(1)!.pid === undefined);
    assert.equal(m.loaded(1), undefined);
    assert.deepEqual((await m.views()).find((v) => v.n === 1), { n: 1, users: 0 });
    await m.load(bob, two, 1);
    assert.equal(m.loaded(1), two);
    assert.equal((await m.table(1)!.status()).world, two);
  } finally {
    await unloadAll(m);
  }
  const crashed = audit(layout).filter((l) => l.action === "crashed");
  assert.deepEqual(crashed.map((l) => [l.actor, l.table, l.campaign, l.code, l.signal]), [["foundry", 1, one, null, "SIGKILL"]]);
  assert.equal(audit(layout).find((l) => l.action === "load" && l.campaign === two)?.replaced, undefined);
});

test("a normal unload is no crash, also while the proxy asks loaded() during the stop", { timeout: 60_000 }, async () => {
  const { layout, store, manager } = setup();
  const m = manager();
  const one = campaign(store, "One", { alice: "gm" });
  await m.load(alice, one, 1);
  const seen = new Set<string | undefined>();
  let asking = true;
  const ask = (): void => {
    seen.add(m.loaded(1));
    if (asking) setImmediate(ask);
  };
  ask();
  try {
    await m.unload(alice, 1);
  } finally {
    asking = false;
  }
  assert.ok(seen.has(one));
  assert.equal(m.loaded(1), undefined);
  assert.deepEqual(
    audit(layout).map((l) => l.action),
    ["load", "unload"],
  );
});

test("views mark a busy table, one beyond memory and one not set up; a load there gives the reason", { timeout: 60_000 }, async () => {
  const { store, manager } = setup();
  const one = campaign(store, "One", { alice: "gm" });
  const two = campaign(store, "Two", { alice: "gm" });
  const first = manager();
  await first.load(alice, one, 1);
  let why: string | undefined = "Table 2 has no signed license yet.";
  const second = manager({ memoryMax: () => `${2560 * 2 ** 20}\n`, ready: (n) => (n === 2 ? why : undefined) });
  try {
    await second.prepare();
    assert.deepEqual(await second.views(), [
      { n: 1, users: 0, blocked: "busy" },
      { n: 2, users: 0, blocked: "setup" },
      { n: 3, users: 0, blocked: "memory" },
    ]);
    await assert.rejects(second.load(alice, two, 2), refused(/^Table 2 has no signed license yet\.$/));
    assert.equal(second.table(2)!.pid, undefined);
    why = undefined;
    await second.load(alice, two, 2);
    assert.deepEqual((await second.views())[1], { n: 2, campaignId: two, users: 0 });
  } finally {
    await unloadAll(second);
    await unloadAll(first);
  }
});

test("withTable runs alone on a free table and refuses one that holds a campaign", { timeout: 60_000 }, async () => {
  const { store, manager } = setup();
  const m = manager({ memoryMax: () => `${2560 * 2 ** 20}\n` });
  const one = campaign(store, "One", { alice: "gm" });
  try {
    const running = await m.withTable(1, async (t) => {
      await t.start();
      const st = await t.status();
      await t.stop();
      return st.running;
    });
    assert.equal(running, true);
    await assert.rejects(m.withTable(3, async () => undefined), refused(/not enough memory/));
    await m.load(alice, one, 1);
    await assert.rejects(m.withTable(1, async () => undefined), refused(/^Table 1 is in use\.$/));
    await m.unload(alice, 1);
    // A load waits for withTable to finish.
    const order: string[] = [];
    const held = m.withTable(1, async () => {
      await new Promise((r) => setTimeout(r, 300));
      order.push("withTable");
    });
    const loading = m.load(alice, one, 1).then(() => order.push("load"));
    await Promise.all([held, loading]);
    assert.deepEqual(order, ["withTable", "load"]);
  } finally {
    await unloadAll(m);
  }
});

test("installs into shared/ wait for a table's start, and a start waits for an install (R16)", { timeout: 60_000 }, async () => {
  const { store, manager } = setup();
  const m = manager();
  const one = campaign(store, "One", { alice: "gm" });
  const two = campaign(store, "Two", { alice: "gm" });
  try {
    const loading = m.load(alice, one, 1);
    await until("the start under way", () => m.table(1)!.pid !== undefined);
    const world = await m.installing(async () => (await m.table(1)!.status().catch(() => undefined))?.world);
    assert.equal(world, one, "the install ran while table 1 was starting");
    await loading;

    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const order: string[] = [];
    const installing = m.installing(async () => {
      await gate;
      order.push("install");
    });
    const loadingTwo = m.load(alice, two, 2).then(() => order.push("load"));
    await new Promise((r) => setTimeout(r, 500));
    assert.equal(m.table(2)!.pid, undefined, "table 2 started during an install");
    release();
    await Promise.all([installing, loadingTwo]);
    assert.deepEqual(order, ["install", "load"]);
  } finally {
    await unloadAll(m);
  }
});

test("unloadAll stops every table at once, each through unload as the actor, without a crash line", { timeout: 60_000 }, async () => {
  const { layout, store, cfg, logs } = setup();
  // A Foundry that ignores SIGTERM: each stop waits stopMs (2 s) before SIGKILL.
  const m = new TableManager(cfg, layout, stubRelease(resolve(layout.cache, "stubborn"), "stubborn"), store, {
    table: { readyMs: 20_000, stopMs: 2_000 },
    memoryMax: () => String(16 * GIB),
    log: (l) => logs.push(l),
  });
  const one = campaign(store, "One", { alice: "gm" });
  const two = campaign(store, "Two", { alice: "gm" });
  try {
    await m.load(alice, one, 1);
    await m.load(alice, two, 2);
    const pids = [m.table(1)!.pid!, m.table(2)!.pid!];
    const began = Date.now();
    await m.unloadAll("ctl");
    const took = Date.now() - began;
    // One table after the other would take 4 s.
    assert.ok(took >= 1_900 && took < 3_500, `unloadAll took ${took} ms`);
    for (const pid of pids) {
      assert.throws(() => process.kill(pid, 0), "a table's Foundry still runs");
    }
    assert.deepEqual([1, 2, 3].map((n) => m.loaded(n)), [undefined, undefined, undefined]);
  } finally {
    await unloadAll(m);
  }
  assert.deepEqual(
    audit(layout)
      .map((l) => [l.actor, l.action, l.table, l.campaign])
      .sort((a, b) => String(a).localeCompare(String(b))),
    [
      ["alice", "load", 1, one],
      ["alice", "load", 2, two],
      ["ctl", "unload", 1, one],
      ["ctl", "unload", 2, two],
    ],
  );
  assert.ok(!logs.some((l) => /exited without a stop/.test(l)), logs.join("\n"));
});

test("views name a table that is loading or stopping, not free", { timeout: 60_000 }, async () => {
  const { layout, store, cfg, logs } = setup();
  // Listens 1.5 s after its start and ignores SIGTERM: each stop waits stopMs (2 s).
  const m = new TableManager(cfg, layout, stubRelease(resolve(layout.cache, "slow"), "slow"), store, {
    table: { readyMs: 20_000, stopMs: 2_000 },
    memoryMax: () => String(16 * GIB),
    log: (l) => logs.push(l),
  });
  const one = campaign(store, "One", { alice: "gm" });
  const view = async (): Promise<unknown> => (await m.views()).find((v) => v.n === 1);
  try {
    const loading = m.load(alice, one, 1);
    await until("table 1 loading", async () => m.table(1)!.pid !== undefined);
    assert.deepEqual(await view(), { n: 1, users: 0, blocked: "loading" });
    await loading;
    assert.deepEqual(await view(), { n: 1, campaignId: one, users: 0 });
    const stopping = m.unloadAll("ctl");
    await until("table 1 stopping", async () => ((await view()) as { blocked?: string }).blocked !== undefined);
    assert.deepEqual(await view(), { n: 1, users: 0, blocked: "stopping" });
    await stopping;
    assert.deepEqual(await view(), { n: 1, users: 0 });
  } finally {
    await unloadAll(m);
  }
});

// --- admins from Directory groups (docs/design-admins.md)

const carolAdmin: Person = { uid: "carol", name: "Carol", admin: true };

// The role a uid's user has in a stopped world, as stored; undefined: no such user.
async function storedRole(layout: Layout, campaignId: string, uid: string): Promise<number | undefined> {
  const db = new ClassicLevel<string, string>(resolve(layout.campaigns, campaignId, "world/data/users"), { valueEncoding: "utf8" });
  try {
    for await (const [, value] of db.iterator()) {
      const doc = JSON.parse(value) as { _id?: string; role?: number };
      if (doc._id === foundryUserId(uid)) return doc.role;
    }
    return undefined;
  } finally {
    await db.close();
  }
}

test("a Directory admin who is not a member joins under their own uid as a Gamemaster, until the table is unloaded", { timeout: 60_000 }, async () => {
  const { layout, store, manager } = setup();
  const m = manager();
  const one = campaign(store, "One", { alice: "gm", bob: "player" });
  try {
    await m.load(alice, one, 1);
    const session = await m.join(carolAdmin, one, 1);
    assert.equal(m.playerOf(1, session), "carol");
    assert.ok(await serverJoin(m.table(1)!, "carol", one, SECRETS.portalKey), "carol has no user in the running world");
    // A member change keeps the joined admin in the world.
    store.update(one, { members: { alice: "gm", bob: "player", dave: "player" } });
    await m.memberChanged(one, "alice");
    assert.ok(await serverJoin(m.table(1)!, "carol", one, SECRETS.portalKey), "a member change blocked the joined admin");
    await m.unload(alice, 1);
    assert.equal(await storedRole(layout, one, "carol"), 4);
    // The next load starts without guests: carol is blocked until she joins again.
    await m.load(alice, one, 1);
    await assert.rejects(serverJoin(m.table(1)!, "carol", one, SECRETS.portalKey), JoinRefused);
  } finally {
    await unloadAll(m);
  }
});

test("a Directory admin who is a member joins in their campaign role", { timeout: 60_000 }, async () => {
  const { layout, store, manager } = setup();
  const m = manager();
  const one = campaign(store, "One", { alice: "gm", carol: "player" });
  try {
    await m.load(alice, one, 1);
    assert.equal(m.playerOf(1, await m.join(carolAdmin, one, 1)), "carol");
    await m.unload(alice, 1);
    assert.equal(await storedRole(layout, one, "carol"), 1);
  } finally {
    await unloadAll(m);
  }
});

test("dropGuests blocks a joined admin who left the admin groups in the running world and forgets their sessions", { timeout: 60_000 }, async () => {
  const { store, manager, logs } = setup();
  const m = manager();
  const one = campaign(store, "One", { alice: "gm" });
  let changes = 0;
  m.watch(() => changes++);
  try {
    await m.load(alice, one, 1);
    const session = await m.join(carolAdmin, one, 1);
    await m.dropGuests((uid) => uid === "carol");
    assert.equal(m.playerOf(1, session), "carol", "an admin still in the groups was dropped");
    const before = changes;
    await m.dropGuests(() => false);
    assert.equal(m.playerOf(1, session), undefined);
    assert.ok(changes > before, "the proxy was not told");
    await assert.rejects(serverJoin(m.table(1)!, "carol", one, SECRETS.portalKey), JoinRefused);
    assert.ok(logs.includes(`table 1: ${one}: carol is no longer an admin; blocked in the running world`), logs.join("\n"));
    assert.ok(await serverJoin(m.table(1)!, "alice", one, SECRETS.portalKey), "a member was blocked");
  } finally {
    await unloadAll(m);
  }
});
