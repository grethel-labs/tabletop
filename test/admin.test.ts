// The admin page and its actions, through fastify.inject, with the real table manager on the fake
// Foundry: EULA, force unload, module installs, the release upload, and what the page shows.
import { test } from "node:test";
import { createHash } from "node:crypto";
import assert from "node:assert/strict";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import type { FastifyInstance, LightMyRequestResponse } from "fastify";
import { io, type Socket } from "socket.io-client";
import { Admin, controlStatus, PortalLog } from "../src/admin.ts";
import { LdapUnavailable } from "../src/auth/ldap.ts";
import { CampaignStore } from "../src/campaigns.ts";
import type { Config } from "../src/config.ts";
import { licenseState } from "../src/foundry/license.ts";
import { serverJoin } from "../src/foundry/live.ts";
import { releaseDir } from "../src/foundry/release.ts";
import type { Table } from "../src/foundry/table.ts";
import { ensureLayout, type Layout } from "../src/layout.ts";
import { Membership } from "../src/membership.ts";
import { People } from "../src/people.ts";
import { type AuthOps, TableRefused } from "../src/ports.ts";
import type { Person } from "../src/rules.ts";
import { TableManager } from "../src/tables.ts";
import { buildServer } from "../src/web/server.ts";
import { FakeSite } from "./fixtures/fake-foundry-site.ts";
import { FAKE_FOUNDRY } from "./helpers/foundry-dir.ts";
import { makeZip, type ZipItem } from "./helpers/zip.ts";

const FORM = "application/x-www-form-urlencoded";
const GIB = 2 ** 30;
const SECRETS = {
  adminPassword: "admin-password-for-admin-tests",
  portalKey: "portal-key-for-the-admin-tests-0123",
  bindPassword: "bind-password-for-admin-tests",
  licenseKeys: ["AAAAAAAAAAAAAAAAAAAAAAA1", "BBBBBBBBBBBBBBBBBBBBBBB2", "CCCCCCCCCCCCCCCCCCCCCCC3"],
};
const person = (uid: string, name: string): Person => ({ uid, name, admin: false });
const GROUP = [person("alice", "Alice A"), person("bob", "Bob B")];

interface Options {
  // Copy the fake release into the cache, as a finished download would.
  release?: boolean;
  // Give the tables a license.json the fake takes as signed.
  signed?: boolean;
  memoryMax?: string;
  directory?: () => Promise<Person[]>;
  maxUpload?: number;
  licenseKeys?: string[];
}

