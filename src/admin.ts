// The admin's side of the portal: the start-up steps (the Foundry release, the dnd5e system, the
// table licenses) and their states, the EULA, module installs and release uploads, and the log
// lines the admin page shows. A failed step is a state on the admin page, never a stop (C1).
import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync } from "node:fs";
import { resolve } from "node:path";
import type { Config } from "./config.ts";
import { type FetchImpl, safeMessage } from "./foundry/download.ts";
import { duplicateOf, ensureLicense, eulaAccepted, eulaText, type LicenseState, licenseState, recordEulaAcceptance } from "./foundry/license.ts";
import { installDnd5e, installModule, PackageError } from "./foundry/packages.ts";
import { ensureRelease, installReleaseZip, ReleaseError, releaseDir } from "./foundry/release.ts";
import type { Layout } from "./layout.ts";
import type { Membership } from "./membership.ts";
import { AdminRefused, type AdminOps, type AdminStatus, type Step, TableRefused, type TableSetup } from "./ports.ts";
import type { TableView } from "./rules.ts";
import type { TableManager } from "./tables.ts";

// The portal's own log: every line goes to out (stdout by default) and the last `keep` lines,
// with their time, stay for the admin page. Callers never log a secret.
export class PortalLog {
  readonly #lines: string[] = [];

  constructor(
    private readonly keep = 1000,
    private readonly out: (line: string) => void = (l) => console.log(l),
    private readonly clock: () => number = Date.now,
  ) {}

  readonly line = (text: string): void => {
    this.out(text);
    this.#lines.push(`${new Date(this.clock()).toISOString()} ${text}`);
    if (this.#lines.length > this.keep) this.#lines.splice(0, this.#lines.length - this.keep);
  };

  last(n = 200): string[] {
    return this.#lines.slice(-n);
  }
}

// What `ctl status` prints in its data: the same states as the admin page.
export function controlStatus(st: AdminStatus, views: TableView[], signIn: string[]): unknown {
  return {
    tables: views.map((v) => {
      const setup = st.tables.find((t) => t.n === v.n);
      return {
        n: v.n,
        campaign: v.campaignId ?? null,
        state: v.campaignId !== undefined ? "running" : (v.blocked ?? "free"),
        license: setup?.license ?? "none",
        ...(setup?.warning !== undefined ? { warning: setup.warning } : {}),
      };
    }),
    release: { version: st.version, ...st.release },
    dnd5e: st.dnd5e,
    signIn,
  };
}

export interface AdminDeps {
  cfg: Config;
  layout: Layout;
  manager: TableManager;
  // The membership refresh, for its last result.
  membership?: Pick<Membership, "last">;
  log: PortalLog;
  // For the downloads; tests pass the fake site's.
  fetch?: FetchImpl;
  // The largest release upload in bytes; tests make it small.
  maxUpload?: number;
}

const LOG_LINES = 200;
const sha256 = (text: string): string => createHash("sha256").update(text).digest("hex");

// The message of a failed step: the errors of release.ts and packages.ts name settings and
// hosts only; of anything else, its name and a message without URLs.
function stepError(e: unknown): string {
  if (e instanceof ReleaseError || e instanceof PackageError) return e.message;
  return `${e instanceof Error ? e.name : "Error"}: ${safeMessage(e)}`;
}

export class Admin implements AdminOps {
  #release: Step = { state: "pending" };
  #dnd5e: Step = { state: "pending" };
  readonly #signing = new Set<number>();
  readonly #licenseErrors = new Map<number, string>();
  // Start-up work runs one piece at a time, in order: the steps at start, the license flow after
  // the EULA is accepted, the rest of the steps after an upload.
  #queue: Promise<void> = Promise.resolve();
  #closed = false;
  readonly #fetch: FetchImpl;
  readonly #log: (line: string) => void;
  readonly maxUpload: number;

  constructor(readonly deps: AdminDeps) {
    this.#fetch = deps.fetch ?? fetch;
    this.#log = deps.log.line;
    this.maxUpload = deps.maxUpload ?? 2 ** 30;
  }

  // At start, before the server listens: uploads a crash or a kill left half written.
  removeStaleUploads(): void {
    const dir = this.uploads();
    for (const name of readdirSync(dir)) {
      if (name.startsWith("upload-")) rmSync(resolve(dir, name), { force: true, recursive: true });
    }
  }

