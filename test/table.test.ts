// One table: a Foundry process on a Unix socket, run against the fake Foundry.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { pbkdf2Sync } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { CampaignStore } from "../src/campaigns.ts";
import { Table, adminPassword, cleanStale, passwordSalt } from "../src/foundry/table.ts";
import { ensureLayout, type Layout } from "../src/layout.ts";
import { FAKE_FOUNDRY } from "./helpers/foundry-dir.ts";

const RELEASE = { dir: FAKE_FOUNDRY, build: "14.371" };
const KEY = "portal-key-for-the-table-tests";
const ORIGIN = "http://localhost";

function setup(): { layout: Layout; store: CampaignStore; root: string } {
  const root = mkdtempSync(resolve(tmpdir(), "table-"));
  const layout = ensureLayout(resolve(root, "data"), resolve(root, "cache"));
  const system = resolve(layout.shared.systems, "dnd5e");
  mkdirSync(system);
  writeFileSync(resolve(system, "system.json"), JSON.stringify({ id: "dnd5e", version: "6.1.2" }));
  const module = resolve(layout.shared.modules, "some-module");
  mkdirSync(module);
  writeFileSync(resolve(module, "module.json"), JSON.stringify({ id: "some-module" }));
  for (const n of [1, 2]) signFakeLicense(resolve(layout.tables, String(n)));
  return { layout, store: new CampaignStore(layout, { coreVersion: "14.371", systemVersion: "6.1.2" }), root };
}

// A license.json the fake takes as signed (it trusts any signature).
function signFakeLicense(tableDir: string): void {
  mkdirSync(resolve(tableDir, "Config"), { recursive: true });
  writeFileSync(
    resolve(tableDir, "Config/license.json"),
    JSON.stringify({ host: "test", license: "FAKEKEY00000000000000001", version: "11.293", time: new Date(), signature: "fake" }),
  );
}

const isLink = (at: string): boolean => {
  try {
    return lstatSync(at).isSymbolicLink();
  } catch {
    return false;
  }
};

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function until(what: string, check: () => boolean, ms = 10_000): Promise<void> {
  const start = Date.now();
  while (!check()) {
    if (Date.now() - start > ms) throw new Error(`${what} not within ${ms} ms`);
    await sleep(50);
  }
}

test("start without a world writes options.json and admin.txt, links the system and modules", { timeout: 60_000 }, async () => {
  const { layout } = setup();
  const table = new Table(1, layout, RELEASE, KEY);
  const dir = resolve(layout.tables, "1");
  try {
    await table.start();
    assert.equal(table.socketPath, resolve(dir, "foundry.sock"));
    assert.deepEqual(await table.status(), { running: true, active: false, users: 0 });

    const options = JSON.parse(readFileSync(resolve(dir, "Config/options.json"), "utf8"));
    assert.deepEqual(options, {
      unixSocket: table.socketPath,
      routePrefix: "play/1",
      upnp: false,
      updateChannel: "stable",
      passwordSalt: passwordSalt(KEY),
    });
    assert.match(options.passwordSalt, /^[0-9a-f]{64}$/);
    const admin = readFileSync(resolve(dir, "Config/admin.txt"), "utf8");
    assert.equal(admin, pbkdf2Sync(adminPassword(KEY, 1), passwordSalt(KEY), 1000, 64, "sha512").toString("hex"));

    assert.equal(readlinkSync(resolve(dir, "Data/systems/dnd5e")), resolve(layout.shared.systems, "dnd5e"));
    assert.equal(readlinkSync(resolve(dir, "Data/modules/some-module")), resolve(layout.shared.modules, "some-module"));
    assert.equal(isLink(resolve(dir, "Data/assets")), false, "assets linked without a world");

    // Foundry colours its log levels; the table's log has the plain text.
    assert.ok(table.log().some((l) => /\[info\] Server started and listening on socket/.test(l)), table.log().join("\n"));
    assert.ok(!table.log().some((l) => l.includes("\x1b")), "escape codes in the log");
    assert.ok(table.log(2).length <= 2);
  } finally {
    await table.stop();
  }
  assert.deepEqual(await table.status(), { running: false, active: false, users: 0 });
  assert.equal(existsSync(table.socketPath), false, "the socket was left behind");
});

test("the derived passwords differ per table and per key, and are hex", () => {
  assert.match(adminPassword(KEY, 1), /^[0-9a-f]{64}$/);
  assert.notEqual(adminPassword(KEY, 1), adminPassword(KEY, 2));
  assert.notEqual(adminPassword(KEY, 1), adminPassword(`${KEY}-other`, 1));
  assert.notEqual(passwordSalt(KEY), passwordSalt(`${KEY}-other`));
  assert.equal(adminPassword(KEY, 1), adminPassword(KEY, 1));
});

