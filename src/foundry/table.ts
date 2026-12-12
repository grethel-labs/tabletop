import { spawn, type ChildProcess } from "node:child_process";
import { hkdfSync, pbkdf2Sync, randomBytes } from "node:crypto";
import { chmodSync, cpSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, readlinkSync, renameSync, rmSync, rmdirSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import http, { type IncomingHttpHeaders } from "node:http";
import net from "node:net";
import { resolve } from "node:path";
import type { Layout } from "../layout.ts";
import type { Release } from "./release.ts";

// One table: a Foundry process on table n's data path, listening on a Unix socket under the
// route prefix play/<n> (docs/foundry-contract.md). The caller runs one operation at a time
// per table.

const READY_MS = 90_000;
const STOP_MS = 15_000;
const STATUS_MS = 5_000;
const KEEP_LINES = 1_000;
const TAIL_LINES = 30;
const WORLD_ID = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;
const ANSI = /\x1b\[[0-9;]*m/g;

export interface TableStatus {
  running: boolean;
  active: boolean;
  world?: string;
  users: number;
}

export interface TableRequest {
  method?: string;
  headers?: Record<string, string>;
  body?: string;
  timeoutMs?: number;
}

export interface TableAnswer {
  status: number;
  headers: IncomingHttpHeaders;
  body: string;
}

function derive(portalKey: string, info: string): string {
  return Buffer.from(hkdfSync("sha256", portalKey, "", info, 32)).toString("hex");
}

// Table n's Foundry administrator password. Players never see it.
export function adminPassword(portalKey: string, n: number): string {
  return derive(portalKey, `foundry-admin:${n}`);
}

// options.json's passwordSalt, which Foundry uses to hash the administrator password.
export function passwordSalt(portalKey: string): string {
  return derive(portalKey, "foundry-salt");
}

export class Table {
  readonly dir: string;
  readonly socketPath: string;
  readonly prefix: string;
  #child: ChildProcess | undefined;
  #exited: Promise<void> = Promise.resolve();
  #alive = false;
  #lines: string[] = [];
  #partial = { stdout: "", stderr: "" };

  constructor(
    readonly n: number,
    private readonly layout: Layout,
    private readonly release: Release,
    private readonly portalKey: string,
  ) {
    this.dir = resolve(layout.tables, String(n));
    this.socketPath = resolve(this.dir, "foundry.sock");
    this.prefix = `play/${n}`;
  }

  // The child's pid while it runs.
  get pid(): number | undefined {
    return this.#running() ? this.#child?.pid : undefined;
  }

  async start(worldId?: string): Promise<void> {
    if (this.#running()) throw new Error(`table ${this.n} is already running`);
    if (worldId !== undefined) {
      if (!WORLD_ID.test(worldId)) throw new Error(`not a world id: ${JSON.stringify(worldId)}`);
      if (!existsSync(resolve(this.layout.campaigns, worldId, "world/world.json"))) {
        throw new Error(`campaign ${worldId} has no world`);
      }
    }
    // Something else on this data path (a process left by a crashed portal): never a second one.
    if (await answers(this.socketPath)) throw new Error(`table ${this.n} is already running: a process answers on its socket`);

    this.#configure();
    this.#link(worldId);
    rmSync(this.socketPath, { force: true });
    this.#spawn(worldId);
    try {
      await this.#ready(worldId);
    } catch (err) {
      await this.stop();
      throw err;
    }
  }

  // SIGTERM, SIGKILL after 15 s. Either SIGTERM outcome is a clean stop: exit 0 once Foundry has
  // set its handlers, or killed by the signal before that (which leaves the socket).
  async stop(): Promise<void> {
    const child = this.#child;
    if (!child) return;
    if (this.#running()) {
      const timer = setTimeout(() => child.kill("SIGKILL"), STOP_MS);
      child.kill("SIGTERM");
      await this.#exited;
      clearTimeout(timer);
    }
    rmSync(this.socketPath, { force: true });
    unlinkCampaign(this.dir);
    // A SIGKILL leaves Foundry's lock behind; the process that held it is gone.
    if (child.signalCode === "SIGKILL") rmSync(lockDir(this.dir), { recursive: true, force: true });
  }

  // Rejects if the process runs but does not answer.
  async status(): Promise<TableStatus> {
    if (!this.#running()) return { running: false, active: false, users: 0 };
    const st = await this.#apiStatus();
    if (st.active !== true) return { running: true, active: false, users: 0 };
    return { running: true, active: true, world: String(st.world), users: Number(st.users ?? 0) };
  }

  // One HTTP request over the table's socket, to a path under the route prefix ("/api/status").
  // Does not follow redirects.
  request(path: string, init: TableRequest = {}): Promise<TableAnswer> {
    const method = init.method ?? "GET";
    const headers: Record<string, string> = { host: "localhost", ...init.headers };
    if (init.body !== undefined) headers["content-length"] = String(Buffer.byteLength(init.body));
    return new Promise((done, fail) => {
      const req = http.request(
        { socketPath: this.socketPath, path: `/${this.prefix}${path}`, method, headers, timeout: init.timeoutMs ?? 30_000 },
        (res) => {
          let body = "";
          res.setEncoding("utf8");
          res.on("data", (d: string) => (body += d));
          res.on("end", () => done({ status: res.statusCode ?? 0, headers: res.headers, body }));
          res.on("error", fail);
        },
      );
      req.on("timeout", () => req.destroy(new Error(`table ${this.n} did not answer ${method} ${path} in time`)));
      req.on("error", fail);
      req.end(init.body);
    });
  }

  // The last lines Foundry wrote in its current or last run.
  log(lines = 200): string[] {
    const partial = [this.#partial.stdout, this.#partial.stderr].filter(Boolean);
    return [...this.#lines, ...partial].slice(-lines);
  }

  #running(): boolean {
    return this.#alive;
  }

  #configure(): void {
    const config = resolve(this.dir, "Config");
    mkdirSync(config, { recursive: true });
    const salt = passwordSalt(this.portalKey);
    const options = { unixSocket: this.socketPath, routePrefix: this.prefix, upnp: false, updateChannel: "stable", passwordSalt: salt };
    writeAtomic(resolve(config, "options.json"), JSON.stringify(options, null, 2));
    const hash = pbkdf2Sync(adminPassword(this.portalKey, this.n), salt, 1000, 64, "sha512").toString("hex");
    writeAtomic(resolve(config, "admin.txt"), hash);
  }

  #link(worldId: string | undefined): void {
    const data = resolve(this.dir, "Data");
    for (const sub of ["systems", "modules", "worlds"]) mkdirSync(resolve(data, sub), { recursive: true });
    if (!existsSync(resolve(this.layout.shared.systems, "dnd5e/system.json"))) {
      throw new Error(`table ${this.n}: the dnd5e system is not installed in ${this.layout.shared.systems}`);
    }
    syncPackages(this.layout.shared.systems, resolve(data, "systems"), "system.json", { removeOthers: false });
    syncPackages(this.layout.shared.modules, resolve(data, "modules"), "module.json", { removeOthers: true });

    unlinkCampaign(this.dir);
    // Foundry makes Data/assets a folder with only its README when no world is linked.
    const assets = resolve(data, "assets");
    if (existsSync(assets)) {
      rmSync(resolve(assets, "README.txt"), { force: true });
      try {
        rmdirSync(assets);
      } catch {
        throw new Error(`table ${this.n}: ${assets} holds files; move them away before loading a world`);
      }
    }
    if (worldId === undefined) return;
    link(resolve(data, "worlds", worldId), resolve(this.layout.campaigns, worldId, "world"));
    const campaignAssets = resolve(this.layout.campaigns, worldId, "assets");
    mkdirSync(campaignAssets, { recursive: true });
    link(assets, campaignAssets);
  }

  #spawn(worldId: string | undefined): void {
    const args = [resolve(this.release.dir, "main.js"), `--dataPath=${this.dir}`, "--noupnp", "--noipdiscovery"];
    if (worldId !== undefined) args.push(`--world=${worldId}`);
    // Foundry and its packages get none of the portal's settings.
    const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("TABLETOP_")));
    this.#lines = [];
    this.#partial = { stdout: "", stderr: "" };
    const child = spawn(process.execPath, args, { cwd: this.dir, env, stdio: ["ignore", "pipe", "pipe"] });
    this.#child = child;
    this.#alive = true;
    child.stdout.on("data", (d: Buffer) => this.#take("stdout", d));
    child.stderr.on("data", (d: Buffer) => this.#take("stderr", d));
    this.#exited = new Promise((done) => {
      child.once("exit", () => {
        this.#alive = false;
        done();
      });
      child.once("error", (err) => {
        this.#lines.push(`could not start Foundry: ${err.message}`);
        this.#alive = false;
        done();
      });
    });
  }

  #take(stream: "stdout" | "stderr", chunk: Buffer): void {
    // Foundry colours its log levels even when not on a terminal.
    const parts = (this.#partial[stream] + chunk.toString("utf8")).replace(ANSI, "").split("\n");
    this.#partial[stream] = parts.pop() ?? "";
    this.#lines.push(...parts);
    if (this.#lines.length > KEEP_LINES) this.#lines.splice(0, this.#lines.length - KEEP_LINES);
  }

  #tail(): string {
    return this.log(TAIL_LINES).join("\n");
  }

  async #ready(worldId: string | undefined): Promise<void> {
    const deadline = Date.now() + READY_MS;
    for (;;) {
      if (!this.#running()) throw new Error(`table ${this.n} exited before it answered:\n${this.#tail()}`);
      let st: Record<string, unknown> | undefined;
      try {
        st = await this.#apiStatus();
      } catch {
        // not listening yet
      }
      if (st) {
        if (worldId === undefined || (st.active === true && st.world === worldId)) return;
        throw new Error(`table ${this.n} did not load world ${worldId}:\n${this.#tail()}`);
      }
      if (Date.now() > deadline) throw new Error(`table ${this.n} did not answer within ${READY_MS / 1000} s:\n${this.#tail()}`);
      await new Promise((r) => setTimeout(r, 200));
    }
  }

  async #apiStatus(): Promise<Record<string, unknown>> {
    const res = await this.request("/api/status", { timeoutMs: STATUS_MS });
    if (res.status !== 200) throw new Error(`table ${this.n} answered api/status with ${res.status}`);
    return JSON.parse(res.body) as Record<string, unknown>;
  }
}

