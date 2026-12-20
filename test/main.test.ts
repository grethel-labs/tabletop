// src/main.ts as a real start: a child process (through tsx) with fixture settings, the fake
// release in its cache and the fake Foundry for its tables.
import { test } from "node:test";
import assert from "node:assert/strict";
import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { closeSync, constants, cpSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, symlinkSync, writeFileSync, writeSync } from "node:fs";
import net, { type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { CampaignStore } from "../src/campaigns.ts";
import { releaseDir } from "../src/foundry/release.ts";
import { ensureLayout } from "../src/layout.ts";
import { FAKE_FOUNDRY } from "./helpers/foundry-dir.ts";

const MAIN = resolve(import.meta.dirname, "../src/main.ts");
const SECRETS = {
  adminPassword: "admin-password-for-main-tests",
  portalKey: "portal-key-for-the-main-tests-0123",
  licenseKey: "AAAAAAAAAAAAAAAAAAAAAAA1",
};

interface Fixture {
  root: string;
  pids: string;
  port: number;
  campaign: string;
  env: Record<string, string>;
}

async function freePort(): Promise<number> {
  const server = net.createServer();
  await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
  const { port } = server.address() as AddressInfo;
  await new Promise((ok) => server.close(ok));
  return port;
}

// Settings and a data folder as after an install: the release downloaded, dnd5e installed and
// table 1 licensed (the fake takes any signature), and one campaign.
async function fixture(o: { release?: boolean } = {}): Promise<Fixture> {
  const root = mkdtempSync(resolve(tmpdir(), "main-"));
  // The fake Foundry imports packages (classic-level); its copy under root finds them here.
  symlinkSync(resolve(import.meta.dirname, "../node_modules"), resolve(root, "node_modules"), "dir");
  const data = resolve(root, "data");
  const cache = resolve(root, "cache");
  const layout = ensureLayout(data, cache);
  if (o.release ?? true) cpSync(FAKE_FOUNDRY, releaseDir(layout, "14.371"), { recursive: true });
  const system = resolve(layout.shared.systems, "dnd5e");
  mkdirSync(system, { recursive: true });
  writeFileSync(resolve(system, "system.json"), JSON.stringify({ id: "dnd5e", version: "6.1.2" }));
  mkdirSync(resolve(layout.tables, "1/Config"), { recursive: true });
  writeFileSync(
    resolve(layout.tables, "1/Config/license.json"),
    JSON.stringify({ host: "test", license: SECRETS.licenseKey, version: "11.293", time: new Date(), signature: "fake" }),
  );
  const { id } = new CampaignStore(layout, { coreVersion: "14.371", systemVersion: "6.1.2" }).create("Lost Mine", "alice");
  const pids = resolve(root, "pids");
  mkdirSync(pids);
  const port = await freePort();
  const env: Record<string, string> = {
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    TABLETOP_DATA_DIR: data,
    TABLETOP_CACHE_DIR: cache,
    TABLETOP_PORT: String(port),
    TABLETOP_ADMIN_PASSWORD: SECRETS.adminPassword,
    TABLETOP_PORTAL_KEY: SECRETS.portalKey,
    TABLETOP_LICENSE_KEYS: SECRETS.licenseKey,
    FAKE_FOUNDRY_PID_DIR: pids,
  };
  return { root, pids, port, campaign: id, env };
}

interface Run {
  child: ChildProcess;
  out: () => string;
  err: () => string;
  exited: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
}

function run(env: Record<string, string>, cwd: string): Run {
  const child = spawn(process.execPath, ["--import", import.meta.resolve("tsx"), MAIN], { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
  let out = "";
  let err = "";
  child.stdout!.setEncoding("utf8").on("data", (d: string) => (out += d));
  child.stderr!.setEncoding("utf8").on("data", (d: string) => (err += d));
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((done) =>
    child.once("exit", (code, signal) => done({ code, signal })),
  );
  return { child, out: () => out, err: () => err, exited };
}

async function until(what: string, check: () => Promise<boolean> | boolean, ms = 20_000): Promise<void> {
  const start = Date.now();
  while (!(await check())) {
    if (Date.now() - start > ms) throw new Error(`${what} not within ${ms} ms`);
    await new Promise((r) => setTimeout(r, 100));
  }
}

async function healthy(r: Run, port: number): Promise<Response> {
  let res: Response | undefined;
  await until("/healthz", async () => {
    assert.equal(r.child.exitCode, null, `main exited before /healthz answered:\n${r.err()}`);
    res = await fetch(`http://127.0.0.1:${port}/healthz`).catch(() => undefined);
    return res !== undefined;
  });
  return res!;
}

// A browser's cookies for the portal, enough for these tests.
class Browser {
  readonly cookies = new Map<string, string>();
  constructor(readonly origin: string) {}

  async fetch(path: string, init: RequestInit = {}): Promise<Response> {
    const headers = new Headers(init.headers);
    if (this.cookies.size > 0) headers.set("cookie", [...this.cookies].map(([k, v]) => `${k}=${v}`).join("; "));
    const res = await fetch(`${this.origin}${path}`, { ...init, headers, redirect: "manual" });
    for (const line of res.headers.getSetCookie()) {
      const [pair = ""] = line.split(";");
      const eq = pair.indexOf("=");
      this.cookies.set(pair.slice(0, eq), pair.slice(eq + 1));
    }
    return res;
  }

  post(path: string, fields: Record<string, string>): Promise<Response> {
    return this.fetch(path, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(fields).toString() });
  }
}

const csrfOf = (body: string): string => /name="csrf" value="([^"]+)"/.exec(body)?.[1] ?? "";