test("start with a world loads it; stop leaves no socket, no world link and no assets link", { timeout: 60_000 }, async () => {
  const { layout, store } = setup();
  const c = store.create("Lost Mine", "alice");
  const table = new Table(1, layout, RELEASE, KEY);
  const dir = resolve(layout.tables, "1");
  try {
    await table.start(c.id);
    const st = await table.status();
    assert.deepEqual(st, { running: true, active: true, world: c.id, users: 0 });
    assert.equal(readlinkSync(resolve(dir, "Data/worlds", c.id)), resolve(layout.campaigns, c.id, "world"));
    assert.equal(readlinkSync(resolve(dir, "Data/assets")), resolve(layout.campaigns, c.id, "assets"));
    const status = await table.request("/api/status");
    assert.equal(status.status, 200);
    assert.equal(JSON.parse(status.body).world, c.id);
  } finally {
    await table.stop();
  }
  assert.equal(existsSync(table.socketPath), false, "the socket was left behind");
  assert.equal(existsSync(resolve(dir, "Data/worlds", c.id)) || isLink(resolve(dir, "Data/worlds", c.id)), false, "the world link was left behind");
  assert.equal(isLink(resolve(dir, "Data/assets")), false, "the assets link was left behind");
  assert.ok(isLink(resolve(dir, "Data/systems/dnd5e")), "the system link was removed");
  assert.ok(existsSync(resolve(layout.campaigns, c.id, "world/world.json")), "the world itself was touched");
});

test("a world whose world.json is broken: start rejects and the process is stopped", { timeout: 60_000 }, async () => {
  const { layout, store } = setup();
  const c = store.create("Broken", "alice");
  writeFileSync(resolve(layout.campaigns, c.id, "world/world.json"), "{ not json");
  const table = new Table(1, layout, RELEASE, KEY);
  await assert.rejects(table.start(c.id), /did not load world/);
  assert.equal((await table.status()).running, false);
  assert.equal(existsSync(table.socketPath), false, "the socket was left behind");
  assert.equal(isLink(resolve(layout.tables, "1/Data/worlds", c.id)), false, "the world link was left behind");
});

test("start refuses an id that is not a campaign's world", { timeout: 60_000 }, async () => {
  const { layout } = setup();
  const table = new Table(1, layout, RELEASE, KEY);
  await assert.rejects(table.start("../tables"), /not a world id/);
  await assert.rejects(table.start("c-aaaaaaaaaa"), /has no world/);
  assert.equal((await table.status()).running, false);
});

test("a second start on a table that answers is refused and leaves the first alone", { timeout: 60_000 }, async () => {
  const { layout } = setup();
  const first = new Table(1, layout, RELEASE, KEY);
  await first.start();
  try {
    await assert.rejects(first.start(), /already running/);
    const second = new Table(1, layout, RELEASE, KEY);
    await assert.rejects(second.start(), /already running/);
    await second.stop(); // never started: it must not touch the first's socket
    assert.deepEqual(await first.status(), { running: true, active: false, users: 0 });
  } finally {
    await first.stop();
  }
});

test("after a crash cleanStale removes the socket, the links and the lock, and the next start works", { timeout: 60_000 }, async () => {
  const { layout, store } = setup();
  const c = store.create("Crash", "alice");
  const dir = resolve(layout.tables, "1");
  const lock = resolve(dir, "Config/options.json.lock");
  const crashed = new Table(1, layout, RELEASE, KEY);
  await crashed.start(c.id);
  // The portal dies hard and takes its child with it.
  process.kill(crashed.pid!, "SIGKILL");
  await until("the child exited", () => crashed.pid === undefined);
  assert.ok(existsSync(crashed.socketPath), "the crash removed the socket");
  assert.ok(existsSync(lock), "the crash removed the lock");
  assert.ok(isLink(resolve(dir, "Data/worlds", c.id)));

  // A table that still answers is left alone.
  const other = new Table(2, layout, RELEASE, KEY);
  await other.start();
  try {
    assert.deepEqual(await cleanStale(layout), [2]);
    assert.equal(existsSync(crashed.socketPath), false, "the socket was left behind");
    assert.equal(existsSync(lock), false, "the lock was left behind");
    assert.equal(isLink(resolve(dir, "Data/worlds", c.id)), false, "the world link was left behind");
    assert.equal(isLink(resolve(dir, "Data/assets")), false, "the assets link was left behind");
    assert.ok(existsSync(other.socketPath), "a running table's socket was removed");
    assert.deepEqual(await other.status(), { running: true, active: false, users: 0 });

    const next = new Table(1, layout, RELEASE, KEY);
    await next.start(c.id);
    assert.equal((await next.status()).world, c.id);
    await next.stop();
  } finally {
    await other.stop();
  }
});

