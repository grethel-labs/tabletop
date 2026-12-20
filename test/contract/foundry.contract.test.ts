// What the portal relies on from Foundry (docs/foundry-contract.md), ported from the spike's checks.
// The same file runs against the fake (CI) and against the real Foundry in the test LXC:
//   TABLETOP_TEST_FOUNDRY      the install (default: test/fixtures/fake-foundry)
//   TABLETOP_TEST_TABLE_DIR    the table data path (default: a fresh temp dir); it must hold a signed
//                              license for the real Foundry, which these tests never touch
//   TABLETOP_TEST_SYSTEM_DIR   the dnd5e system folder (default: a stub with only system.json)
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { spawn, execFileSync, type ChildProcess } from "node:child_process";
import { createHash, pbkdf2Sync, randomBytes } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import http, { type IncomingHttpHeaders } from "node:http";
import net from "node:net";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { ClassicLevel } from "classic-level";
import { io, type Socket } from "socket.io-client";
import { foundryDir, usingFake } from "../helpers/foundry-dir.ts";

const FOUNDRY = foundryDir();
const FAKE = usingFake();
// The fake must never run on a table someone named: it may hold the owner's signed license.
if (FAKE && process.env.TABLETOP_TEST_TABLE_DIR) {
  throw new Error("TABLETOP_TEST_TABLE_DIR is set but TABLETOP_TEST_FOUNDRY is not: the fake would start on that "
    + "table and could rewrite its license. Set TABLETOP_TEST_FOUNDRY to the real install, or unset TABLETOP_TEST_TABLE_DIR.");
}
const PREFIX = "play/1";
const ORIGIN = "http://localhost";
const SCRATCH = mkdtempSync(resolve(tmpdir(), "contract-"));
const TABLE = process.env.TABLETOP_TEST_TABLE_DIR || resolve(SCRATCH, "table");
const SYSTEM = process.env.TABLETOP_TEST_SYSTEM_DIR || stubSystem();
const SYSTEM_VERSION: string = JSON.parse(readFileSync(resolve(SYSTEM, "system.json"), "utf8")).version;
const COLLECTIONS = ["actors", "cards", "combats", "effects", "fog", "folders", "items", "journal", "macros",
  "messages", "playlists", "scenes", "settings", "tables", "users"];
// A made-up key in Foundry's format (24 of [A-Z0-9] without dashes), only ever given to the fake.
const FAKE_KEY = "FAKE-KEY0-0000-0000-0000-0001";
const LICENSE_ONLY_FAKE = FAKE ? false : "the license flow runs only against the fake (a real key cannot be re-applied)";

// ---------------------------------------------------------------------------------------------
// Tables

interface Answer {
  status: number;
  headers: IncomingHttpHeaders;
  body: string;
}

interface Exit {
  code: number | null;
  signal: NodeJS.Signals | null;
}

interface Run {
  child: ChildProcess;
  socket: string;
  exited: Promise<Exit>;
  log(): string;
  stop(): Promise<Exit>;
}

const socketOf = (dataPath: string): string => resolve(dataPath, "foundry.sock");

function writeOptions(dataPath: string, extra: Record<string, unknown> = {}): void {
  mkdirSync(resolve(dataPath, "Config"), { recursive: true });
  writeFileSync(
    resolve(dataPath, "Config/options.json"),
    JSON.stringify({ unixSocket: socketOf(dataPath), routePrefix: PREFIX, upnp: false, updateChannel: "stable", ...extra }, null, 2),
  );
}

// Starts main.js the way the portal will, without waiting for it.
function spawnFoundry(dataPath: string, world?: string, extra: string[] = []): Omit<Run, "stop"> {
  const args = [resolve(FOUNDRY, "main.js"), `--dataPath=${dataPath}`, "--noupnp", ...extra];
  if (world) args.push(`--world=${world}`);
  const child = spawn(process.execPath, args, { stdio: ["ignore", "pipe", "pipe"] });
  let output = "";
  child.stdout?.on("data", (d: Buffer) => (output += d.toString()));
  child.stderr?.on("data", (d: Buffer) => (output += d.toString()));
  const exited = new Promise<Exit>((done) => child.once("exit", (code, signal) => done({ code, signal })));
  return { child, socket: socketOf(dataPath), exited, log: () => output };
}

async function startTable(opts: { world?: string; dataPath?: string; args?: string[]; options?: Record<string, unknown> } = {}): Promise<Run> {
  const dataPath = opts.dataPath ?? TABLE;
  writeOptions(dataPath, opts.options);
  rmSync(socketOf(dataPath), { force: true });
  const run = spawnFoundry(dataPath, opts.world, opts.args);
  const deadline = Date.now() + 60_000;
  for (;;) {
    if (run.child.exitCode !== null) throw new Error(`Foundry exited (${run.child.exitCode}):\n${run.log()}`);
    try {
      await request(run.socket, `/${PREFIX}/api/status`);
      break;
    } catch {
      if (Date.now() > deadline) {
        run.child.kill("SIGKILL");
        throw new Error(`Foundry did not answer within 60 s:\n${run.log()}`);
      }
      await sleep(200);
    }
  }
  // The portal's stop: SIGTERM, SIGKILL after 15 s, then remove the socket.
  const stop = async (): Promise<Exit> => {
    if (run.child.exitCode === null && run.child.signalCode === null) {
      const timer = setTimeout(() => run.child.kill("SIGKILL"), 15_000);
      run.child.kill("SIGTERM");
      await run.exited;
      clearTimeout(timer);
    }
    rmSync(run.socket, { force: true });
    return run.exited;
  };
  return { ...run, stop };
}