function setup(o: Options = {}) {
  const root = mkdtempSync(resolve(tmpdir(), "admin-"));
  // The fake Foundry imports packages (classic-level); a copy of it under root finds them here.
  symlinkSync(resolve(import.meta.dirname, "../node_modules"), resolve(root, "node_modules"), "dir");
  const layout = ensureLayout(resolve(root, "data"), resolve(root, "cache"));
  const system = resolve(layout.shared.systems, "dnd5e");
  mkdirSync(system, { recursive: true });
  writeFileSync(resolve(system, "system.json"), JSON.stringify({ id: "dnd5e", version: "6.1.2" }));
  if (o.release ?? true) cpSync(FAKE_FOUNDRY, releaseDir(layout, "14.371"), { recursive: true });
  if (o.signed) {
    for (const n of [1, 2, 3]) {
      mkdirSync(resolve(layout.tables, String(n), "Config"), { recursive: true });
      writeFileSync(
        resolve(layout.tables, String(n), "Config/license.json"),
        JSON.stringify({ host: "test", license: SECRETS.licenseKeys[n - 1], version: "11.293", time: new Date(), signature: "fake" }),
      );
    }
  }
  const cfg: Config = {
    dataDir: resolve(root, "data"),
    cacheDir: resolve(root, "cache"),
    port: 8080,
    foundryVersion: "14.371",
    licenseKeys: o.licenseKeys ?? SECRETS.licenseKeys,
    group: "tabletop",
    publicUrl: "http://localhost:8080",
    ldap: { url: "ldaps://ldap.test", ca: "-----BEGIN CERTIFICATE-----", bindDn: "uid=r", bindPassword: SECRETS.bindPassword, userBase: "cn=users", groupBase: "cn=groups" },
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
  const site = new FakeSite({ username: "u", password: "p" });
  let admin: Admin | undefined;
  const manager = new TableManager(cfg, layout, { dir: releaseDir(layout, "14.371"), build: "14.371" }, store, {
    table: { readyMs: 20_000, stopMs: 5_000 },
    memoryMax: () => o.memoryMax ?? String(16 * GIB),
    names: (uid) => people.name(uid),
    log,
    ready: (n) => admin?.refusal(n),
  });
  const membership = new Membership(cfg, o.directory ?? (async () => GROUP), manager, { log });
  admin = new Admin({ cfg, layout, manager, membership, log: portalLog, fetch: site.fetch, maxUpload: o.maxUpload });
  const unstubbed = async (): Promise<never> => {
    throw new Error("not stubbed");
  };
  const auth: AuthOps = {
    ldapSignIn: async (_cfg, _access, uid, password) => GROUP.find((p) => p.uid === uid && password === `pw-${uid}`) ?? null,
    ldapMembers: async () => GROUP,
    ldapAccess: async (_cfg, _access, uid) => ({ member: GROUP.some((p) => p.uid === uid), admin: false }),
    oidcStart: unstubbed,
    oidcFinish: unstubbed,
    admitOidc: unstubbed,
  };
  const app = buildServer({ cfg, layout, campaigns: store, tables: manager, auth, people, admin, clock: Date.now, log });
  return { root, layout, cfg, store, manager, membership, admin, portalLog, site, app };
}

async function stopAll(m: TableManager): Promise<void> {
  const admin: Person = { uid: "admin", name: "Administrator", admin: true };
  for (const n of [1, 2, 3]) await m.unload(admin, n).catch(() => undefined);
}

type Agent = { cookie: string; csrf: string };

function cookiePair(res: LightMyRequestResponse, name: string): string {
  const h = res.headers["set-cookie"];
  const line = (h === undefined ? [] : Array.isArray(h) ? h : [h]).find((c) => c.startsWith(`${name}=`));
  assert.ok(line, `no ${name} cookie set`);
  return line.split(";")[0]!;
}

function csrfOf(body: string): string {
  const m = /name="csrf" value="([^"]+)"/.exec(body);
  assert.ok(m, "no csrf field on the page");
  return m[1]!;
}

const form = (fields: Record<string, string>): string => new URLSearchParams(fields).toString();

async function signInWith(app: FastifyInstance, path: string, fields: Record<string, string>): Promise<Agent> {
  const f = await app.inject({ method: "GET", url: "/signin" });
  const res = await app.inject({
    method: "POST",
    url: path,
    headers: { cookie: cookiePair(f, "tt_form"), "content-type": FORM },
    payload: form({ csrf: csrfOf(f.body), ...fields }),
  });
  assert.equal(res.statusCode, 303, res.body);
  const cookie = cookiePair(res, "tt");
  const home = await app.inject({ method: "GET", url: "/", headers: { cookie } });
  return { cookie, csrf: csrfOf(home.body) };
}

const signIn = (app: FastifyInstance, uid: string) => signInWith(app, "/signin/ldap", { uid, password: `pw-${uid}` });
const signInAdmin = (app: FastifyInstance) => signInWith(app, "/signin/admin", { password: SECRETS.adminPassword });

const get = (app: FastifyInstance, a: Agent, url: string) => app.inject({ method: "GET", url, headers: { cookie: a.cookie } });

const post = (app: FastifyInstance, a: Agent, url: string, fields: Record<string, string> = {}) =>
  app.inject({ method: "POST", url, headers: { cookie: a.cookie, "content-type": FORM }, payload: form({ csrf: a.csrf, ...fields }) });

// A multipart form as a browser sends it: the csrf field first, then the file.
function upload(app: FastifyInstance, a: Agent, zip: Buffer, csrf = a.csrf) {
  const boundary = "----tabletop-test-boundary";
  const payload = Buffer.concat([
    Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="csrf"\r\n\r\n${csrf}\r\n`),
    Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="zip"; filename="FoundryVTT-Node-14.371.zip"\r\nContent-Type: application/zip\r\n\r\n`),
    zip,
    Buffer.from(`\r\n--${boundary}--\r\n`),
  ]);
  return app.inject({ method: "POST", url: "/admin/release", headers: { cookie: a.cookie, "content-type": `multipart/form-data; boundary=${boundary}` }, payload });
}