test("admin.txt closes setup: a wrong password is refused, the derived one admits", { timeout: 60_000 }, async () => {
  const { layout } = setup();
  const table = new Table(1, layout, RELEASE, KEY);
  await table.start();
  try {
    const setup = await table.request("/setup");
    assert.equal(setup.status, 302);
    assert.equal(setup.headers.location, "/play/1/auth");

    const form = (password: string) => ({
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", origin: ORIGIN },
      body: new URLSearchParams({ adminPassword: password }).toString(),
    });
    const wrong = await table.request("/auth", form("wrong"));
    assert.equal(wrong.status, 401);
    assert.equal(wrong.headers.location, undefined);
    const tryIt = await table.request("/setup", { ...form("wrong"), body: `${form("wrong").body}&action=adminPassword` });
    assert.equal(tryIt.status, 401);

    const right = await table.request("/auth", form(adminPassword(KEY, 1)));
    assert.equal(right.status, 302);
    assert.equal(right.headers.location, "/play/1/setup");
    const session = ([] as string[]).concat(right.headers["set-cookie"] ?? []).map((c) => /^session=([^;]+)/.exec(c)?.[1]).filter(Boolean).at(-1);
    assert.ok(session, "no session cookie after the admin sign-in");
    assert.equal((await table.request("/setup", { headers: { cookie: `session=${session}` } })).status, 200);
    const checked = await table.request("/setup", { ...form(adminPassword(KEY, 1)), body: `${form(adminPassword(KEY, 1)).body}&action=adminPassword` });
    assert.equal(checked.status, 200);
    assert.deepEqual(JSON.parse(checked.body), { result: true });
  } finally {
    await table.stop();
  }
});

// The fake has IP discovery when --noipdiscovery is missing: a SIGTERM in that window kills
// the process by the signal and leaves the socket. stop() must clean up either way.
test("stop removes the socket when SIGTERM kills the process before Foundry set its handlers", { timeout: 60_000 }, async () => {
  const { layout, root } = setup();
  const release = resolve(root, "release");
  mkdirSync(release);
  writeFileSync(
    resolve(release, "main.js"),
    `process.argv = process.argv.filter((a) => a !== "--noipdiscovery");\nawait import(${JSON.stringify(resolve(FAKE_FOUNDRY, "main.js"))});\n`,
  );
  writeFileSync(resolve(release, "package.json"), JSON.stringify({ type: "module" }));
  const table = new Table(1, layout, { dir: release, build: "14.371" }, KEY);
  await table.start();
  await table.stop();
  assert.equal(existsSync(table.socketPath), false, "the socket was left behind");
  assert.equal(existsSync(resolve(layout.tables, "1/Config/options.json.lock")), false, "the lock is still held");
  await table.start();
  await table.stop();
});

test("the table opens no TCP port, ss lists its socket with the child's pid, and the child gets no portal settings", { timeout: 60_000 }, async (t) => {
  if (process.platform !== "linux") {
    t.skip("ss and /proc are Linux only; this runs in the test container");
    return;
  }
  const { layout } = setup();
  const table = new Table(1, layout, RELEASE, KEY);
  process.env.TABLETOP_PORTAL_KEY = "portal-key-in-the-environment";
  try {
    await table.start();
  } finally {
    delete process.env.TABLETOP_PORTAL_KEY;
  }
  try {
    const pid = table.pid;
    assert.ok(pid);
    const args = readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0");
    assert.deepEqual(args.slice(1, 5), [resolve(FAKE_FOUNDRY, "main.js"), `--dataPath=${resolve(layout.tables, "1")}`, "--noupnp", "--noipdiscovery"]);
    // Foundry and its packages get none of the portal's settings.
    const names = readFileSync(`/proc/${pid}/environ`, "utf8").split("\0").map((e) => e.split("=")[0]);
    assert.deepEqual(names.filter((n) => n.startsWith("TABLETOP_")), []);
    const unix = execFileSync("ss", ["-lxp"], { encoding: "utf8" });
    const line = unix.split("\n").find((l) => l.includes(table.socketPath));
    assert.ok(line, `ss -lxp does not list ${table.socketPath}`);
    assert.match(line, new RegExp(`pid=${pid},`));
    const tcp = execFileSync("ss", ["-ltnp"], { encoding: "utf8" });
    assert.doesNotMatch(tcp, new RegExp(`pid=${pid},`), "the table opened a TCP listener");
  } finally {
    await table.stop();
  }
});

test("status of a table that never started", async () => {
  const { layout } = setup();
  assert.deepEqual(await new Table(1, layout, RELEASE, KEY).status(), { running: false, active: false, users: 0 });
});