// Run at portal start, before any table starts. Tables whose socket still answers belong to a
// process (one the portal did not start in this run) and are left alone; their numbers are
// returned. For the others it removes the socket, the world and assets links, and Foundry's lock.
export async function cleanStale(layout: Layout): Promise<number[]> {
  const busy: number[] = [];
  for (const entry of readdirSync(layout.tables, { withFileTypes: true })) {
    if (!entry.isDirectory() || !/^[1-9][0-9]*$/.test(entry.name)) continue;
    const dir = resolve(layout.tables, entry.name);
    const socket = resolve(dir, "foundry.sock");
    if (await answers(socket)) {
      busy.push(Number(entry.name));
      continue;
    }
    rmSync(socket, { force: true });
    unlinkCampaign(dir);
    rmSync(lockDir(dir), { recursive: true, force: true });
  }
  return busy.sort((a, b) => a - b);
}

// Each table runs its own writable copy of every shared system and module: Foundry writes to a
// package's LevelDB compendium packs and holds their locks while a world runs (docs/tried.md), and
// shared/ stays read-only. A copy is made when it is missing or its manifest's version differs from
// the shared one, in a temp folder next to it, then renamed into place. With removeOthers, copies of
// packages no longer in shared are removed. Foundry's README.txt and other plain files stay.
function syncPackages(shared: string, target: string, manifest: string, { removeOthers }: { removeOthers: boolean }): void {
  // Leftovers of a copy that did not finish; Foundry would find them as packages.
  for (const name of readdirSync(target)) if (name.startsWith(".copy-") || name.startsWith(".old-")) rmSync(resolve(target, name), { recursive: true, force: true });
  const wanted = new Set<string>();
  for (const entry of readdirSync(shared, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
    wanted.add(entry.name);
    const source = resolve(shared, entry.name);
    const at = resolve(target, entry.name);
    const have = versionOf(at, manifest);
    if (isLink(at)) unlinkSync(at);
    else if (have !== undefined && have === versionOf(source, manifest)) continue;
    const tmp = resolve(target, `.copy-${entry.name}-${randomBytes(4).toString("hex")}`);
    cpSync(source, tmp, { recursive: true });
    makeWritable(tmp);
    if (existsSync(at)) {
      const old = resolve(target, `.old-${entry.name}-${randomBytes(4).toString("hex")}`);
      renameSync(at, old);
      renameSync(tmp, at);
      rmSync(old, { recursive: true, force: true });
    } else {
      renameSync(tmp, at);
    }
  }
  if (!removeOthers) return;
  for (const entry of readdirSync(target, { withFileTypes: true })) {
    if (wanted.has(entry.name)) continue;
    const at = resolve(target, entry.name);
    if (entry.isSymbolicLink()) unlinkSync(at);
    else if (entry.isDirectory()) rmSync(at, { recursive: true, force: true });
  }
}

// The manifest's version, or undefined when it cannot be read; then the copy is made again.
function versionOf(dir: string, manifest: string): string | undefined {
  try {
    const version = JSON.parse(readFileSync(resolve(dir, manifest), "utf8")).version;
    return version === undefined ? undefined : String(version);
  } catch {
    return undefined;
  }
}

// The copy keeps the read-only modes of shared/: folders become 0755 and files 0644.
function makeWritable(dir: string): void {
  chmodSync(dir, 0o755);
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const at = resolve(dir, entry.name);
    if (entry.isDirectory()) makeWritable(at);
    else if (entry.isFile()) chmodSync(at, 0o644);
  }
}