// One HTTP request over a table's Unix socket. Does not follow redirects.
function request(
  socket: string,
  path: string,
  init: { method?: string; headers?: Record<string, string>; body?: string } = {},
): Promise<Answer> {
  return new Promise((done, fail) => {
    const req = http.request(
      { socketPath: socket, path, method: init.method ?? "GET", headers: { host: "localhost", ...init.headers } },
      (res) => {
        let body = "";
        res.setEncoding("utf8");
        res.on("data", (d: string) => (body += d));
        res.on("end", () => done({ status: res.statusCode ?? 0, headers: res.headers, body }));
      },
    );
    req.on("error", fail);
    req.end(init.body);
  });
}

function post(socket: string, path: string, form: Record<string, string>, headers: Record<string, string> = { origin: ORIGIN }): Promise<Answer> {
  const body = new URLSearchParams(form).toString();
  return request(socket, path, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", "content-length": String(Buffer.byteLength(body)), ...headers },
    body,
  });
}

async function status(socket: string): Promise<Record<string, unknown>> {
  return JSON.parse((await request(socket, `/${PREFIX}/api/status`)).body);
}

const game = (socket: string, session?: string): Promise<Answer> =>
  request(socket, `/${PREFIX}/game`, session ? { headers: { cookie: `session=${session}` } } : {});

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function until(what: string, check: () => Promise<boolean> | boolean, ms = 5_000): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < ms) {
    if (await check()) return;
    await sleep(100);
  }
  throw new Error(`${what} not within ${ms} ms`);
}

// ---------------------------------------------------------------------------------------------
// Systems, worlds and licenses as files

function stubSystem(): string {
  const dir = resolve(SCRATCH, "systems/dnd5e");
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    resolve(dir, "system.json"),
    JSON.stringify({ id: "dnd5e", title: "dnd5e (test stub)", version: "6.1.2", compatibility: { minimum: "14.367", verified: "14" } }),
  );
  return dir;
}

function isLink(at: string): boolean {
  try {
    return lstatSync(at).isSymbolicLink();
  } catch {
    return false;
  }
}

function link(at: string, target: string): void {
  mkdirSync(resolve(at, ".."), { recursive: true });
  if (isLink(at)) rmSync(at);
  else if (existsSync(at)) throw new Error(`${at} exists and is not a link`);
  symlinkSync(target, at, "dir");
}

// Leaves an existing Data/systems/dnd5e alone: the real table already has its link.
function linkSystem(dataPath: string): void {
  const at = resolve(dataPath, "Data/systems/dnd5e");
  if (!isLink(at) && !existsSync(at)) link(at, SYSTEM);
}

const linked = new Set<string>();

function createWorld(id: string, opts: { coreVersion?: boolean } = {}): string {
  const dir = resolve(SCRATCH, "worlds", id);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  const manifest: Record<string, unknown> = {
    id,
    title: `Contract ${id}`,
    description: "",
    system: "dnd5e",
    systemVersion: SYSTEM_VERSION,
    coreVersion: "14.371",
    compatibility: { minimum: "14", verified: "14.371" },
  };
  if (opts.coreVersion === false) delete manifest.coreVersion;
  writeFileSync(resolve(dir, "world.json"), JSON.stringify(manifest, null, 2));
  return dir;
}

function linkWorld(id: string, dataPath = TABLE): void {
  const at = resolve(dataPath, "Data/worlds", id);
  link(at, resolve(SCRATCH, "worlds", id));
  linked.add(at);
}

function unlinkWorld(id: string, dataPath = TABLE): void {
  const at = resolve(dataPath, "Data/worlds", id);
  if (isLink(at)) rmSync(at);
  linked.delete(at);
}

// The fake signs any key it is given; the real table must already hold a signed license.
async function signFakeLicense(dataPath: string): Promise<void> {
  const run = await startTable({ dataPath });
  try {
    await post(run.socket, `/${PREFIX}/license`, { licenseKey: FAKE_KEY });
    await post(run.socket, `/${PREFIX}/license`, { agree: "on" });
  } finally {
    await run.stop();
  }
}

// ---------------------------------------------------------------------------------------------
// Users: written into a stopped world, joined server-side, changed live over a Gamemaster socket

interface TestUser {
  id: string;
  name: string;
  role: 0 | 1 | 4;
  password: string;
}

const ALNUM = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";

function userId(name: string): string {
  const bytes = createHash("sha256").update(`tabletop-user:${name}`).digest();
  return Array.from(bytes.subarray(0, 16), (b) => ALNUM[b % ALNUM.length]).join("");
}

const hash = (password: string, salt: string): string => pbkdf2Sync(password, salt, 1000, 64, "sha512").toString("hex");