async function signInAdmin(port: number): Promise<{ browser: Browser; csrf: string }> {
  const browser = new Browser(`http://127.0.0.1:${port}`);
  const form = await browser.fetch("/signin");
  const res = await browser.post("/signin/admin", { csrf: csrfOf(await form.text()), password: SECRETS.adminPassword });
  assert.equal(res.status, 303);
  return { browser, csrf: csrfOf(await (await browser.fetch("/")).text()) };
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

test("main serves /healthz and on SIGTERM unloads its tables: no Foundry child is left", { timeout: 90_000 }, async () => {
  const f = await fixture();
  const r = run(f.env, f.root);
  try {
    const health = await healthy(r, f.port);
    assert.equal(health.status, 200);
    assert.deepEqual(await health.json(), { ok: true });
    assert.equal(health.headers.get("set-cookie"), null);
    assert.match(r.out(), new RegExp(`listening on :${f.port}\\n`));

    const { browser, csrf } = await signInAdmin(f.port);
    // The release, dnd5e and license steps run after the server listens; until then a load is refused.
    let load: Response | undefined;
    await until("table 1 loaded", async () => {
      load = await browser.post(`/campaigns/${f.campaign}/load`, { csrf, table: "1" });
      return load.status !== 409;
    });
    assert.equal(load!.status, 303, await load!.text());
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
    for (const secret of Object.values(SECRETS)) {
      assert.ok(!r.out().includes(secret) && !r.err().includes(secret), "main logged a secret");
    }
  } finally {
    r.child.kill("SIGKILL");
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
  const f = await fixture({ release: false });
  const r = run(f.env, f.root);
  try {
    assert.equal((await healthy(r, f.port)).status, 200);
    const { browser } = await signInAdmin(f.port);
    await until("the release step failed", async () => /Failed: foundry_username and foundry_password are not set/.test(await (await browser.fetch("/admin")).text()));
    await new Promise((ok) => setTimeout(ok, 2_000));
    assert.equal(r.child.exitCode, null, "main stopped");
    r.child.kill("SIGTERM");
    assert.equal((await r.exited).code, 0);
  } finally {
    r.child.kill("SIGKILL");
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
    r.child.kill("SIGKILL");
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
    r.child.kill("SIGKILL");
  }
});
