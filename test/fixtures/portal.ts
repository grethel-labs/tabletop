// The built portal as a real process, for test/main.test.ts and test/ctl.test.ts: build once, a data
// folder as after an install, settings, and a child running dist/main.js or dist/ctl.js.
import assert from "node:assert/strict";
import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import net, { type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { CampaignStore } from "../../src/campaigns.ts";
import { releaseDir } from "../../src/foundry/release.ts";
import { ensureLayout, type Layout } from "../../src/layout.ts";
import { FAKE_FOUNDRY } from "../helpers/foundry-dir.ts";
import { stubRelease } from "./stub-foundry.ts";

export const ROOT = resolve(import.meta.dirname, "../..");
export const DIST = resolve(ROOT, "dist");
export const MAIN = resolve(DIST, "main.js");
export const CTL = resolve(DIST, "ctl.js");

export const SECRETS = {
  adminPassword: "admin-password-for-main-tests",
  portalKey: "portal-key-for-the-main-tests-0123",
  licenseKey: "AAAAAAAAAAAAAAAAAAAAAAA1",
};

// `npm run build` into a fresh dist/, once per test file.
export function build(): void {
  rmSync(DIST, { recursive: true, force: true });
  execFileSync("npm", ["run", "build"], { cwd: ROOT, stdio: "pipe" });
}

export interface Fixture {
  root: string;
  layout: Layout;
  pids: string;
  port: number;
  campaign: string;
  env: Record<string, string>;
}

export async function freePort(): Promise<number> {
  const server = net.createServer();
  await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
  const { port } = server.address() as AddressInfo;
  await new Promise((ok) => server.close(ok));
  return port;
}

// Settings and a data folder as after an install: the release in the cache (the fake, a stub, or
// none), dnd5e installed, table 1 licensed (the fake takes any signature), and one campaign.
export async function fixture(o: { release?: "fake" | "stubborn" | "slow" | "silent" | "none" } = {}): Promise<Fixture> {
  const root = mkdtempSync(resolve(tmpdir(), "main-"));
  // The fake Foundry imports packages (classic-level); its copy under root finds them here.
  symlinkSync(resolve(ROOT, "node_modules"), resolve(root, "node_modules"), "dir");
  const data = resolve(root, "data");
  const cache = resolve(root, "cache");
  const layout = ensureLayout(data, cache);
  const release = o.release ?? "fake";
  if (release === "fake") cpSync(FAKE_FOUNDRY, releaseDir(layout, "14.371"), { recursive: true });
  else if (release !== "none") stubRelease(releaseDir(layout, "14.371"), release);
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
  return { root, layout, pids, port, campaign: id, env };
}

export interface Run {
  child: ChildProcess;
  out: () => string;
  err: () => string;
  exited: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
}

// node <script> [args] with exactly this environment.
export function run(env: Record<string, string>, cwd: string, script = MAIN, args: string[] = []): Run {
  const child = spawn(process.execPath, [script, ...args], { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
  let out = "";
  let err = "";
  child.stdout!.setEncoding("utf8").on("data", (d: string) => (out += d));
  child.stderr!.setEncoding("utf8").on("data", (d: string) => (err += d));
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((done) =>
    child.once("exit", (code, signal) => done({ code, signal })),
  );
  return { child, out: () => out, err: () => err, exited };
}

// node dist/ctl.js <args>, as OpsTend's one-off container runs it: from "/", with only
// TABLETOP_DATA_DIR (and PATH) set.
export async function ctl(data: string, ...args: string[]): Promise<{ code: number | null; out: string; err: string }> {
  const r = run({ PATH: process.env.PATH ?? "/usr/bin:/bin", TABLETOP_DATA_DIR: data }, "/", CTL, args);
  const { code } = await r.exited;
  return { code, out: r.out(), err: r.err() };
}

export async function until(what: string, check: () => Promise<boolean> | boolean, ms = 20_000): Promise<void> {
  const start = Date.now();
  while (!(await check())) {
    if (Date.now() - start > ms) throw new Error(`${what} not within ${ms} ms`);
    await new Promise((r) => setTimeout(r, 100));
  }
}

export async function healthy(r: Run, port: number): Promise<Response> {
  let res: Response | undefined;
  await until("/healthz", async () => {
    assert.equal(r.child.exitCode, null, `main exited before /healthz answered:\n${r.err()}`);
    res = await fetch(`http://127.0.0.1:${port}/healthz`).catch(() => undefined);
    return res !== undefined;
  });
  return res!;
}

// A browser's cookies for the portal, enough for these tests.
export class Browser {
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

export const csrfOf = (body: string): string => /name="csrf" value="([^"]+)"/.exec(body)?.[1] ?? "";

export async function signInAdmin(origin: string, password = SECRETS.adminPassword): Promise<{ browser: Browser; csrf: string }> {
  const browser = new Browser(origin);
  const form = await browser.fetch("/signin");
  const res = await browser.post("/signin/admin", { csrf: csrfOf(await form.text()), password });
  assert.equal(res.status, 303);
  return { browser, csrf: csrfOf(await (await browser.fetch("/")).text()) };
}

// The admin loads the fixture's campaign onto table 1 once the start-up steps let it (until then
// a load is refused with 409); returns the load's answer.
export async function loadTable1(f: Fixture): Promise<Response> {
  const { browser, csrf } = await signInAdmin(`http://127.0.0.1:${f.port}`);
  let load: Response | undefined;
  await until("table 1 loaded", async () => {
    load = await browser.post(`/campaigns/${f.campaign}/load`, { csrf, table: "1" });
    return load.status !== 409;
  });
  return load!;
}

// For a test's finally: main and every Foundry process it started (FAKE_FOUNDRY_PID_DIR) are
// killed, so a failed test leaves no orphan behind.
export function kill(r: Run, f: Fixture): void {
  r.child.kill("SIGKILL");
  for (const name of readdirSync(f.pids)) {
    try {
      process.kill(Number(name), "SIGKILL");
    } catch {
      // gone
    }
  }
}

export function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}