async function writeUsers(worldDir: string, users: TestUser[]): Promise<void> {
  const db = new ClassicLevel<string, string>(resolve(worldDir, "data/users"), { valueEncoding: "utf8" });
  try {
    const now = Date.now();
    for (const u of users) {
      const old = await db.get(`!users!${u.id}`);
      const base = old ? JSON.parse(old) : {
        avatar: null, character: null, color: "#4b7bec", pronouns: "", hotbar: {}, permissions: {}, flags: {},
        _stats: { coreVersion: "14.371", systemId: "dnd5e", systemVersion: SYSTEM_VERSION, createdTime: now,
          modifiedTime: now, lastModifiedBy: null, compendiumSource: null, duplicateSource: null, exportSource: null },
      };
      const passwordSalt = randomBytes(32).toString("hex");
      const doc = { ...base, _id: u.id, name: u.name, role: u.role, password: hash(u.password, passwordSalt), passwordSalt };
      await db.put(`!users!${u.id}`, JSON.stringify(doc));
    }
  } finally {
    await db.close();
  }
}

async function readUsers(worldDir: string): Promise<Record<string, any>[]> {
  const db = new ClassicLevel<string, string>(resolve(worldDir, "data/users"), { valueEncoding: "utf8" });
  try {
    const users: Record<string, any>[] = [];
    for await (const value of db.values()) users.push(JSON.parse(value));
    return users;
  } finally {
    await db.close();
  }
}

interface Joined {
  ok: boolean;
  status: number;
  body: string;
  headers: IncomingHttpHeaders;
  setCookie: string[];
  sessions: string[];
  cookie?: string;
}

async function join(socket: string, id: string, password: string, headers: Record<string, string> = { origin: ORIGIN }): Promise<Joined> {
  const res = await post(socket, `/${PREFIX}/join`, { action: "join", userId: id, password }, headers);
  const setCookie = ([] as string[]).concat(res.headers["set-cookie"] ?? []);
  const sessions = setCookie.map((c) => /^session=([^;]+)/.exec(c)?.[1]).filter((s): s is string => !!s);
  let reply: { status?: string } = {};
  try {
    reply = JSON.parse(res.body);
  } catch {}
  const ok = res.status === 200 && reply.status === "success";
  return { ok, status: res.status, body: res.body, headers: res.headers, setCookie, sessions, cookie: ok ? sessions.at(-1) : undefined };
}

// A Socket.IO client over the table's Unix socket, signed in by the session cookie.
async function connectAs(socket: string, session: string, origin = ORIGIN): Promise<Socket> {
  const agent = new http.Agent();
  (agent as unknown as { createConnection: () => net.Socket }).createConnection = () => net.connect(socket);
  const client = io("http://localhost", {
    path: `/${PREFIX}/socket.io`,
    transports: ["websocket"],
    upgrade: false,
    reconnection: false,
    agent: agent as never,
    extraHeaders: { cookie: `session=${session}`, origin },
  });
  try {
    await new Promise<void>((ok, fail) => {
      client.once("connect", () => ok());
      client.once("connect_error", (e) => fail(e));
    });
  } catch (e) {
    client.close();
    throw e;
  }
  return client;
}

type Reply = { result?: Record<string, unknown>[]; error?: { message?: string } } & Record<string, unknown>;

function modify(client: Socket, action: string, operation: Record<string, unknown>): Promise<Reply> {
  return new Promise((ok, fail) => {
    const timer = setTimeout(() => fail(new Error(`no reply to User ${action}`)), 10_000);
    client.emit("modifyDocument", { type: "User", action, operation: { modifiedTime: Date.now(), render: true, ...operation } }, (reply: Reply) => {
      clearTimeout(timer);
      ok(reply);
    });
  });
}

const createLive = (client: Socket, u: TestUser, flags?: Record<string, unknown>): Promise<Reply> =>
  modify(client, "create", { data: [{ _id: u.id, name: u.name, role: u.role, password: u.password, ...(flags && { flags }) }], keepId: true });

const updateLive = (client: Socket, id: string, changes: Record<string, unknown>): Promise<Reply> =>
  modify(client, "update", { updates: [{ _id: id, ...changes }], diff: true });

// Every user, as a Gamemaster's socket reads them.
async function getLive(client: Socket): Promise<Record<string, any>[]> {
  const reply = await modify(client, "get", { query: {}, broadcast: false });
  assert.equal(reply.error, undefined, JSON.stringify(reply.error));
  return (reply.result ?? []) as Record<string, any>[];
}

const users = async (socket: string): Promise<number> => (await status(socket)).users as number;

// ---------------------------------------------------------------------------------------------

before(async () => {
  mkdirSync(resolve(TABLE, "Config"), { recursive: true });
  linkSystem(TABLE);
  if (FAKE && !existsSync(resolve(TABLE, "Config/license.json"))) await signFakeLicense(TABLE);
  else assert.ok(existsSync(resolve(TABLE, "Config/license.json")), `${TABLE} holds no license; the real Foundry needs a signed one`);
});

after(() => {
  for (const at of linked) if (isLink(at)) rmSync(at);
  rmSync(SCRATCH, { recursive: true, force: true });
});

