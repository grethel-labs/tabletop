// The portal's entry point (design I1): read the settings, clean what a crash left, listen, then
// install the release and dnd5e and license the tables in the background. SIGTERM or SIGINT
// stops the server and every table, then exits 0.
// Exit codes: 2 for an invalid configuration (the message names the setting, never its value),
// 1 for any other failure to start or to stop.
import { Admin, PortalLog } from "./admin.ts";
import { ldapMembers } from "./auth/ldap.ts";
import { oidcWarnings } from "./auth/oidc.ts";
import { BRAND_DIR, readBrand } from "./brand.ts";
import { CampaignStore } from "./campaigns.ts";
import { type Config, ConfigError, loadConfig } from "./config.ts";
import { releaseDir } from "./foundry/release.ts";
import { ensureLayout } from "./layout.ts";
import { Membership } from "./membership.ts";
import { People } from "./people.ts";
import type { Person } from "./rules.ts";
import { TableManager } from "./tables.ts";
import { buildServer, directoryAuth } from "./web/server.ts";

const DAY_MS = 24 * 3600_000;
// Who unloads the tables when the portal stops, for the audit log.
const SHUTDOWN: Person = { uid: "shutdown", name: "Portal shutdown", admin: true };

const errorName = (e: unknown): string => (e instanceof Error ? e.name : "error");

// Starts everything and returns the stop: true when every table stopped.
async function start(cfg: Config, portalLog: PortalLog): Promise<() => Promise<boolean>> {
  const log = portalLog.line;
  const layout = ensureLayout(cfg.dataDir, cfg.cacheDir);
  const brand = readBrand(BRAND_DIR, log);
  if (cfg.oidc) for (const warning of oidcWarnings(cfg)) log(`oidc: ${warning}`);

  const campaigns = new CampaignStore(layout, { coreVersion: cfg.foundryVersion, systemVersion: cfg.dnd5e.tag.replace(/^release-/, "") });
  const people = new People(layout);
  // Filled in below; until then no table starts.
  let admin: Admin | undefined;
  const manager = new TableManager(cfg, layout, { dir: releaseDir(layout, cfg.foundryVersion), build: cfg.foundryVersion }, campaigns, {
    names: (uid) => {
      try {
        return people.name(uid);
      } catch {
        return undefined;
      }
    },
    log,
    ready: (n) => (admin ? admin.refusal(n) : "The portal is starting."),
  });
  // Sockets, links and locks a crash left; tables a leftover process holds stay unused.
  await manager.prepare();
  const membership = new Membership(cfg, ldapMembers, manager, { log });
  admin = new Admin({ cfg, layout, manager, membership, log: portalLog });
  admin.removeStaleUploads();

  const app = buildServer({ cfg, layout, campaigns, tables: manager, auth: directoryAuth, people, admin, brand, clock: Date.now, log });
  await app.listen({ host: "0.0.0.0", port: cfg.port });
  log(`listening on :${cfg.port}`);

  // In the background, after the server answers (C1): a failure is a state on the admin page.
  void admin.start();
  const refresh = (): void => {
    membership.refresh().catch((e: unknown) => log(`membership: the refresh failed: ${errorName(e)}`));
  };
  const purge = (): void => {
    try {
      for (const name of campaigns.purgeTrash(new Date())) log(`trash: ${name} removed after 30 days`);
    } catch (e) {
      log(`trash: could not be emptied: ${errorName(e)}`);
    }
  };
  refresh();
  purge();
  const timers = [setInterval(refresh, cfg.membershipRefreshMinutes * 60_000), setInterval(purge, DAY_MS)];

  const unloadAll = async (): Promise<boolean> => {
    const results = await Promise.allSettled(cfg.licenseKeys.map((_key, i) => manager.unload(SHUTDOWN, i + 1)));
    for (const [i, r] of results.entries()) {
      if (r.status === "rejected") log(`table ${i + 1}: did not stop: ${errorName(r.reason)}`);
    }
    return results.every((r) => r.status === "fulfilled");
  };
  return async () => {
    for (const timer of timers) clearInterval(timer);
    admin.close();
    // The server stops taking requests while the tables stop; a load that was under way when it
    // closed is unloaded by the second round.
    const [, first] = await Promise.all([app.close(), unloadAll()]);
    const second = await unloadAll();
    return first && second;
  };
}

async function main(): Promise<void> {
  const portalLog = new PortalLog();
  // The handlers come first: a signal while the portal starts waits for the start to settle, then
  // stops it. A second signal while stopping is ignored.
  let ready!: (stop: () => Promise<boolean>) => void;
  const started = new Promise<() => Promise<boolean>>((resolve) => (ready = resolve));
  let stopping = false;
  const onSignal = (signal: NodeJS.Signals): void => {
    if (stopping) return;
    stopping = true;
    portalLog.line(`stopping on ${signal}`);
    started
      .then((stop) => stop())
      .then(
        (ok) => process.exit(ok ? 0 : 1),
        (e: unknown) => {
          process.stderr.write(`tabletop: could not stop: ${errorName(e)}\n`);
          process.exit(1);
        },
      );
  };
  process.on("SIGTERM", onSignal);
  process.on("SIGINT", onSignal);
  portalLog.line("starting");
  try {
    ready(await start(loadConfig(process.env), portalLog));
  } catch (e) {
    const line = e instanceof ConfigError ? `invalid configuration: ${e.message}` : `could not start: ${e instanceof Error ? e.message : String(e)}`;
    process.stderr.write(`tabletop: ${line.replace(/\s*\n\s*/g, " ")}\n`);
    process.exit(e instanceof ConfigError ? 2 : 1);
  }
}

await main();
