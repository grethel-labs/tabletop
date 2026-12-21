// The built portal (dist/main.js) as a real start: a child process with fixture settings, the fake
// release (or a stub) in its cache and the fake Foundry for its tables. The process contract I1.
import { before, test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { execFileSync } from "node:child_process";
import { closeSync, constants, existsSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, writeFileSync, writeSync } from "node:fs";
import net, { type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { relative, resolve } from "node:path";
import { Admin, PortalLog } from "../src/admin.ts";
import { CampaignStore } from "../src/campaigns.ts";
import type { Config } from "../src/config.ts";
import { releaseDir } from "../src/foundry/release.ts";
import { People } from "../src/people.ts";
import type { AuthOps } from "../src/ports.ts";
import { TableManager } from "../src/tables.ts";
import { buildServer } from "../src/web/server.ts";
import {
  alive,
  build,
  kill,
  ctl,
  DIST,
  fixture,
  freePort,
  healthy,
  loadTable1,
  ROOT,
  run,
  SECRETS,
  signInAdmin,
  until,
} from "./fixtures/portal.ts";

before(build);

const hex48 = (): string => randomBytes(24).toString("hex");

// Every file under dir (not node_modules), with its size and mtime: what a run may have changed.
function snapshot(dir: string, skip: string[] = []): Map<string, string> {
  const out = new Map<string, string>();
  const walk = (at: string): void => {
    for (const entry of readdirSync(at, { withFileTypes: true })) {
      const path = resolve(at, entry.name);
      if (skip.includes(relative(dir, path))) continue;
      if (entry.isDirectory()) walk(path);
      else {
        const st = lstatSync(path);
        out.set(relative(dir, path), `${st.size} ${st.mtimeMs}`);
      }
    }
  };
  walk(dir);
  return out;
}

test("dist/ holds main.js and ctl.js, no tests, and imports neither tsx, typescript nor test files", () => {
  const files: string[] = [];
  const walk = (at: string): void => {
    for (const entry of readdirSync(at, { withFileTypes: true })) {
      const path = resolve(at, entry.name);
      if (entry.isDirectory()) walk(path);
      else files.push(relative(DIST, path));
    }
  };
  walk(DIST);
  assert.ok(files.includes("main.js") && files.includes("ctl.js") && files.includes("control.js"), files.join(", "));
  assert.deepEqual(files.filter((f) => /\.test\.js$|\.ts$/.test(f)), []);
  for (const f of files.filter((f) => f.endsWith(".js"))) {
    const text = readFileSync(resolve(DIST, f), "utf8");
    const specifiers = [...text.matchAll(/(?:from\s*|import\s*\(\s*|import\s+)["']([^"']+)["']/g)].map((m) => m[1]!);
    for (const s of specifiers) {
      assert.ok(!/^(tsx|typescript)(\/|$)/.test(s), `${f} imports ${s}`);
      assert.ok(!/(^|\/)test\//.test(s), `${f} imports ${s}`);
      assert.ok(!s.endsWith(".ts"), `${f} imports ${s}`);
    }
  }
});

test("main serves /healthz and its brand, writes nothing outside its folders, and on SIGTERM unloads: no Foundry child is left", { timeout: 90_000 }, async () => {
  const f = await fixture();
  const issuer = `http://127.0.0.1:${await freePort()}`;
  const env = {
    ...f.env,
    TABLETOP_OIDC_ISSUER: issuer,
    TABLETOP_OIDC_CLIENT_ID: "tabletop",
    TABLETOP_OIDC_CLIENT_SECRET: "oidc-client-secret-for-main-tests",
    TABLETOP_PUBLIC_URL: `http://127.0.0.1:${f.port}`,
  };
  const before = { repo: snapshot(ROOT, ["node_modules", ".git"]), tmp: readdirSync(tmpdir()), root: readdirSync(f.root) };
  // As in production: the working directory is the package root.
  const r = run(env, ROOT);
  try {
    const health = await healthy(r, f.port);
    assert.equal(health.status, 200);
    assert.deepEqual(await health.json(), { ok: true });
    assert.equal(health.headers.get("set-cookie"), null);
    assert.match(r.out(), new RegExp(`listening on :${f.port}\\n`));
    assert.match(r.out(), /oidc: .*groups/, "the OIDC warning was not logged");
    // assets/brand is found from dist/ as from src/.
    const icon = await fetch(`http://127.0.0.1:${f.port}/brand/icon.svg`);
    assert.equal(icon.status, 200);
    assert.match(icon.headers.get("content-type") ?? "", /^image\/svg\+xml/);

    const load = await loadTable1(f);
    assert.equal(load.status, 303, await load.text());
    const pids = readdirSync(f.pids).map(Number);
    assert.equal(pids.length, 1, "one Foundry process started");
    assert.equal(alive(pids[0]!), true);

    r.child.kill("SIGTERM");
    const { code } = await r.exited;
    assert.equal(code, 0, r.err());
    assert.equal(alive(pids[0]!), false, "a Foundry child outlived the portal");
    const audit = readFileSync(resolve(f.root, "data/portal/audit.log"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
    assert.deepEqual(audit.map((l) => [l.actor, l.action, l.table, l.campaign]), [
      ["admin", "load", 1, f.campaign],
      ["shutdown", "unload", 1, f.campaign],
    ]);
    for (const secret of [...Object.values(SECRETS), env.TABLETOP_OIDC_CLIENT_SECRET]) {
      assert.ok(!r.out().includes(secret) && !r.err().includes(secret), "main logged a secret");
    }
    // Only TABLETOP_DATA_DIR and TABLETOP_CACHE_DIR (both under f.root) were written to.
    assert.deepEqual(snapshot(ROOT, ["node_modules", ".git"]), before.repo, "main wrote into its working directory");
    assert.deepEqual(readdirSync(f.root), before.root);
    assert.deepEqual(readdirSync(tmpdir()).filter((n) => !before.tmp.includes(n)), [], "main wrote next to its data folders");
  } finally {
    kill(r, f);
  }
});

test("an invalid configuration exits 2 with one line that names the setting, never a value", { timeout: 30_000 }, async () => {
  const f = await fixture();
  const marker = "MARKER-portal-key-20";
  const { TABLETOP_ADMIN_PASSWORD: _, ...env } = f.env;
  const r = run({ ...env, TABLETOP_PORTAL_KEY: marker }, f.root);
  const { code } = await r.exited;
  assert.equal(code, 2);
  const lines = r.err().trimEnd().split("\n");
  assert.equal(lines.length, 1, r.err());
  assert.match(lines[0]!, /^tabletop: invalid configuration: .*admin_password/);
  assert.ok(!r.err().includes(marker) && !r.out().includes(marker), "the portal key was printed");
});

test("a start that fails for another reason exits 1 with one line", { timeout: 30_000 }, async () => {
  const f = await fixture();
  const taken = net.createServer();
  await new Promise<void>((ok) => taken.listen(f.port, "0.0.0.0", ok));
  try {
    const r = run(f.env, f.root);
    const { code } = await r.exited;
    assert.equal(code, 1);
    const lines = r.err().trimEnd().split("\n");
    assert.equal(lines.length, 1, r.err());
    assert.match(lines[0]!, /^tabletop: /);
  } finally {
    await new Promise((ok) => taken.close(ok));
  }
});

test("a release that cannot be downloaded is a state: /healthz answers, the process runs on, the admin sees why", { timeout: 60_000 }, async () => {
  const f = await fixture({ release: "none" });
  const r = run(f.env, f.root);
  try {
    assert.equal((await healthy(r, f.port)).status, 200);
    const { browser } = await signInAdmin(`http://127.0.0.1:${f.port}`);
    await until("the release step failed", async () => /Failed<\/span><span class="why">foundry_username and foundry_password are not set/.test(await (await browser.fetch("/admin")).text()));
    await new Promise((ok) => setTimeout(ok, 2_000));
    assert.equal(r.child.exitCode, null, "main stopped");
    r.child.kill("SIGTERM");
    assert.equal((await r.exited).code, 0);
  } finally {
    kill(r, f);
  }
});

test("a repeated license key: main starts, logs one line naming the tables and no key, and ctl status shows the later table off", { timeout: 60_000 }, async () => {
  const f = await fixture();
  const key = SECRETS.licenseKey;
  const repeat = `${key.slice(0, 8).toLowerCase()} ${key.slice(8, 16)}-${key.slice(16)}`;
  const r = run({ ...f.env, TABLETOP_LICENSE_KEYS: `${key},${repeat}` }, f.root);
  try {
    assert.equal((await healthy(r, f.port)).status, 200);
    let tables: { n: number; license: string }[] | undefined;
    let printed = "";
    await until("ctl status", async () => {
      const got = await ctl(f.env.TABLETOP_DATA_DIR!, "status");
      printed += got.out + got.err;
      tables = got.code === 0 ? JSON.parse(got.out).data.tables : undefined;
      return tables !== undefined;
    });
    assert.equal(tables![1]!.license, "duplicate-key");
    const said = r.out() + r.err();
    const lines = said.split("\n").filter((l) => l.includes("repeats a key"));
    assert.equal(lines.length, 1, said);
    assert.match(lines[0]!, /\(table 2 as table 1\)/);
    for (const v of [key, repeat]) assert.ok(!said.includes(v) && !printed.includes(v), "a key was printed");
    r.child.kill("SIGTERM");
    assert.equal((await r.exited).code, 0, r.err());
  } finally {
    kill(r, f);
  }
});

test("the sandbox start (C1): random secrets, no public_url, no Directory, no OIDC, no internet: /healthz answers and status shows the release failed", { timeout: 60_000 }, async () => {
  const f = await fixture({ release: "none" });
  const env: Record<string, string> = {
    PATH: f.env.PATH!,
    TABLETOP_DATA_DIR: f.env.TABLETOP_DATA_DIR!,
    TABLETOP_CACHE_DIR: f.env.TABLETOP_CACHE_DIR!,
    TABLETOP_PORT: f.env.TABLETOP_PORT!,
    TABLETOP_LICENSE_KEYS: `${hex48()},${hex48()}`,
    TABLETOP_FOUNDRY_USERNAME: hex48(),
    TABLETOP_FOUNDRY_PASSWORD: hex48(),
    TABLETOP_ADMIN_PASSWORD: hex48(),
    TABLETOP_PORTAL_KEY: hex48(),
    // No internet: every download goes to a proxy that refuses the connection.
    NODE_USE_ENV_PROXY: "1",
    HTTPS_PROXY: `http://127.0.0.1:${await freePort()}`,
    HTTP_PROXY: `http://127.0.0.1:${await freePort()}`,
  };
  const r = run(env, f.root);
  try {
    assert.equal((await healthy(r, f.port)).status, 200);
    // Every ctl answer of this run, for the secret check below.
    let printed = "";
    let status: { format: number; data: { release: { state: string; error?: string }; signIn: string[]; tables: unknown[] } } | undefined;
    await until("the release step failed", async () => {
      const got = await ctl(f.env.TABLETOP_DATA_DIR!, "status");
      printed += got.out + got.err;
      status = got.code === 0 ? JSON.parse(got.out) : undefined;
      return status?.data.release.state === "failed";
    });
    assert.deepEqual(status!.data.signIn, []);
    assert.equal(status!.data.tables.length, 2);
    await new Promise((ok) => setTimeout(ok, 5_000));
    assert.equal(r.child.exitCode, null, "main stopped");
    assert.equal((await fetch(`http://127.0.0.1:${f.port}/healthz`)).status, 200);
    r.child.kill("SIGTERM");
    assert.equal((await r.exited).code, 0, r.err());
    for (const [name, value] of Object.entries(env)) {
      if (!/PASSWORD|KEY|USERNAME/.test(name)) continue;
      for (const v of value.split(",")) {
        assert.ok(!r.out().includes(v) && !r.err().includes(v), `main logged ${name}`);
        assert.ok(!printed.includes(v), `ctl status printed ${name}`);
      }
    }
  } finally {
    kill(r, f);
  }
});

test("SIGTERM with table 1 on a Foundry that ignores SIGTERM: exit 0 within 30 s, the child gone", { timeout: 90_000 }, async () => {
  const f = await fixture({ release: "stubborn" });
  const r = run(f.env, f.root);
  try {
    await healthy(r, f.port);
    const load = await loadTable1(f);
    assert.equal(load.status, 303, await load.text());
    const [pid] = readdirSync(f.pids).map(Number);
    assert.ok(pid && alive(pid));
    const began = Date.now();
    r.child.kill("SIGTERM");
    const { code } = await r.exited;
    const took = Date.now() - began;
    assert.equal(code, 0, r.err());
    assert.ok(took < 30_000, `the stop took ${took} ms`);
    assert.ok(took >= 14_000, `the stop took ${took} ms: SIGKILL came before 15 s`);
    assert.equal(alive(pid), false, "the stubborn child outlived the portal");
  } finally {
    kill(r, f);
  }
});

test("a stop that hangs (a load in flight on a Foundry that never answers) exits 1 at 28 s and kills the child", { timeout: 90_000 }, async () => {
  const f = await fixture({ release: "silent" });
  const r = run(f.env, f.root);
  try {
    await healthy(r, f.port);
    await until("the release installed", async () => {
      const got = await ctl(f.env.TABLETOP_DATA_DIR!, "status");
      return got.code === 0 && JSON.parse(got.out).data.release.state === "ok";
    });
    const { browser, csrf } = await signInAdmin(`http://127.0.0.1:${f.port}`);
    // Table.start waits up to 90 s for an answer: this load holds table 1's lock all that time.
    void browser.post(`/campaigns/${f.campaign}/load`, { csrf, table: "1" }).catch(() => undefined);
    await until("the silent Foundry started", () => readdirSync(f.pids).length === 1);
    const pid = Number(readdirSync(f.pids)[0]);
    const began = Date.now();
    r.child.kill("SIGTERM");
    await new Promise((ok) => setTimeout(ok, 500));
    // A second signal while stopping changes nothing.
    r.child.kill("SIGTERM");
    const exit = await Promise.race([r.exited, new Promise<undefined>((ok) => setTimeout(() => ok(undefined), 40_000))]);
    const took = Date.now() - began;
    assert.ok(exit, "main did not exit within 40 s of SIGTERM");
    const { code, signal } = exit;
    assert.equal(signal, null);
    assert.equal(code, 1, r.err());
    assert.ok(took >= 27_000 && took < 30_000, `exited after ${took} ms`);
    const lines = r.err().trimEnd().split("\n");
    assert.equal(lines.length, 1, r.err());
    assert.match(lines[0]!, /^tabletop: could not stop within 28 s/);
    await until("the child gone", () => !alive(pid), 2_000);
  } finally {
    kill(r, f);
  }
});

test("a SIGTERM during the start waits for the start, then stops and exits 0", { timeout: 60_000 }, async () => {
  const f = await fixture();
  // main reads the LDAP CA from this FIFO while it loads its settings, and blocks there until the
  // test writes it: the signal surely comes before the server listens.
  const fifo = resolve(f.root, "ca.pem");
  execFileSync("mkfifo", [fifo]);
  const env = {
    ...f.env,
    TABLETOP_LDAP_URL: "ldaps://127.0.0.1:9",
    TABLETOP_LDAP_BIND_DN: "uid=reader",
    TABLETOP_LDAP_BIND_PASSWORD: "bind-password-for-main-tests",
    TABLETOP_LDAP_USER_BASE: "cn=users",
    TABLETOP_LDAP_GROUP_BASE: "cn=groups",
    TABLETOP_LDAP_CA: fifo,
  };
  const r = run(env, f.root);
  try {
    await until("main started", () => /starting\n/.test(r.out()));
    r.child.kill("SIGTERM");
    await new Promise((ok) => setTimeout(ok, 300));
    assert.equal(r.child.signalCode, null, "the signal killed main");
    // Non-blocking: without a reader this throws instead of hanging the test.
    const fd = openSync(fifo, constants.O_WRONLY | constants.O_NONBLOCK);
    writeSync(fd, "-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----\n");
    closeSync(fd);
    const { code, signal } = await r.exited;
    assert.equal(signal, null, "the signal killed main");
    assert.equal(code, 0, r.err());
    const out = r.out();
    // The signal was sent while main still read its settings; the start finished, then it stopped.
    assert.ok(out.includes("stopping on SIGTERM\n"), out);
    assert.ok(out.includes(`listening on :${f.port}\n`), out);
  } finally {
    kill(r, f);
  }
});

test("at start main removes uploads a crash left and campaigns in the trash for more than 30 days", { timeout: 60_000 }, async () => {
  const f = await fixture();
  const downloads = resolve(f.root, "cache/downloads");
  mkdirSync(downloads, { recursive: true });
  for (const name of ["upload-0123456789abcdef.zip", "upload-fedcba9876543210.zip", "dnd5e-release-6.1.2.zip"]) writeFileSync(resolve(downloads, name), "x");
  const day = 24 * 3600_000;
  const old = `c-aaaaaaaaaa-${new Date(Date.now() - 40 * day).toISOString()}`;
  const recent = `c-bbbbbbbbbb-${new Date(Date.now() - 10 * day).toISOString()}`;
  for (const name of [old, recent]) mkdirSync(resolve(f.root, "data/trash", name, "world"), { recursive: true });
  const r = run(f.env, f.root);
  try {
    assert.equal((await healthy(r, f.port)).status, 200);
    assert.deepEqual(readdirSync(downloads), ["dnd5e-release-6.1.2.zip"]);
    await until("the old trash removed", () => !readdirSync(resolve(f.root, "data/trash")).includes(old));
    assert.deepEqual(readdirSync(resolve(f.root, "data/trash")), [recent]);
    r.child.kill("SIGTERM");
    assert.equal((await r.exited).code, 0);
  } finally {
    kill(r, f);
  }
});

// Over a real HTTP connection (fastify.inject does not stream like a client): the release upload
// stops at the limit with 413 and keeps nothing. Against buildServer, since production has no
// setting for the limit.
test("a release upload over the limit, sent over HTTP, is refused with 413 and leaves no file", { timeout: 60_000 }, async () => {
  const f = await fixture({ release: "none" });
  const cfg: Config = {
    dataDir: f.env.TABLETOP_DATA_DIR!,
    cacheDir: f.env.TABLETOP_CACHE_DIR!,
    port: 0,
    foundryVersion: "14.371",
    licenseKeys: [SECRETS.licenseKey],
    group: "tabletop",
    publicUrl: "http://127.0.0.1",
    signIn: [],
    adminPassword: SECRETS.adminPassword,
    portalKey: SECRETS.portalKey,
    trustedProxies: [],
    adminGroups: [],
    membershipRefreshMinutes: 15,
    dnd5e: { tag: "release-6.1.2", sha256: "x", size: 1 },
  };
  const campaigns = new CampaignStore(f.layout, { coreVersion: "14.371", systemVersion: "6.1.2" });
  const portalLog = new PortalLog(1000, () => undefined);
  let admin: Admin | undefined;
  const manager = new TableManager(cfg, f.layout, { dir: releaseDir(f.layout, "14.371"), build: "14.371" }, campaigns, {
    log: portalLog.line,
    ready: (n) => admin?.refusal(n),
  });
  admin = new Admin({ cfg, layout: f.layout, manager, log: portalLog, maxUpload: 1000 });
  await admin.start();
  const before = admin.status().release;
  assert.equal(before.state, "failed");
  const none = async (): Promise<never> => {
    throw new Error("not used");
  };
  const auth: AuthOps = { ldapSignIn: none, ldapMembers: none, ldapAccess: none, oidcStart: none, oidcFinish: none, admitOidc: none };
  const app = buildServer({ cfg, layout: f.layout, campaigns, tables: manager, auth, people: new People(f.layout), admin, clock: Date.now, log: portalLog.line });
  await app.listen({ host: "127.0.0.1", port: 0 });
  try {
    const { port } = app.server.address() as AddressInfo;
    const { browser, csrf } = await signInAdmin(`http://127.0.0.1:${port}`);
    const form = new FormData();
    form.append("csrf", csrf);
    form.append("zip", new Blob([Buffer.alloc(256 * 1024, 7)], { type: "application/zip" }), "foundry.zip");
    const res = await browser.fetch("/admin/release", { method: "POST", body: form });
    const body = await res.text();
    assert.equal(res.status, 413, body);
    assert.match(body, /larger than 1000 bytes/);
    assert.deepEqual(admin.status().release, before);
    assert.equal(existsSync(resolve(releaseDir(f.layout, "14.371"), "main.js")), false);
    assert.deepEqual(readdirSync(admin.uploads()).filter((n) => n.startsWith("upload-")), [], "the partial upload was left behind");
    // The server still answers: the connection was handled, not broken.
    assert.equal((await browser.fetch("/healthz")).status, 200);
  } finally {
    await app.close();
  }
});