test("a table answers under /play/1 on its Unix socket only", { timeout: 120_000 }, async () => {
  const table = await startTable();
  try {
    const res = await request(table.socket, `/${PREFIX}/api/status`);
    assert.equal(res.status, 200);
    assert.deepEqual(JSON.parse(res.body), { active: false, version: "14.371" });
    assert.equal((await request(table.socket, "/api/status")).status, 404, "status answered without the prefix");

    // Signed, without a world: the entry page sends to setup.
    const entry = await request(table.socket, `/${PREFIX}`);
    assert.equal(entry.status, 302);
    assert.equal(entry.headers.location, `/${PREFIX}/setup`);
    // Without an administrator password (Config/admin.txt) setup is open to anyone who reaches
    // the table; with one, a visitor is sent to /auth.
    const setup = await request(table.socket, `/${PREFIX}/setup`);
    if (existsSync(resolve(TABLE, "Config/admin.txt"))) assert.equal(setup.headers.location, `/${PREFIX}/auth`);
    else assert.equal(setup.status, 200);
    const slash = await request(table.socket, `/${PREFIX}/`);
    assert.equal(slash.status, 302);
    assert.equal(slash.headers.location, `/${PREFIX}`);

    // The EULA dialog loads this file; Express refuses to send it from a path under a dot folder.
    assert.equal((await request(table.socket, `/${PREFIX}/license.html`)).status, 200);

    const mode = statSync(table.socket);
    assert.ok(mode.isSocket(), "foundry.sock is not a socket");
    assert.equal(mode.mode & 0o022, 0, `group or others may connect: ${(mode.mode & 0o777).toString(8)}`);

    if (process.platform === "linux") {
      const tcp = execFileSync("ss", ["-ltnp"], { encoding: "utf8" });
      assert.doesNotMatch(tcp, new RegExp(`pid=${table.child.pid},`), "Foundry opened a TCP listener");
    }
  } finally {
    await table.stop();
  }
});

// Without an administrator password every request counts as admin. Foundry reads Config/admin.txt
// at start: pbkdf2(password, passwordSalt from options.json, 1000, 64, sha512) as hex.
test("an administrator password in Config/admin.txt closes setup until it is given", { timeout: 120_000 }, async () => {
  const admin = resolve(TABLE, "Config/admin.txt");
  const kept = existsSync(admin) ? readFileSync(admin, "utf8") : undefined;
  const salt = randomBytes(32).toString("hex");
  const password = randomBytes(16).toString("hex");
  writeFileSync(admin, hash(password, salt));
  const table = await startTable({ options: { passwordSalt: salt } });
  try {
    assert.equal((await request(table.socket, `/${PREFIX}/setup`)).headers.location, `/${PREFIX}/auth`);
    assert.equal((await request(table.socket, `/${PREFIX}/auth`)).status, 200);

    const wrong = await post(table.socket, `/${PREFIX}/auth`, { adminPassword: "wrong" });
    assert.equal(wrong.status, 401);
    assert.equal(wrong.headers.location, undefined);
    const tried = await post(table.socket, `/${PREFIX}/setup`, { action: "adminPassword", adminPassword: "wrong" });
    assert.equal(tried.status, 401);
    assert.match(JSON.parse(tried.body).error, /administrator permission/);
    assert.equal((await post(table.socket, `/${PREFIX}/auth`, { adminPassword: password }, {})).status, 400, "a POST without Origin was taken");

    const right = await post(table.socket, `/${PREFIX}/auth`, { adminPassword: password });
    assert.equal(right.status, 302);
    assert.equal(right.headers.location, `/${PREFIX}/setup`);
    const session = ([] as string[]).concat(right.headers["set-cookie"] ?? []).map((c) => /^session=([^;]+)/.exec(c)?.[1]).filter(Boolean).at(-1);
    assert.ok(session, "no session cookie after the admin sign-in");
    assert.equal((await request(table.socket, `/${PREFIX}/setup`, { headers: { cookie: `session=${session}` } })).status, 200);
    const checked = await post(table.socket, `/${PREFIX}/setup`, { action: "adminPassword", adminPassword: password });
    assert.equal(checked.status, 200);
    assert.deepEqual(JSON.parse(checked.body), { result: true });
  } finally {
    await table.stop();
    if (kept === undefined) rmSync(admin, { force: true });
    else writeFileSync(admin, kept);
  }
});

test("a second process on the same data path is refused while the first runs", { timeout: 120_000 }, async () => {
  const first = await startTable();
  try {
    const second = spawnFoundry(TABLE);
    const exit = await second.exited;
    assert.notEqual(exit.code, 0, "the second process did not fail");
    assert.match(second.log(), /already locked by another process/);
    assert.equal((await status(first.socket)).active, false, "the first process stopped answering");
  } finally {
    await first.stop();
  }
});

// Foundry sets its signal handlers only after IP discovery, which --noipdiscovery skips.
test("with --noipdiscovery, SIGTERM exits with 0, removes the socket and frees the lock", { timeout: 120_000 }, async () => {
  const table = await startTable({ args: ["--noipdiscovery"] });
  table.child.kill("SIGTERM");
  assert.deepEqual(await table.exited, { code: 0, signal: null });
  assert.equal(existsSync(table.socket), false, "the socket was left behind");
  assert.equal(existsSync(resolve(TABLE, "Config/options.json.lock")), false, "the lock is still held");
  const again = await startTable();
  await again.stop();
});

