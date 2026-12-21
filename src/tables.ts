// The tables: one Table per license key for the portal's life, loaded and unloaded one
// operation at a time per table. Tables start empty; nothing is loaded again after a restart.
import { appendFileSync, readFileSync } from "node:fs";
import { totalmem } from "node:os";
import { resolve } from "node:path";
import type { Campaign, CampaignStore } from "./campaigns.ts";
import type { Config } from "./config.ts";
import { JoinRefused, resetPassword, serverJoin, syncLive } from "./foundry/live.ts";
import type { Release } from "./foundry/release.ts";
import { Table, cleanStale, type TableOptions } from "./foundry/table.ts";
import { syncStopped, type DesiredUser } from "./foundry/users.ts";
import type { Layout } from "./layout.ts";
import { type TableOps, TableRefused } from "./ports.ts";
import { canLoad, canPlay, canSee, canUnload, foundryRole, isEmergencyAdmin, type LoadDecision, type Person, type TableView } from "./rules.ts";

const MIB = 2 ** 20;
// Foundry sessions kept per person and table: a few devices each; older ones are forgotten.
const SESSIONS_PER_PLAYER = 8;
// About 1 GiB per table plus the portal (spec: OpsTend adapter, resources).
const PORTAL_MB = 512;
const TABLE_MB = 1024;

const REFUSALS: Record<Exclude<LoadDecision, { ok: true }>["reason"], string> = {
  "not-member": "Only members of a campaign can load it.",
  "in-use": "People are playing at that table. Only the admin can load another campaign there now.",
  "loaded-elsewhere": "This campaign already runs at another table. Unload it there first.",
};

export interface ManagerOptions {
  // Timing for the Table objects; tests shorten it.
  table?: TableOptions;
  // The cgroup's memory.max as text ("max" or bytes); undefined when it cannot be read.
  memoryMax?: () => string | undefined;
  totalMemory?: () => number;
  // A member's display name for their world user; the uid when there is none.
  names?: (uid: string) => string | undefined;
  // One line per event; never a secret. Default: console.log.
  log?: (line: string) => void;
  clock?: () => number;
  // Why table n cannot start now (the release, dnd5e or its license is not ready), written for
  // the person; undefined when it can.
  ready?: (n: number) => string | undefined;
}

function readMemoryMax(): string | undefined {
  try {
    return readFileSync("/sys/fs/cgroup/memory.max", "utf8");
  } catch {
    return undefined;
  }
}

// A campaign that table n holds: while it loads, while it runs and while it stops. Only a running
// one is loaded(); the others show as loading or stopping.
interface Hold {
  campaignId: string;
  phase: "loading" | "running" | "stopping";
}

export class TableManager implements TableOps {
  readonly #tables = new Map<number, Table>();
  readonly #holds = new Map<number, Hold>();
  // Tables a process the portal did not start still answers on; never started by this portal.
  readonly #busy = new Set<number>();
  readonly #queues = new Map<number, Promise<void>>();
  // Per table: the Foundry sessions join handed out, to whom (session id to uid), oldest first.
  // They live only as long as the table's process.
  readonly #players = new Map<number, Map<string, string>>();
  // Per table: why its running world's users may not match the campaign (a failed live update).
  readonly #warnings = new Map<number, string>();
  // Admins from Directory groups who joined table n's world without being members (uid to name):
  // Gamemasters there until the table is unloaded or they leave the admin groups.
  readonly #guests = new Map<number, Map<string, string>>();
  readonly #watchers: (() => void)[] = [];
  // Starts read shared/ (their package copy); installs change it.
  readonly #shared = new ReadWriteLock();
  readonly #max: number;
  readonly #ready: (n: number) => string | undefined;
  readonly #names: (uid: string) => string | undefined;
  readonly #log: (line: string) => void;
  readonly #clock: () => number;