// The fake release as a zip with everything at the top, like Foundry's Node.js zip.
function releaseZip(build = 371): Buffer {
  const items: ZipItem[] = [];
  for (const name of readdirSync(FAKE_FOUNDRY)) {
    let data = readFileSync(resolve(FAKE_FOUNDRY, name));
    if (name === "package.json") {
      const pkg = JSON.parse(data.toString("utf8"));
      pkg.release.build = build;
      data = Buffer.from(JSON.stringify(pkg));
    }
    items.push({ name, data });
  }
  return makeZip(items);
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

async function until(what: string, check: () => Promise<boolean> | boolean, ms = 10_000): Promise<void> {
  const start = Date.now();
  while (!(await check())) {
    if (Date.now() - start > ms) throw new Error(`${what} not within ${ms} ms`);
    await new Promise((r) => setTimeout(r, 50));
  }
}

function audit(layout: Layout): { actor: string; action: string; table: number; campaign: string }[] {
  const file = resolve(layout.portal, "audit.log");
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l));
}

test("a non-admin, also a game master, gets 403 on every /admin route and changes nothing", { timeout: 60_000 }, async () => {
  const s = setup({ signed: true });
  await s.admin.start();
  const { id } = s.store.create("Lost Mine", "alice");
  const alice = await signIn(s.app, "alice");
  await s.manager.load(person("alice", "Alice A"), id, 1);
  try {
    assert.equal((await get(s.app, alice, "/admin")).statusCode, 403);
    assert.equal((await get(s.app, alice, "/admin/eula")).statusCode, 403);
    const sha = "0".repeat(64);
    for (const [url, fields] of [
      ["/admin/eula", { sha256: sha }],
      ["/admin/tables/1/unload", {}],
      ["/admin/modules", { url: "https://raw.githubusercontent.com/someone/my-mod/main/module.json" }],
      ["/admin/release", {}],
    ] as const) {
      const res = await post(s.app, alice, url, fields);
      assert.equal(res.statusCode, 403, `${url} answered ${res.statusCode}`);
    }
    assert.equal((await upload(s.app, alice, releaseZip())).statusCode, 403, "multipart upload");
    assert.equal(s.manager.loaded(1), id, "a GM force-unloaded");
    assert.equal(existsSync(resolve(s.layout.portal, "eula.json")), false);
    assert.deepEqual(s.site.requests, [], "a module was fetched");
  } finally {
    await stopAll(s.manager);
  }
});

test("admin POSTs need the session's csrf", async () => {
  const s = setup();
  const admin = await signInAdmin(s.app);
  const forged = { ...admin, csrf: "forged" };
  assert.equal((await post(s.app, forged, "/admin/tables/1/unload")).statusCode, 403);
  assert.equal((await post(s.app, forged, "/admin/modules", { url: "https://github.com/x" })).statusCode, 403);
  assert.equal((await upload(s.app, admin, releaseZip(), "forged")).statusCode, 403);
  await s.admin.start();
  const sha = /name="sha256" value="([0-9a-f]{64})"/.exec((await get(s.app, admin, "/admin/eula")).body)?.[1];
  assert.ok(sha);
  assert.equal((await post(s.app, forged, "/admin/eula", { sha256: sha })).statusCode, 403);
  assert.equal(existsSync(resolve(s.layout.portal, "eula.json")), false, "a forged form accepted the EULA");
});

test("force unload stops a table that has users; the audit line names the admin", { timeout: 60_000 }, async () => {
  const s = setup({ signed: true });
  await s.admin.start();
  const { id } = s.store.create("Lost Mine", "alice");
  s.store.update(id, { members: { alice: "gm", bob: "player" } });
  const admin = await signInAdmin(s.app);
  try {
    await s.manager.load(person("alice", "Alice A"), id, 1);
    const table = s.manager.table(1)!;
    const socket = await connectAs(table, await serverJoin(table, "bob", id, SECRETS.portalKey));
    try {
      await until("bob counted", async () => (await table.status()).users === 1);
      const page = (await get(s.app, admin, "/admin")).body;
      assert.match(page, /action="\/admin\/tables\/1\/unload"/);
      const res = await post(s.app, admin, "/admin/tables/1/unload");
      assert.equal(res.statusCode, 303, res.body);
      assert.equal(res.headers.location, "/admin");
    } finally {
      socket.close();
    }
    assert.equal(s.manager.loaded(1), undefined);
    assert.equal(table.pid, undefined);
    assert.deepEqual(
      audit(s.layout).map((l) => [l.actor, l.action, l.table, l.campaign]),
      [
        ["alice", "load", 1, id],
        ["admin", "force-unload", 1, id],
      ],
    );
  } finally {
    await stopAll(s.manager);
  }
});