// The real one's IP discovery took 1.5-2 s in the test LXC; this SIGTERM comes right after the first answer.
test("SIGTERM during IP discovery kills the process: the socket stays, the lock is freed", { timeout: 120_000 }, async () => {
  const table = await startTable();
  table.child.kill("SIGTERM");
  assert.deepEqual(await table.exited, { code: null, signal: "SIGTERM" });
  assert.ok(existsSync(table.socket), "the socket was removed");
  assert.equal(existsSync(resolve(TABLE, "Config/options.json.lock")), false, "the lock is still held");
  const again = await startTable();
  await again.stop();
});

test("a stale socket file stops the next start until it is removed", { timeout: 120_000 }, async () => {
  const socket = socketOf(TABLE);
  rmSync(socket, { force: true });
  // A listener killed without cleanup leaves a socket file nobody answers on.
  const holder = spawn(process.execPath, ["-e", `require("node:net").createServer().listen(${JSON.stringify(socket)}, () => console.log("up"))`]);
  await new Promise<void>((ok) => holder.stdout.once("data", () => ok()));
  holder.kill("SIGKILL");
  await new Promise((ok) => holder.once("exit", ok));
  assert.ok(existsSync(socket));

  writeOptions(TABLE);
  const blocked = spawnFoundry(TABLE);
  const exit = await blocked.exited;
  assert.notEqual(exit.code, 0, "Foundry started on a stale socket file");
  assert.match(blocked.log(), /EADDRINUSE/);

  const table = await startTable();
  await table.stop();
});

test("two processes started at once on one data path: exactly one wins", { timeout: 120_000 }, async () => {
  writeOptions(TABLE);
  rmSync(socketOf(TABLE), { force: true });
  const runs = [spawnFoundry(TABLE), spawnFoundry(TABLE)];
  try {
    const loser = await Promise.race(runs.map((r, i) => r.exited.then(() => i)));
    const winner = runs[1 - loser];
    assert.notEqual(runs[loser].child.exitCode, 0, "a process exited cleanly");
    assert.match(runs[loser].log(), /already locked by another process|Lock file is already being held/);
    await until("the winner answers", async () => {
      try {
        return (await status(winner.socket)).version === "14.371";
      } catch {
        return false;
      }
    }, 30_000);
    assert.equal(winner.child.exitCode, null, "the winner exited too");
    assert.ok(existsSync(resolve(TABLE, "Config/options.json.lock")), "the winner holds no lock");
  } finally {
    for (const r of runs) if (r.child.exitCode === null && r.child.signalCode === null) r.child.kill("SIGKILL");
    await Promise.all(runs.map((r) => r.exited));
    rmSync(resolve(TABLE, "Config/options.json.lock"), { recursive: true, force: true });
    rmSync(socketOf(TABLE), { force: true });
  }
});

test("after a SIGKILL the lock holds until its directory is removed", { timeout: 120_000 }, async () => {
  const table = await startTable();
  table.child.kill("SIGKILL");
  await table.exited;
  rmSync(table.socket, { force: true });

  const blocked = spawnFoundry(TABLE);
  assert.notEqual((await blocked.exited).code, 0, "Foundry started while the killed process' lock was fresh");
  assert.match(blocked.log(), /already locked by another process/);

  const lock = resolve(TABLE, "Config/options.json.lock");
  assert.ok(existsSync(lock), "no lock directory left behind");
  rmSync(lock, { recursive: true });
  const again = await startTable();
  await again.stop();
});

test("a world made from files launches with --world", { timeout: 120_000 }, async () => {
  const world = createWorld("contract-world");
  linkWorld("contract-world");
  const table = await startTable({ world: "contract-world" });
  try {
    const st = await status(table.socket);
    assert.deepEqual(Object.keys(st).sort(), ["active", "system", "systemVersion", "uptime", "users", "version", "world"]);
    assert.equal(st.active, true, JSON.stringify(st));
    assert.equal(st.version, "14.371");
    assert.equal(st.world, "contract-world");
    assert.equal(st.system, "dnd5e");
    assert.equal(st.systemVersion, SYSTEM_VERSION);
    assert.equal(st.users, 0);
    assert.equal(typeof st.uptime, "number");

    const entry = await request(table.socket, `/${PREFIX}`);
    assert.equal(entry.status, 302);
    assert.equal(entry.headers.location, `/${PREFIX}/join`);
    assert.equal((await request(table.socket, `/${PREFIX}/join`)).status, 200);
    assert.equal((await request(table.socket, `/${PREFIX}/setup`)).headers.location, `/${PREFIX}/join`);
    const system = await request(table.socket, `/${PREFIX}/systems/dnd5e/system.json`);
    assert.equal(system.status, 200, "the linked system's files are not served");
    assert.equal(JSON.parse(system.body).version, SYSTEM_VERSION);
  } finally {
    await table.stop();
    unlinkWorld("contract-world");
  }

  const manifest = JSON.parse(readFileSync(resolve(world, "world.json"), "utf8"));
  assert.equal(typeof manifest.lastPlayed, "string", "lastPlayed not added");
  assert.equal(typeof manifest.flags, "object", "flags not added");
  for (const c of COLLECTIONS) assert.ok(existsSync(resolve(world, "data", c, "CURRENT")), `no LevelDB data/${c}`);
  // An empty users database gets a Gamemaster.
  const written = await readUsers(world);
  assert.deepEqual(written.map((u) => [u.name, u.role]), [["Gamemaster", 4]]);
});