  constructor(
    readonly cfg: Config,
    readonly layout: Layout,
    readonly release: Release,
    readonly campaigns: CampaignStore,
    options: ManagerOptions = {},
  ) {
    cfg.licenseKeys.forEach((_key, i) => {
      const n = i + 1;
      this.#tables.set(n, new Table(n, layout, release, cfg.portalKey, options.table));
    });
    this.#max = maxTables(cfg.licenseKeys.length, (options.memoryMax ?? readMemoryMax)(), (options.totalMemory ?? totalmem)());
    this.#names = options.names ?? (() => undefined);
    this.#log = options.log ?? ((line) => console.log(line));
    this.#clock = options.clock ?? Date.now;
    this.#ready = options.ready ?? (() => undefined);
  }

  // At portal start, before any load: removes what a crash left (sockets, links, Foundry's lock)
  // and marks tables that a leftover process still runs as busy. Starts nothing.
  async prepare(): Promise<void> {
    for (const n of await cleanStale(this.layout)) {
      if (!this.#tables.has(n)) continue;
      this.#busy.add(n);
      this.#log(`table ${n}: a process the portal did not start answers on its socket; the table stays unused`);
    }
  }

  // min(license keys, (memory - 512 MiB) / 1 GiB): tables beyond it are never started.
  maxTables(): number {
    return this.#max;
  }

  async views(): Promise<TableView[]> {
    return Promise.all(
      [...this.#tables.keys()].map(async (n): Promise<TableView> => {
        const campaignId = this.loaded(n);
        if (campaignId === undefined) {
          const blocked = this.#blocked(n);
          return blocked ? { n, users: 0, blocked } : { n, users: 0 };
        }
        return { n, campaignId, users: await this.#users(n).catch(() => 0) };
      }),
    );
  }

  // The campaign running at table n; undefined while it is free, loading or unloading.
  loaded(n: number): string | undefined {
    this.#reap(n);
    const hold = this.#holds.get(n);
    return hold?.phase === "running" ? hold.campaignId : undefined;
  }

  table(n: number): Table | undefined {
    return this.#tables.get(n);
  }

  // Rules, users re-read inside the lock, stop the current world, write the world's users, start.
  load(p: Person, campaignId: string, n: number): Promise<void> {
    return this.#locked(n, async () => {
      const table = this.#usable(n);
      const notReady = this.#ready(n);
      if (notReady !== undefined) throw new TableRefused(notReady);
      this.#reap(n);
      const current = this.#holds.get(n)?.campaignId;
      // A player connecting meanwhile counts; a world that does not answer counts as in use.
      const users = current === undefined ? 0 : await this.#users(n).catch(() => 1);
      // From here to the hold there is no await: the campaign as stored now, and no other table
      // can take it in between.
      const c = this.campaigns.get(campaignId);
      if (!c) throw new TableRefused("This campaign no longer exists.");
      if (current === campaignId) {
        if (!canSee(p, c)) throw new TableRefused(REFUSALS["not-member"]);
        return;
      }
      const elsewhere = [...this.#holds].some(([m, h]) => m !== n && h.campaignId === campaignId);
      const decision = canLoad(p, c, { n, campaignId: current, users }, elsewhere);
      if (!decision.ok) throw new TableRefused(REFUSALS[decision.reason]);
      this.#holds.set(n, { campaignId, phase: "loading" });
      this.#players.delete(n);
      this.#guests.delete(n);
      this.#warnings.delete(n);
      this.#changed();
      let stopped = false;
      try {
        await table.stop();
        stopped = true;
        await syncStopped(resolve(this.layout.campaigns, campaignId, "world"), campaignId, this.cfg.portalKey, this.#desired(c, n));
        await this.#shared.read(() => table.start(campaignId));
      } catch (e) {
        this.#holds.delete(n);
        this.#changed();
        // The old world's players were dropped: that is on record even though the load failed.
        if (stopped) this.#audit(p.uid, "load-failed", n, campaignId, current === undefined ? {} : { replaced: current });
        if (e instanceof Error && /a process answers on its socket/.test(e.message)) {
          this.#busy.add(n);
          throw new TableRefused(busyMessage(n));
        }
        throw e;
      }
      this.#holds.set(n, { campaignId, phase: "running" });
      this.#changed();
      this.#audit(p.uid, "load", n, campaignId, current === undefined ? {} : { replaced: current });
    });
  }

  // A member of the loaded campaign while nobody plays, or the admin at any time.
  unload(p: Person, n: number): Promise<void> {
    return this.#locked(n, async () => {
      const table = this.#tables.get(n);
      this.#reap(n);
      const current = this.#holds.get(n)?.campaignId;
      if (!table || current === undefined) return;
      const users = await this.#users(n).catch(() => 1);
      if (!canUnload(p, { n, campaignId: current, users }, this.campaigns.get(current))) {
        throw new TableRefused("Only a member of the loaded campaign can unload it, and only while nobody plays.");
      }
      // Not running while it stops: the exit that follows is no crash.
      this.#holds.set(n, { campaignId: current, phase: "stopping" });
      this.#players.delete(n);
      this.#guests.delete(n);
      this.#warnings.delete(n);
      this.#changed();
      try {
        await table.stop();
      } finally {
        this.#holds.delete(n);
      }
      this.#audit(p.uid, users > 0 ? "force-unload" : "unload", n, current);
    });
  }

  // Every table at once, each through unload as an admin named actor ("shutdown" for the portal's
  // stop, "ctl" for the control command): its lock, its audit line, no false crash. Rejects after
  // all were tried, naming the tables that did not stop.
  async unloadAll(actor: string): Promise<void> {
    const by: Person = { uid: actor, name: actor, admin: true };
    const ns = [...this.#tables.keys()];
    const results = await Promise.allSettled(ns.map((n) => this.unload(by, n)));
    const failed: number[] = [];
    for (const [i, r] of results.entries()) {
      if (r.status === "fulfilled") continue;
      failed.push(ns[i]!);
      this.#log(`table ${ns[i]}: did not stop: ${r.reason instanceof Error ? r.reason.name : "error"}`);
    }
    if (failed.length > 0) throw new Error(`table${failed.length > 1 ? "s" : ""} ${failed.join(", ")} did not stop`);
  }

  // A running world follows its campaign's members at once; a stopped one at its next load. Whether
  // or not Foundry took the change, the proxy then drops the connections of whoever may no longer
  // play; a change Foundry did not take stays as the table's warning until one succeeds.
  async memberChanged(campaignId: string, actor: string): Promise<void> {
    const n = [...this.#holds].find(([, h]) => h.campaignId === campaignId)?.[0];
    if (n === undefined) return;
    try {
      await this.#locked(n, async () => {
        if (this.loaded(n) !== campaignId) return;
        const c = this.campaigns.get(campaignId);
        if (!c) return;
        try {
          await syncLive(this.#tables.get(n)!, campaignId, this.cfg.portalKey, this.#desired(c, n));
        } catch (e) {
          this.#warnings.set(n, `the portal could not update the users of the running world: ${reason(e, this.cfg.portalKey)}`);
          // The world's portal user has the hash of an earlier portal key: the next load syncs it.
          if (!(e instanceof JoinRefused)) throw e;
          this.#log(`table ${n}: ${campaignId}: members not updated in the running world: ${e.name}; they follow at the next load`);
          return;
        }
        this.#warnings.delete(n);
        this.#audit(actor, "member-sync", n, campaignId);
      });
    } finally {
      this.#changed();
    }
  }

  // Joins under table n's lock, so no load or member change runs in between; the session is kept
  // as p's for this table (the proxy forwards it only for p). A member Foundry refuses (their
  // password was changed in Foundry) gets the derived password back once, and the join is tried
  // again; a second refusal is the JoinRefused the caller gets. An admin from a Directory group
  // who is not a member gets a Gamemaster user of their own first, as the emergency admin's
  // `admin` user is (docs/design-admins.md); a member admin joins in their campaign role.
  join(p: Person, campaignId: string, n: number): Promise<string> {
    return this.#locked(n, async () => {
      const table = this.#tables.get(n);
      const c = this.campaigns.get(campaignId);
      if (!table || !c || this.loaded(n) !== campaignId) throw new TableRefused("This campaign is not loaded at a table. Load it first.");
      if (!canPlay(p, { n, campaignId, users: 0 }, c)) throw new TableRefused("Only members of this campaign join it.");
      if (isEmergencyAdmin(p)) throw new TableRefused("The emergency admin does not play. Sign in as a person to join.");
      const role = Object.hasOwn(c.members, p.uid) ? c.members[p.uid] : undefined;
      const guests = this.#guests.get(n) ?? new Map<string, string>();
      if (p.admin && role !== "gm" && role !== "player" && !guests.has(p.uid)) {
        guests.set(p.uid, p.name);
        this.#guests.set(n, guests);
        try {
          await syncLive(table, campaignId, this.cfg.portalKey, this.#desired(c, n));
        } catch (e) {
          guests.delete(p.uid);
          throw e;
        }
        this.#log(`table ${n}: ${campaignId}: ${p.uid} joins as an admin`);
        this.#audit(p.uid, "admin-join", n, campaignId);
      }
      let session: string;
      try {
        session = await serverJoin(table, p.uid, campaignId, this.cfg.portalKey);
      } catch (e) {
        if (!(e instanceof JoinRefused)) throw e;
        this.#log(`table ${n}: ${campaignId}: the join of ${p.uid} was refused; their password in the world is set back to the portal's`);
        try {
          await resetPassword(table, campaignId, this.cfg.portalKey, p.uid);
        } catch (r) {
          this.#log(`table ${n}: ${campaignId}: the password of ${p.uid} could not be set back: ${r instanceof Error ? r.name : "error"}`);
          throw e;
        }
        session = await serverJoin(table, p.uid, campaignId, this.cfg.portalKey);
      }
      const sessions = this.#players.get(n) ?? new Map<string, string>();
      this.#players.set(n, sessions);
      const own = [...sessions].filter(([, uid]) => uid === p.uid).map(([id]) => id);
      for (const old of own.slice(0, Math.max(0, own.length - SESSIONS_PER_PLAYER + 1))) sessions.delete(old);
      sessions.set(session, p.uid);
      return session;
    });
  }

  // Admins who joined a table as one and no longer pass keep (they left the admin groups) are
  // blocked in its running world, and their Foundry sessions there are forgotten. Tries every
  // table; rejects after, naming the tables whose world could not be updated.
  async dropGuests(keep: (uid: string) => boolean): Promise<void> {
    const failed: number[] = [];
    for (const n of [...this.#guests.keys()]) {
      try {
        await this.#locked(n, async () => {
          const guests = this.#guests.get(n);
          const gone = [...(guests?.keys() ?? [])].filter((uid) => !keep(uid));
          if (!guests || gone.length === 0) return;
          for (const uid of gone) guests.delete(uid);
          const sessions = this.#players.get(n);
          for (const [id, uid] of sessions ?? []) if (gone.includes(uid)) sessions!.delete(id);
          this.#changed();
          const campaignId = this.loaded(n);
          const c = campaignId && this.campaigns.get(campaignId);
          if (!campaignId || !c) return;
          try {
            await syncLive(this.#tables.get(n)!, campaignId, this.cfg.portalKey, this.#desired(c, n));
          } catch (e) {
            this.#warnings.set(n, `the portal could not update the users of the running world: ${reason(e, this.cfg.portalKey)}`);
            throw e;
          }
          for (const uid of gone) this.#log(`table ${n}: ${campaignId}: ${uid} is no longer an admin; blocked in the running world`);
        });
      } catch {
        failed.push(n);
      }
    }
    if (failed.length > 0) throw new Error(`table${failed.length > 1 ? "s" : ""} ${failed.join(", ")} not updated`);
  }

  playerOf(n: number, session: string): string | undefined {
    return this.#players.get(n)?.get(session);
  }

  watch(fn: () => void): void {
    this.#watchers.push(fn);
  }

  // Why table n's running world may not follow its campaign's members; undefined when it does.
  warning(n: number): string | undefined {
    return this.#warnings.get(n);
  }

  // Runs remove (the campaign's delete) unless a table holds the campaign, with every table's lock
  // held: no load is under way, and a load after it finds the campaign gone.
  deleteIfUnloaded(campaignId: string, remove: () => void): Promise<boolean> {
    const all = [...this.#tables.keys()].sort((a, b) => a - b);
    const under = (i: number): Promise<boolean> => {
      if (i < all.length) return this.#locked(all[i]!, () => under(i + 1));
      for (const n of all) this.#reap(n);
      if ([...this.#holds.values()].some((h) => h.campaignId === campaignId)) return Promise.resolve(false);
      remove();
      return Promise.resolve(true);
    };
    return under(0);
  }

  // Runs fn on table n alone, while no campaign holds it: for the license flow, which starts the
  // table without a world (Task 7: one ensureLicense per table at a time, never while loaded).
  withTable<T>(n: number, fn: (table: Table) => Promise<T>): Promise<T> {
    return this.#locked(n, async () => {
      const table = this.#usable(n);
      this.#reap(n);
      if (this.#holds.has(n)) throw new TableRefused(`Table ${n} is in use.`);
      return this.#shared.read(() => fn(table));
    });
  }

  // Runs fn while no table starts: installs into shared/ (modules, a release, dnd5e) must not
  // change what a start's package copy reads (R16). Installs run one at a time.
  installing<T>(fn: () => Promise<T>): Promise<T> {
    return this.#shared.write(fn);
  }

  #blocked(n: number): TableView["blocked"] {
    const phase = this.#holds.get(n)?.phase;
    if (phase === "loading" || phase === "stopping") return phase;
    if (this.#busy.has(n)) return "busy";
    if (n > this.#max) return "memory";
    return this.#ready(n) === undefined ? undefined : "setup";
  }

  #usable(n: number): Table {
    const table = this.#tables.get(n);
    if (!table) throw new TableRefused(`There is no table ${n}.`);
    if (n > this.#max) throw new TableRefused(`Table ${n} cannot run: the portal has not enough memory for it.`);
    if (this.#busy.has(n)) throw new TableRefused(busyMessage(n));
    return table;
  }

  // A world that runs (phase running) but whose process is gone exited without a stop: Foundry crashed.
  // The table is free again, not busy; the next load cleans its socket, links and lock.
  #reap(n: number): void {
    const hold = this.#holds.get(n);
    const table = this.#tables.get(n)!;
    if (hold?.phase !== "running" || table.pid !== undefined) return;
    this.#holds.delete(n);
    this.#players.delete(n);
    this.#guests.delete(n);
    this.#warnings.delete(n);
    this.#changed();
    const exit = table.lastExit ?? { code: null, signal: null };
    this.#log(`table ${n}: Foundry exited without a stop while ${hold.campaignId} ran (code ${exit.code}, signal ${exit.signal}); the table is free`);
    this.#audit("foundry", "crashed", n, hold.campaignId, { code: exit.code, signal: exit.signal });
  }

  #changed(): void {
    for (const fn of this.#watchers) fn();
  }

  async #users(n: number): Promise<number> {
    return (await this.#tables.get(n)!.status()).users;
  }

  // Every member, a removed one as role 0 so that the world blocks them; and the admins who joined
  // table n without being members, as Gamemasters.
  #desired(c: Campaign, n: number): DesiredUser[] {
    const members = Object.entries(c.members).map(([uid, role]) => ({ uid, name: this.#names(uid) ?? uid, role: foundryRole(role) }));
    const guests = [...(this.#guests.get(n) ?? [])]
      .filter(([uid]) => !members.some((m) => m.uid === uid && m.role !== 0))
      .map(([uid, name]) => ({ uid, name: this.#names(uid) ?? name, role: 4 as const }));
    return [...members.filter((m) => !guests.some((g) => g.uid === m.uid)), ...guests];
  }

  // An audit line for something done to table n outside a load or unload (a license reset).
  audit(actor: string, action: string, n: number): void {
    this.#audit(actor, action, n, undefined);
  }

  // Who, what, which table and campaign, when. Never a password, cookie or key.
  #audit(actor: string, action: string, n: number, campaignId: string | undefined, extra: { replaced?: string; code?: number | null; signal?: string | null } = {}): void {
    const line = { at: new Date(this.#clock()).toISOString(), actor, action, table: n, campaign: campaignId, ...extra };
    try {
      appendFileSync(resolve(this.layout.portal, "audit.log"), `${JSON.stringify(line)}\n`, { mode: 0o600 });
    } catch (e) {
      this.#log(`audit: a line could not be written: ${e instanceof Error ? e.name : "error"}: ${actor} ${action} table ${n} ${campaignId ?? ""}`.trimEnd());
    }
  }

  // Runs fn after every operation on table n queued before it.
  async #locked<T>(n: number, fn: () => Promise<T>): Promise<T> {
    const before = this.#queues.get(n) ?? Promise.resolve();
    let release!: () => void;
    const done = new Promise<void>((r) => (release = r));
    const mine = before.then(() => done);
    this.#queues.set(n, mine);
    await before;
    try {
      return await fn();
    } finally {
      release();
      if (this.#queues.get(n) === mine) this.#queues.delete(n);
    }
  }
}

// Many readers or one writer, first come first served: a waiting writer holds back readers that
// come after it, so installs are not starved by a stream of starts.
class ReadWriteLock {
  #readers = 0;
  #writing = false;
  readonly #waiting: { write: boolean; go: () => void }[] = [];

  read<T>(fn: () => Promise<T>): Promise<T> {
    return this.#run(false, fn);
  }

  write<T>(fn: () => Promise<T>): Promise<T> {
    return this.#run(true, fn);
  }

  async #run<T>(write: boolean, fn: () => Promise<T>): Promise<T> {
    if (this.#waiting.length > 0 || !this.#free(write)) await new Promise<void>((go) => this.#waiting.push({ write, go }));
    else this.#take(write);
    try {
      return await fn();
    } finally {
      if (write) this.#writing = false;
      else this.#readers--;
      this.#next();
    }
  }

  #free(write: boolean): boolean {
    return !this.#writing && (!write || this.#readers === 0);
  }

  #take(write: boolean): void {
    if (write) this.#writing = true;
    else this.#readers++;
  }

  #next(): void {
    while (this.#waiting.length > 0 && this.#free(this.#waiting[0]!.write)) {
      const { write, go } = this.#waiting.shift()!;
      this.#take(write);
      go();
    }
  }
}

// An error's message for the admin page: never the portal key (live.ts already removes the passwords
// it sent).
function reason(e: unknown, portalKey: string): string {
  const text = e instanceof Error ? e.message : String(e);
  return text.split(portalKey).join("[portal key]");
}

function busyMessage(n: number): string {
  return `Table ${n} is held by a process the portal did not start. The admin can see the log; a restart of the portal frees it.`;
}

export function maxTables(keys: number, memoryMax: string | undefined, totalBytes: number): number {
  const raw = memoryMax?.trim();
  const bytes = raw && /^\d+$/.test(raw) ? Number(raw) : totalBytes;
  return Math.max(0, Math.min(keys, Math.floor((bytes / MIB - PORTAL_MB) / TABLE_MB)));
}