test("the EULA page shows the release's license.html text, as text", async () => {
  const s = setup();
  await s.admin.start();
  const admin = await signInAdmin(s.app);
  const res = await get(s.app, admin, "/admin/eula");
  assert.equal(res.statusCode, 200);
  assert.match(res.body, /Fake End User License Agreement/);
  assert.match(res.body, /This text stands in for Foundry&#39;s license\.html in tests\. It is not Foundry&#39;s license\./);
  assert.doesNotMatch(res.body, /<h1>Fake End User/, "the license's own markup was put into the page");
  assert.match(res.body, /action="\/admin\/eula"/);
});

test("accepting the EULA records who and when and signs every table; a changed text is refused", { timeout: 60_000 }, async () => {
  const s = setup();
  await s.admin.start();
  assert.deepEqual(s.admin.status().tables.map((t) => t.license), ["needs-eula", "needs-eula", "needs-eula"]);
  const admin = await signInAdmin(s.app);
  assert.match((await get(s.app, admin, "/admin")).body, /Not accepted/);
  const page = (await get(s.app, admin, "/admin/eula")).body;
  const sha = /name="sha256" value="([0-9a-f]{64})"/.exec(page)?.[1];
  assert.ok(sha, "no sha256 field on the EULA page");

  const stale = await post(s.app, admin, "/admin/eula", { sha256: "0".repeat(64) });
  assert.equal(stale.statusCode, 409);
  assert.equal(existsSync(resolve(s.layout.portal, "eula.json")), false);

  const res = await post(s.app, admin, "/admin/eula", { sha256: sha });
  assert.equal(res.statusCode, 303, res.body);
  await s.admin.idle();
  for (const n of [1, 2, 3]) assert.equal(licenseState(s.manager.table(n)!), "signed", `table ${n}`);
  const record = JSON.parse(readFileSync(resolve(s.layout.portal, "eula.json"), "utf8"));
  assert.equal(record.acceptedBy, "admin");
  assert.equal(s.admin.status().eula?.by, "admin");
  assert.match((await get(s.app, admin, "/admin")).body, /Accepted by admin on 20\d\d-/);
  for (const n of [1, 2, 3]) assert.equal(s.manager.table(n)!.pid, undefined, `table ${n} was left running`);
});

test("without the release nothing starts: the failure is a state on the page, and a load says why", { timeout: 60_000 }, async () => {
  const s = setup({ release: false });
  await s.admin.start();
  const st = s.admin.status();
  assert.equal(st.release.state, "failed");
  assert.match(st.release.error ?? "", /foundry_username and foundry_password are not set/);
  assert.equal(st.dnd5e.state, "ok");
  const admin = await signInAdmin(s.app);
  const page = (await get(s.app, admin, "/admin")).body;
  assert.match(page, /foundry_username and foundry_password are not set/);
  assert.match(page, /enctype="multipart\/form-data"/);
  const { id } = s.store.create("Lost Mine", "alice");
  await assert.rejects(
    s.manager.load(person("alice", "Alice A"), id, 1),
    (e: unknown) => e instanceof TableRefused && /Foundry release is not installed/.test(e.message),
  );
  assert.deepEqual((await s.manager.views()).map((v) => v.blocked), ["setup", "setup", "setup"]);
  assert.equal((await get(s.app, admin, "/admin/eula")).statusCode, 409);
});

test("the release upload: a zip that fails a check is refused, a good one is installed, then refused", { timeout: 60_000 }, async () => {
  const s = setup({ release: false });
  await s.admin.start();
  const admin = await signInAdmin(s.app);

  const bad = await upload(s.app, admin, releaseZip(370));
  assert.equal(bad.statusCode, 400);
  assert.match(bad.body, /holds 14\.370, not 14\.371/);
  assert.equal(s.admin.status().release.state, "failed");

  const good = await upload(s.app, admin, releaseZip());
  assert.equal(good.statusCode, 303, good.body);
  assert.equal(s.admin.status().release.state, "ok");
  assert.ok(existsSync(resolve(releaseDir(s.layout, "14.371"), "main.js")));
  await s.admin.idle();
  assert.deepEqual(s.admin.status().tables.map((t) => t.license), ["needs-eula", "needs-eula", "needs-eula"]);
  assert.deepEqual(readdirSync(s.admin.uploads()).filter((f) => f.startsWith("upload-")), [], "an upload was left behind");

  const again = await upload(s.app, admin, releaseZip());
  assert.equal(again.statusCode, 409);
  assert.match(again.body, /installed already/);
});

test("a module is installed by its manifest URL; a URL on another host is refused with the reason", { timeout: 60_000 }, async () => {
  const s = setup();
  const manifest = "https://raw.githubusercontent.com/someone/my-mod/main/module.json";
  const zipUrl = "https://github.com/someone/my-mod/releases/download/v1.0.0/module.zip";
  s.site.assets.set(manifest, { json: { id: "my-mod", version: "1.0.0", download: zipUrl } });
  s.site.assets.set(zipUrl, makeZip([{ name: "module.json", data: JSON.stringify({ id: "my-mod", version: "1.0.0" }) }]));
  await s.admin.start();
  const admin = await signInAdmin(s.app);

  const res = await post(s.app, admin, "/admin/modules", { url: manifest });
  assert.equal(res.statusCode, 303, res.body);
  assert.ok(existsSync(resolve(s.layout.shared.modules, "my-mod/module.json")));
  assert.match((await get(s.app, admin, "/admin")).body, /<td>my-mod<\/td><td>1\.0\.0<\/td>/);

  const refused = await post(s.app, admin, "/admin/modules", { url: "https://evil.example/module.json" });
  assert.equal(refused.statusCode, 400);
  assert.match(refused.body, /a module manifest must be an https URL on github\.com or raw\.githubusercontent\.com/);
});

test("the admin page shows licenses, tables, the last refresh and its error, and escaped log tails", { timeout: 60_000 }, async () => {
  const s = setup({
    signed: true,
    memoryMax: String(2560 * 2 ** 20),
    directory: async () => {
      throw new LdapUnavailable("the directory cannot be reached: connect ECONNREFUSED");
    },
  });
  await s.admin.start();
  await s.membership.refresh();
  const { id } = s.store.create("Lost <Mine>", "alice");
  const admin = await signInAdmin(s.app);
  try {
    await s.manager.load(person("alice", "Alice A"), id, 1);
    for (let i = 0; i < 250; i++) s.portalLog.line(`marker-${String(i).padStart(3, "0")}.`);
    s.portalLog.line("<script>alert(1)</script>");
    const res = await get(s.app, admin, "/admin");
    assert.equal(res.statusCode, 200);
    const page = res.body;
    assert.match(page, /Release 14\.371.*Installed/s);
    assert.match(page, /<td>Table 1<\/td><td><span class="badge ok">Signed<\/span><\/td><td>Lost &lt;Mine&gt;<\/td><td><span class="badge">0 connected<\/span><\/td>/);
    assert.match(page, /<td>Table 2<\/td><td><span class="badge ok">Signed<\/span><\/td><td><span class="badge free">Free<\/span><\/td>/);
    assert.match(page, /<td>Table 3<\/td><td><span class="badge ok">Signed<\/span><\/td><td><span class="badge warn">Not enough memory<\/span><\/td>/);
    assert.match(page, /Last membership refresh: 20\d\d-[^<]*\. Error: the directory cannot be reached: connect ECONNREFUSED/);
    assert.match(page, /marker-249\./);
    assert.match(page, /marker-051\./);
    assert.doesNotMatch(page, /marker-050\./, "more than 200 portal lines");
    assert.match(page, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
    assert.doesNotMatch(page, /<script>alert/);
    assert.match(page, /<h3>Table 1<\/h3>\s*<pre class="log">[^<]*Foundry Virtual Tabletop - Version 14 Build 371 \(fake\)/);
    for (const secret of [SECRETS.adminPassword, SECRETS.portalKey, SECRETS.bindPassword, ...SECRETS.licenseKeys]) {
      assert.ok(!page.includes(secret), "the admin page shows a secret");
    }
  } finally {
    await stopAll(s.manager);
  }
});

test("the license flow skips a table beyond the memory limit", { timeout: 60_000 }, async () => {
  const s = setup({ memoryMax: String(2560 * 2 ** 20) });
  await s.admin.start();
  assert.deepEqual(s.admin.status().tables.map((t) => t.license), ["needs-eula", "needs-eula", "none"]);
  assert.equal(existsSync(resolve(s.layout.tables, "3")), false, "table 3 was started");
});

test("once the admin side is closed for a stop, the license flow starts no table", { timeout: 60_000 }, async () => {
  const s = setup();
  s.admin.close();
  await s.admin.start();
  assert.deepEqual(s.admin.status().tables.map((t) => t.license), ["none", "none", "none"]);
  assert.equal(existsSync(resolve(s.layout.tables, "1")), false, "table 1 was started");
});

test("an upload over the limit is refused with 413, leaves no file and does not change the release step", { timeout: 60_000 }, async () => {
  const s = setup({ release: false, maxUpload: 1000 });
  await s.admin.start();
  const before = s.admin.status().release;
  const admin = await signInAdmin(s.app);
  const res = await upload(s.app, admin, releaseZip());
  assert.equal(res.statusCode, 413, res.body);
  assert.match(res.body, /larger than 1000 bytes/);
  assert.deepEqual(s.admin.status().release, before);
  assert.equal(existsSync(resolve(releaseDir(s.layout, "14.371"), "main.js")), false);
  assert.deepEqual(readdirSync(s.admin.uploads()).filter((f) => f.startsWith("upload-")), [], "the partial upload was left behind");
});

test("after a restart the license flow leaves tables waiting for the EULA alone until it is accepted", { timeout: 60_000 }, async () => {
  const s = setup();
  await s.admin.start();
  assert.deepEqual(s.admin.status().tables.map((t) => t.license), ["needs-eula", "needs-eula", "needs-eula"]);
  // The portal starts again on the same data.
  const portalLog = new PortalLog(1000, () => undefined);
  let admin: Admin | undefined;
  const manager = new TableManager(s.cfg, s.layout, { dir: releaseDir(s.layout, "14.371"), build: "14.371" }, s.store, {
    table: { readyMs: 20_000, stopMs: 5_000 },
    memoryMax: () => String(16 * GIB),
    log: portalLog.line,
    ready: (n) => admin?.refusal(n),
  });
  admin = new Admin({ cfg: s.cfg, layout: s.layout, manager, log: portalLog });
  await admin.start();
  for (const n of [1, 2, 3]) assert.equal(manager.table(n)!.lastExit, undefined, `table ${n} was started`);
  assert.deepEqual(admin.status().tables.map((t) => t.license), ["needs-eula", "needs-eula", "needs-eula"]);
  admin.acceptEula("admin", createHash("sha256").update(admin.eula()!).digest("hex"));
  await admin.idle();
  assert.deepEqual(admin.status().tables.map((t) => t.license), ["signed", "signed", "signed"]);
});

test("a license key changed in the settings: the table never starts, /admin and status say so, and the admin's reset signs the new key", { timeout: 60_000 }, async () => {
  const s = setup({ signed: true });
  // Table 1 holds the license of a key the settings no longer name.
  const file = resolve(s.layout.tables, "1/Config/license.json");
  const old = JSON.stringify({ host: "test", license: "ZZZZZZZZZZZZZZZZZZZZZZZ9", version: "11.293", time: new Date(), signature: "fake" });
  writeFileSync(file, old);
  await s.admin.start();
  s.admin.acceptEula("admin", createHash("sha256").update(s.admin.eula()!).digest("hex"));
  await s.admin.idle();
  assert.deepEqual(s.admin.status().tables.map((t) => t.license), ["key-changed", "signed", "signed"]);
  assert.equal(s.manager.table(1)!.lastExit, undefined, "the license flow started table 1");
  const { id } = s.store.create("Lost Mine", "alice");
  await assert.rejects(
    s.manager.load(person("alice", "Alice A"), id, 1),
    (e: unknown) => e instanceof TableRefused && /license key was changed in the settings/.test(e.message),
  );
  assert.equal(s.manager.table(1)!.pid, undefined);
  assert.deepEqual((await s.manager.views()).map((v) => v.blocked), ["setup", undefined, undefined]);
  assert.equal((controlStatus(s.admin.status(), await s.manager.views(), []) as { tables: { license: string }[] }).tables[0]!.license, "key-changed");

  const admin = await signInAdmin(s.app);
  const page = (await get(s.app, admin, "/admin")).body;
  assert.match(page, /<td>Table 1<\/td><td><span class="badge bad">Key changed<\/span><span class="why">The key in the settings changed/);
  assert.match(page, /action="\/admin\/tables\/1\/license-reset"/);
  assert.doesNotMatch(page, /action="\/admin\/tables\/2\/license-reset"/);
  for (const secret of ["ZZZZZZZZZZZZZZZZZZZZZZZ9", ...SECRETS.licenseKeys]) assert.ok(!page.includes(secret), "the admin page shows a key");

  const alice = await signIn(s.app, "alice");
  assert.equal((await post(s.app, alice, "/admin/tables/1/license-reset")).statusCode, 403);
  assert.equal((await post(s.app, admin, "/admin/tables/2/license-reset")).statusCode, 409, "a matching license was reset");
  try {
    await s.manager.load(person("alice", "Alice A"), id, 2);
    assert.equal((await post(s.app, admin, "/admin/tables/2/license-reset")).statusCode, 409, "a table in use was reset");
  } finally {
    await stopAll(s.manager);
  }
  assert.equal(readFileSync(resolve(s.layout.tables, "2/Config/license.json"), "utf8").includes(SECRETS.licenseKeys[1]!), true);

  const res = await post(s.app, admin, "/admin/tables/1/license-reset");
  assert.equal(res.statusCode, 303, res.body);
  const moved = readdirSync(s.layout.trash).filter((n) => /^license-1-.+\.json$/.test(n));
  assert.equal(moved.length, 1, readdirSync(s.layout.trash).join(", "));
  const kept = resolve(s.layout.trash, moved[0]!);
  assert.equal(readFileSync(kept, "utf8"), old);
  assert.equal(statSync(kept).mode & 0o777, 0o600);
  assert.deepEqual(audit(s.layout).filter((l) => l.action === "license-reset").map((l) => [l.actor, l.table]), [["admin", 1]]);
  await s.admin.idle();
  assert.equal(s.admin.status().tables[0]!.license, "signed");
  assert.equal(JSON.parse(readFileSync(file, "utf8")).license, SECRETS.licenseKeys[0]);
  assert.equal(s.manager.table(1)!.pid, undefined, "table 1 was left running");
});

test("a key that repeats an earlier table's leaves the later table off: never given its key, signed or started; load refused; /admin and status say so", { timeout: 60_000 }, async () => {
  const [k1, k2] = SECRETS.licenseKeys as [string, string];
  const repeat = `${k1.slice(0, 12).toLowerCase()}-${k1.slice(12)}`;
  const s = setup({ licenseKeys: [k1, k2, repeat] });
  await s.admin.start();
  s.admin.acceptEula("admin", createHash("sha256").update(s.admin.eula()!).digest("hex"));
  await s.admin.idle();
  assert.deepEqual(s.admin.status().tables.map((t) => t.license), ["signed", "signed", "duplicate-key"]);
  assert.equal(existsSync(resolve(s.layout.tables, "3/Config/license.json")), false, "table 3 was given its key");
  assert.equal(s.manager.table(3)!.lastExit, undefined, "table 3 was started");
  assert.deepEqual(s.manager.table(3)!.log(), [], "table 3 was started");
  assert.equal(s.admin.status().tables[2]!.error, undefined);

  const { id } = s.store.create("Lost Mine", "alice");
  await assert.rejects(
    s.manager.load(person("alice", "Alice A"), id, 3),
    (e: unknown) => e instanceof TableRefused && e.message === "This table's license key is the same as table 1's; one key runs one table.",
  );
  assert.equal(s.manager.table(3)!.pid, undefined);
  assert.deepEqual((await s.manager.views()).map((v) => v.blocked), [undefined, undefined, "setup"]);
  assert.equal((controlStatus(s.admin.status(), await s.manager.views(), []) as { tables: { license: string }[] }).tables[2]!.license, "duplicate-key");

  const admin = await signInAdmin(s.app);
  const page = (await get(s.app, admin, "/admin")).body;
  assert.match(page, /<td>Table 3<\/td><td><span class="badge bad">Duplicate key<\/span><span class="why">Its key in the settings is an earlier table&#39;s too; one key runs one table, so this one stays off/);
  assert.doesNotMatch(page, /license-reset/);
  for (const secret of [k1, k2, repeat]) assert.ok(!page.includes(secret), "the admin page shows a key");
  assert.equal((await post(s.app, admin, "/admin/tables/3/license-reset")).statusCode, 409);
  assert.equal(existsSync(resolve(s.layout.tables, "3/Config/license.json")), false);
});