// Foundry's data path lock (proper-lockfile): a directory next to options.json.
const lockDir = (dir: string): string => resolve(dir, "Config/options.json.lock");

// Whether a process accepts connections on the socket.
function answers(socket: string): Promise<boolean> {
  return new Promise((done) => {
    const conn = net.connect(socket);
    conn.setTimeout(2_000, () => {
      conn.destroy();
      done(true);
    });
    conn.once("connect", () => {
      conn.destroy();
      done(true);
    });
    conn.once("error", () => done(false));
  });
}

// Removes the links of a loaded campaign: Data/worlds/* and Data/assets.
function unlinkCampaign(dir: string): void {
  const worlds = resolve(dir, "Data/worlds");
  if (existsSync(worlds)) {
    for (const name of readdirSync(worlds)) {
      const at = resolve(worlds, name);
      if (isLink(at)) unlinkSync(at);
    }
  }
  const assets = resolve(dir, "Data/assets");
  if (isLink(assets)) unlinkSync(assets);
}

function isLink(at: string): boolean {
  try {
    return lstatSync(at).isSymbolicLink();
  } catch {
    return false;
  }
}

function link(at: string, target: string): void {
  if (isLink(at)) {
    if (readlinkSync(at) === target) return;
    unlinkSync(at);
  } else if (existsSync(at)) {
    throw new Error(`${at} is in the way: it is not a link`);
  }
  symlinkSync(target, at, "dir");
}

function writeAtomic(file: string, text: string): void {
  const tmp = `${file}.tmp`;
  writeFileSync(tmp, text, { mode: 0o600 });
  renameSync(tmp, file);
}