test("a world that fails validation still starts the server, without a world", { timeout: 120_000 }, async () => {
  createWorld("contract-broken", { coreVersion: false });
  linkWorld("contract-broken");
  const table = await startTable({ world: "contract-broken" });
  try {
    assert.deepEqual(await status(table.socket), { active: false, version: "14.371" });
  } finally {
    await table.stop();
    unlinkWorld("contract-broken");
  }
});

test("written users join with their password; wrong and blocked ones are refused", { timeout: 120_000 }, async () => {
  const world = createWorld("contract-users");
  const alice = { id: userId("alice"), name: "alice", role: 4, password: "pw-a" } as const;
  const bob = { id: userId("bob"), name: "bob", role: 1, password: "pw-b" } as const;
  const carol = { id: userId("carol"), name: "carol", role: 0, password: "pw-c" } as const;
  await writeUsers(world, [alice, bob, carol]);
  linkWorld("contract-users");
  let aliceSession: string | undefined;
  const table = await startTable({ world: "contract-users" });
  try {
    // Every POST needs Origin equal to protocol://Host, or Sec-Fetch-Site: same-origin.
    const foreign: Record<string, string>[] = [{}, { origin: "http://evil.example" }, { "sec-fetch-site": "cross-site", origin: ORIGIN }];
    for (const headers of foreign) {
      const refused = await join(table.socket, alice.id, alice.password, headers);
      assert.equal(refused.status, 400, JSON.stringify(headers));
      assert.deepEqual(JSON.parse(refused.body), { error: "The request could not be processed." });
    }
    assert.ok((await join(table.socket, alice.id, alice.password, { "sec-fetch-site": "same-origin" })).ok, "same-origin join refused");

    const a = await join(table.socket, alice.id, alice.password);
    assert.equal(a.status, 200);
    assert.deepEqual(JSON.parse(a.body), { request: "join", status: "success", message: "JOIN.LoginSuccess", redirect: `/${PREFIX}/game` });
    // session is set twice; only the last one opens the game.
    assert.equal(a.sessions.length, 2, a.setCookie.join("\n"));
    const last = a.setCookie.filter((c) => c.startsWith("session=")).at(-1) ?? "";
    for (const attr of [/Max-Age=86400/, /Path=\//, /HttpOnly/, /SameSite=Strict/]) assert.match(last, attr);
    assert.doesNotMatch(last, /Secure/);
    assert.ok(a.setCookie.some((c) => c.startsWith(`device-${alice.id}=`) && /Max-Age=2592000/.test(c)), "no device cookie");
    const firstGame = await game(table.socket, a.sessions[0]);
    assert.equal(firstGame.status, 302, "the first session cookie opened the game");
    assert.equal((await game(table.socket, a.cookie)).status, 200, "alice's session did not open the game");
    aliceSession = a.cookie;

    assert.ok((await join(table.socket, bob.id, bob.password)).ok, "bob refused");
    const wrong = await join(table.socket, bob.id, "wrong");
    assert.equal(wrong.ok, false, "bob joined with a wrong password");
    assert.equal(wrong.status, 401);
    for (const pw of ["", carol.password]) {
      const blocked = await join(table.socket, carol.id, pw);
      assert.equal(blocked.ok, false, "blocked carol joined");
      assert.equal(blocked.status, 401);
    }
    assert.equal((await join(table.socket, userId("nobody"), "x")).status, 401, "an unknown user was not refused");

    const anonymous = await game(table.socket);
    assert.equal(anonymous.status, 302, "the game opened without a session");
    assert.equal(anonymous.headers.location, `/${PREFIX}/join`);
  } finally {
    await table.stop();
  }

  // A member removed later is blocked even with the password they knew; sessions do not survive a restart.
  await writeUsers(world, [{ ...bob, role: 0 }]);
  const again = await startTable({ world: "contract-users" });
  try {
    assert.equal((await join(again.socket, bob.id, bob.password)).ok, false, "removed bob joined with his old password");
    assert.equal((await game(again.socket, aliceSession)).status, 302, "a session survived the restart");
    assert.ok((await join(again.socket, alice.id, alice.password)).ok, "alice refused after the rewrite");
  } finally {
    await again.stop();
    unlinkWorld("contract-users");
  }
});

// The proxy forwards Foundry's session cookie only if it is the one the join gave that person
// (src/proxy.ts), so Foundry must not hand out another one while they play.
test("the session the join gives is kept: the game page and the game socket set no other", { timeout: 120_000 }, async () => {
  const world = createWorld("contract-session");
  const alice = { id: userId("alice"), name: "alice", role: 4, password: "pw-a" } as const;
  await writeUsers(world, [alice]);
  linkWorld("contract-session");
  const table = await startTable({ world: "contract-session" });
  try {
    const a = await join(table.socket, alice.id, alice.password);
    assert.ok(a.ok, "alice could not join");
    const first = await game(table.socket, a.cookie);
    assert.equal(first.status, 200);
    const newSession = (r: Answer) => ([] as string[]).concat(r.headers["set-cookie"] ?? []).filter((c) => c.startsWith("session="));
    assert.deepEqual(newSession(first), [], "the game page set a new session cookie");
    const socket = await connectAs(table.socket, a.cookie!);
    await until("alice counted", async () => (await users(table.socket)) === 1);
    const again = await game(table.socket, a.cookie);
    assert.equal(again.status, 200, "the join's session no longer opens the game");
    assert.deepEqual(newSession(again), [], "the game page set a new session cookie after the socket");
    socket.close();
  } finally {
    await table.stop();
    unlinkWorld("contract-session");
  }
});

test("ten failed joins lock the user out on that device with 429", { timeout: 120_000 }, async () => {
  const world = createWorld("contract-limit");
  const erin = { id: userId("erin"), name: "erin", role: 1, password: "pw-e" } as const;
  await writeUsers(world, [{ id: userId("alice"), name: "alice", role: 4, password: "pw-a" }, erin]);
  linkWorld("contract-limit");
  const table = await startTable({ world: "contract-limit" });
  try {
    for (let i = 0; i < 10; i++) assert.equal((await join(table.socket, erin.id, `wrong-${i}`)).status, 401);
    const locked = await join(table.socket, erin.id, erin.password);
    assert.equal(locked.status, 429, "the 11th try was not limited");
    const wait = Number(locked.headers["retry-after"]);
    assert.ok(wait > 0 && wait <= 300, `Retry-After ${locked.headers["retry-after"]}`);
    assert.equal(locked.body, "JOIN.ErrorTooManyAttempts");
    assert.ok((await join(table.socket, userId("alice"), "pw-a")).ok, "another user was locked out too");
  } finally {
    await table.stop();
    unlinkWorld("contract-limit");
  }
});

test("players are counted live, and users are created and blocked without a restart", { timeout: 120_000 }, async () => {
  const world = createWorld("contract-live");
  const alice = { id: userId("alice"), name: "alice", role: 4, password: "pw-a" } as const;
  const bob = { id: userId("bob"), name: "bob", role: 1, password: "pw-b" } as const;
  const dave = { id: userId("dave"), name: "Dave", role: 1, password: "pw-d" } as const;
  await writeUsers(world, [alice, bob]);
  linkWorld("contract-live");
  const table = await startTable({ world: "contract-live" });
  try {
    assert.equal(await users(table.socket), 0);

    // A socket without a valid session is not counted.
    const anonymous = await connectAs(table.socket, "no-such-session");
    await sleep(300);
    assert.equal(await users(table.socket), 0, "an anonymous socket was counted");
    anonymous.close();

    const b = await join(table.socket, bob.id, bob.password);
    assert.ok(b.ok, "bob could not join");
    await assert.rejects(connectAs(table.socket, b.cookie!, "http://evil.example"), "a socket from a foreign Origin connected");
    const bobSocket = await connectAs(table.socket, b.cookie!);
    await until("bob counted", async () => (await users(table.socket)) === 1);
    // Only a Gamemaster creates users.
    const denied = await createLive(bobSocket, dave);
    assert.ok(denied.error, `a player created a user: ${JSON.stringify(denied).slice(0, 200)}`);
    bobSocket.close();
    await until("bob gone", async () => (await users(table.socket)) === 0);
    const watcher = await connectAs(table.socket, (await join(table.socket, bob.id, bob.password)).cookie!);
    const seen: unknown[] = [];
    watcher.on("modifyDocument", (event: unknown) => seen.push(event));

    const a = await join(table.socket, alice.id, alice.password);
    assert.ok(a.ok, "alice could not join");
    const gm = await connectAs(table.socket, a.cookie!);
    try {
      // The portal's own Gamemaster socket counts: the table looks in use while it is open.
      await until("gm and bob counted", async () => (await users(table.socket)) === 2);

      const created = await createLive(gm, dave, { tabletop: { uid: "dave" } });
      assert.equal(created.error, undefined, JSON.stringify(created.error));
      assert.equal(created.result?.[0]?._id, dave.id);
      // Other players are told about the new user, but not its password.
      await until("bob saw the new user", () => seen.length > 0);
      assert.doesNotMatch(JSON.stringify(seen), new RegExp(dave.password), "a player received the new user's password");
      const twin = await createLive(gm, { ...dave, id: userId("dave-2") });
      assert.match(String(twin.error?.message), /unique/, "a second user with the same name was created");

      // A get reads every user, without password hashes; the flags given on create are kept, and a
      // flags update is merged into them.
      const all = await getLive(gm);
      assert.deepEqual(all.map((u) => u._id).sort(), [alice.id, bob.id, dave.id].sort());
      for (const u of all) {
        assert.equal(u.password, "", `${u.name}'s password hash was sent`);
        assert.equal(u.passwordSalt, "", `${u.name}'s password salt was sent`);
      }
      assert.deepEqual(all.find((u) => u._id === dave.id)?.flags, { tabletop: { uid: "dave" } });
      const flagged = await updateLive(gm, dave.id, { flags: { other: { seen: true } } });
      assert.equal(flagged.error, undefined, JSON.stringify(flagged.error));
      assert.deepEqual((await getLive(gm)).find((u) => u._id === dave.id)?.flags, { tabletop: { uid: "dave" }, other: { seen: true } });

      const d = await join(table.socket, dave.id, dave.password);
      assert.ok(d.ok, "dave refused right after live creation");
      const daveSocket = await connectAs(table.socket, d.cookie!);
      let dropped = "";
      daveSocket.on("disconnect", (reason) => (dropped = reason));
      await until("dave counted", async () => (await users(table.socket)) === 3);

      // Blocking live (role 0 and a password nobody knows) ends what dave already has: his socket
      // and his session.
      const blocked = await updateLive(gm, dave.id, { role: 0, password: "pw-blocked" });
      assert.equal(blocked.error, undefined, JSON.stringify(blocked.error));
      await until("dave's socket dropped", () => dropped !== "");
      assert.equal(dropped, "io server disconnect");
      await until("dave not counted", async () => (await users(table.socket)) === 2);
      const old = await game(table.socket, d.cookie);
      assert.equal(old.status, 302, "dave's old session still opens the game");
      assert.equal((await join(table.socket, dave.id, dave.password)).ok, false, "dave joined after being blocked live");
      assert.equal((await join(table.socket, dave.id, "pw-blocked")).ok, false, "blocked dave joined with the new password");
      assert.ok(gm.connected, "blocking dave dropped the Gamemaster's socket");

      // Added back with a new password: that one joins, the old one does not.
      const back = await updateLive(gm, dave.id, { role: 1, password: "pw-d2" });
      assert.equal(back.error, undefined, JSON.stringify(back.error));
      assert.equal((await join(table.socket, dave.id, "pw-d2")).ok, true, "dave refused with his new password");
      assert.equal((await join(table.socket, dave.id, dave.password)).ok, false, "dave joined with his old password");
    } finally {
      gm.close();
      watcher.close();
    }
  } finally {
    await table.stop();
    unlinkWorld("contract-live");
  }

  // Live changes are on disk after the SIGTERM stop; Foundry hashed the plain password.
  const stored = (await readUsers(world)).find((u) => u._id === dave.id);
  assert.ok(stored, "dave missing from the world after stop");
  assert.equal(stored.role, 1);
  assert.match(stored.passwordSalt, /^[0-9a-f]{64}$/);
  assert.equal(stored.password, hash("pw-d2", stored.passwordSalt));
  assert.deepEqual(stored.flags, { tabletop: { uid: "dave" }, other: { seen: true } });
});

test("license: the key, then the EULA, write Config/license.json; nothing loads until it is signed", { timeout: 120_000, skip: LICENSE_ONLY_FAKE }, async () => {
  const dataPath = resolve(SCRATCH, "unlicensed");
  const license = resolve(dataPath, "Config/license.json");
  linkSystem(dataPath);
  createWorld("contract-unsigned");
  linkWorld("contract-unsigned", dataPath);
  const table = await startTable({ dataPath, world: "contract-unsigned" });
  try {
    assert.deepEqual(await status(table.socket), { active: false, version: "14.371" }, "a world loaded without a license");
    assert.equal((await request(table.socket, `/${PREFIX}`)).headers.location, `/${PREFIX}/license`);
    assert.equal((await request(table.socket, `/${PREFIX}/license`)).status, 200);
    assert.equal((await post(table.socket, `/${PREFIX}/license`, { licenseKey: FAKE_KEY }, {})).status, 400, "a POST without Origin was taken");

    assert.equal((await post(table.socket, `/${PREFIX}/license`, { licenseKey: "not-a-key" })).status, 200);
    assert.equal(existsSync(license), false, "a malformed key was written");

    assert.equal((await post(table.socket, `/${PREFIX}/license`, { licenseKey: FAKE_KEY })).status, 200);
    const keyed = JSON.parse(readFileSync(license, "utf8"));
    assert.deepEqual(Object.keys(keyed).sort(), ["host", "license", "time", "version"]);
    assert.equal(keyed.license, FAKE_KEY.replaceAll("-", ""));
    assert.equal((await request(table.socket, `/${PREFIX}`)).headers.location, `/${PREFIX}/license`, "the key alone signed it");

    const agreed = await post(table.socket, `/${PREFIX}/license`, { agree: "on" });
    assert.equal(agreed.status, 302);
    assert.equal(agreed.headers.location, `/${PREFIX}/setup`);
    assert.equal(typeof JSON.parse(readFileSync(license, "utf8")).signature, "string");
    assert.equal((await request(table.socket, `/${PREFIX}`)).headers.location, `/${PREFIX}/setup`);
    // After signing, /license redirects to "/" and ignores the prefix.
    assert.equal((await request(table.socket, `/${PREFIX}/license`)).headers.location, "/");
  } finally {
    await table.stop();
    unlinkWorld("contract-unsigned", dataPath);
  }
});

test("license: declining the EULA clears the key and quits", { timeout: 120_000, skip: LICENSE_ONLY_FAKE }, async () => {
  const dataPath = resolve(SCRATCH, "declined");
  const table = await startTable({ dataPath });
  try {
    await post(table.socket, `/${PREFIX}/license`, { licenseKey: FAKE_KEY });
    await post(table.socket, `/${PREFIX}/license`, { decline: "on" }).catch(() => undefined);
    assert.deepEqual(await table.exited, { code: 0, signal: null });
    assert.equal(JSON.parse(readFileSync(resolve(dataPath, "Config/license.json"), "utf8")).license, null);
  } finally {
    await table.stop();
  }
});