  // The start-up steps, after the server listens: the release, dnd5e, then each table's license.
  // Never rejects; the returned promise is for tests.
  start(): Promise<void> {
    return this.#then(async () => {
      await this.#ensureRelease();
      await this.#ensureDnd5e();
      await this.#licenses();
    });
  }

  // For a stop: the license flow starts no further table. The one under way finishes and stops
  // its table, under that table's lock, which the stop's unload waits for.
  close(): void {
    this.#closed = true;
  }

  // Resolves when the start-up work queued so far is done.
  idle(): Promise<void> {
    return this.#queue;
  }

  // Why table n cannot start now, for the person who loads; the table manager asks before a load.
  refusal(n: number): string | undefined {
    const first = duplicateOf(this.deps.cfg.licenseKeys, n);
    if (first !== undefined) return `This table's license key is the same as table ${first}'s; one key runs one table.`;
    if (this.#release.state !== "ok") return "Tables cannot start yet: the Foundry release is not installed. The admin can see why.";
    if (this.#dnd5e.state !== "ok") return "Tables cannot start yet: the dnd5e system is not installed. The admin can see why.";
    const table = this.deps.manager.table(n);
    const state = this.#state(n);
    if (state === "key-changed") return `Table ${n} cannot start: its license key was changed in the settings. The admin can reset its license on the admin page.`;
    if (table && state !== "signed") return `Table ${n} has no signed license yet. The admin can see why.`;
    return undefined;
  }

  // Table n's license state: duplicate-key from the settings alone (its license.json is not read).
  #state(n: number): LicenseState {
    if (duplicateOf(this.deps.cfg.licenseKeys, n) !== undefined) return "duplicate-key";
    const table = this.deps.manager.table(n);
    return table ? licenseState(table, this.deps.cfg.licenseKeys[n - 1]) : "none";
  }

  status(): AdminStatus {
    const { cfg, manager, membership } = this.deps;
    return {
      version: cfg.foundryVersion,
      release: { ...this.#release },
      dnd5e: { ...this.#dnd5e },
      eula: this.#accepted(),
      tables: cfg.licenseKeys.map((_key, i) => {
        const n = i + 1;
        const t: TableSetup = { n, license: this.#state(n), signing: this.#signing.has(n) };
        const error = this.#licenseErrors.get(n);
        if (error !== undefined) t.error = error;
        const warning = manager.warning(n);
        if (warning !== undefined) t.warning = warning;
        return t;
      }),
      modules: this.#modules(),
      membership: membership?.last(),
    };
  }

  eula(): string | undefined {
    if (this.#release.state !== "ok") return undefined;
    try {
      return eulaText(this.#releaseInfo());
    } catch {
      return undefined;
    }
  }

  acceptEula(by: string, hash: string): void {
    const text = this.eula();
    if (text === undefined) throw new AdminRefused("The Foundry release is not installed, so there is no license text to accept yet.");
    if (sha256(text) !== hash) throw new AdminRefused("The license text has changed since the page was shown. Read it again.");
    recordEulaAcceptance(this.deps.layout, by, text);
    this.#log(`eula: accepted by ${by}`);
    void this.#then(() => this.#licenses());
  }

  // For a table whose key changed in the settings, while it is free and under its lock: its
  // Config/license.json goes to <data>/trash/license-<n>-<time>.json (0600), then the license flow
  // applies the configured key and signs it once the EULA is accepted.
  async resetLicense(by: string, n: number): Promise<void> {
    const { cfg, layout, manager } = this.deps;
    const key = cfg.licenseKeys[n - 1];
    if (key === undefined || !manager.table(n)) throw new AdminRefused(`There is no table ${n}.`);
    await manager.withTable(n, async (table) => {
      if (this.#state(n) !== "key-changed") throw new AdminRefused(`Table ${n}'s license is for the key in the settings; there is nothing to reset.`);
      const file = resolve(table.dir, "Config/license.json");
      chmodSync(file, 0o600);
      renameSync(file, resolve(layout.trash, `license-${n}-${new Date().toISOString()}.json`));
    });
    manager.audit(by, "license-reset", n);
    this.#log(`table ${n}: license reset by ${by}; the key in the settings is applied next`);
    void this.#then(() => this.#licenses());
  }

  // One install at a time, never while a table copies shared/ (R16).
  async installModule(manifestUrl: string): Promise<{ id: string; version: string }> {
    const got = await this.deps.manager.installing(() => installModule(this.deps.layout, manifestUrl, this.#fetch));
    this.#log(`module: ${got.id} ${got.version} installed; tables copy it at their next load`);
    return got;
  }

  async uploadRelease(zipPath: string): Promise<void> {
    if (this.#release.state === "ok") throw new AdminRefused("The Foundry release is installed already.");
    if (this.#release.state === "pending") throw new AdminRefused("The Foundry release is being installed. Wait until it is done or has failed.");
    const { cfg, layout, manager } = this.deps;
    this.#release = { state: "pending" };
    try {
      await manager.installing(() => installReleaseZip(zipPath, cfg.foundryVersion, layout));
    } catch (e) {
      this.#release = { state: "failed", error: stepError(e) };
      this.#log(`release: the uploaded zip was refused: ${this.#release.error}`);
      throw e;
    }
    this.#release = { state: "ok" };
    this.#log(`release: Foundry ${cfg.foundryVersion} installed from an upload`);
    void this.#then(async () => {
      await this.#ensureDnd5e();
      await this.#licenses();
    });
  }

  uploads(): string {
    const dir = resolve(this.deps.layout.cache, "downloads");
    mkdirSync(dir, { recursive: true });
    return dir;
  }

  log(): string[] {
    return this.deps.log.last(LOG_LINES);
  }

  tableLog(n: number): string[] {
    return this.deps.manager.table(n)?.log(LOG_LINES) ?? [];
  }

  #then(work: () => Promise<void>): Promise<void> {
    this.#queue = this.#queue.then(work).catch((e: unknown) => this.#log(`admin: start-up work failed: ${stepError(e)}`));
    return this.#queue;
  }

  #releaseInfo(): { dir: string; build: string } {
    const { cfg, layout } = this.deps;
    return { dir: releaseDir(layout, cfg.foundryVersion), build: cfg.foundryVersion };
  }

  async #ensureRelease(): Promise<void> {
    if (this.#release.state === "ok") return;
    const { cfg, layout, manager } = this.deps;
    this.#release = { state: "pending" };
    try {
      await manager.installing(() => ensureRelease(cfg, layout, this.#fetch));
      this.#release = { state: "ok" };
    } catch (e) {
      this.#release = { state: "failed", error: stepError(e) };
      this.#log(`release: Foundry ${cfg.foundryVersion} is not installed: ${this.#release.error}`);
    }
  }

  async #ensureDnd5e(): Promise<void> {
    if (this.#dnd5e.state === "ok") return;
    const { cfg, layout, manager } = this.deps;
    this.#dnd5e = { state: "pending" };
    try {
      await manager.installing(() => installDnd5e(layout, cfg.dnd5e, this.#fetch));
      this.#dnd5e = { state: "ok" };
    } catch (e) {
      this.#dnd5e = { state: "failed", error: stepError(e) };
      this.#log(`dnd5e: the system is not installed: ${this.#dnd5e.error}`);
    }
  }

  // Each table within the memory limit gets its key applied and, once the admin has accepted this
  // release's EULA, signed. One table at a time, each under its own lock (Task 7).
  async #licenses(): Promise<void> {
    if (this.#closed || this.#release.state !== "ok" || this.#dnd5e.state !== "ok") return;
    const { cfg, layout, manager } = this.deps;
    const text = this.eula();
    if (text === undefined) {
      this.#log("license: the Foundry release has no license.html; no table is licensed");
      return;
    }
    for (const [i, key] of cfg.licenseKeys.entries()) {
      const n = i + 1;
      if (this.#closed) return;
      const table = manager.table(n);
      const state = this.#state(n);
      // A table that holds its key waits for the EULA: no start and stop at every portal start. One
      // that holds another key waits for the admin's reset; one whose key repeats an earlier
      // table's is never touched.
      if (!table || n > manager.maxTables() || state === "signed" || state === "key-changed" || state === "duplicate-key" || (state === "needs-eula" && !eulaAccepted(layout, text))) {
        this.#licenseErrors.delete(n);
        continue;
      }
      this.#signing.add(n);
      let error: string | undefined;
      try {
        error = (await manager.withTable(n, (t) => ensureLicense(t, key, layout, text))).error;
      } catch (e) {
        error = e instanceof TableRefused ? e.message : stepError(e);
      } finally {
        this.#signing.delete(n);
      }
      if (error === undefined) this.#licenseErrors.delete(n);
      else {
        this.#licenseErrors.set(n, error);
        this.#log(`table ${n}: license: ${error}`);
      }
    }
  }

  // Who accepted the current release's EULA, and when.
  #accepted(): AdminStatus["eula"] {
    const text = this.eula();
    if (text === undefined || !eulaAccepted(this.deps.layout, text)) return undefined;
    try {
      const record = JSON.parse(readFileSync(resolve(this.deps.layout.portal, "eula.json"), "utf8"));
      return { by: String(record.acceptedBy), at: String(record.at) };
    } catch {
      return undefined;
    }
  }

  #modules(): { id: string; version: string }[] {
    const dir = this.deps.layout.shared.modules;
    const out: { id: string; version: string }[] = [];
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      try {
        const manifest = JSON.parse(readFileSync(resolve(dir, entry.name, "module.json"), "utf8"));
        if (manifest?.id === entry.name) out.push({ id: entry.name, version: String(manifest.version) });
      } catch {
        // not a module (an install's leftover)
      }
    }
    return out.sort((a, b) => a.id.localeCompare(b.id));
  }
}
