// The portal's entry point (design I1): read the settings, clean what a crash left, listen, then
// install the release and dnd5e and license the tables in the background. The control socket
// (<data>/portal/ctl.sock) answers dist/ctl.js. SIGTERM or SIGINT stops the server and every
// table, then exits 0.
// Exit codes: 2 for an invalid configuration (the message names the setting, never its value),
// 1 for any other failure to start or to stop. Every exit waits for stdout and stderr to drain.
import { Admin, controlStatus, PortalLog } from "./admin.ts";
import { ldapMembers } from "./auth/ldap.ts";
import { oidcWarnings } from "./auth/oidc.ts";
import { BRAND_DIR, readBrand } from "./brand.ts";
import { CampaignStore } from "./campaigns.ts";
import { type Config, ConfigError, loadConfig } from "./config.ts";
import { useEnvProxy } from "./egress.ts";
import { exitWhenDrained } from "./exit.ts";
import { clearStale, type Command, ControlError, controlPath, serveControl } from "./control.ts";
import { repeatedKeysLine } from "./foundry/license.ts";
import { releaseDir } from "./foundry/release.ts";
import { ensureLayout } from "./layout.ts";
import { Membership } from "./membership.ts";
import { People } from "./people.ts";
import { TableManager } from "./tables.ts";
import { buildServer, directoryAuth } from "./web/server.ts";

const DAY_MS = 24 * 3600_000;
// A stop that takes longer exits 1, after killing every Foundry child (I1: exit within 30 s).
const STOP_GUARD_MS = 28_000;

// A started portal: its stop (true when every table stopped) and the pids of its Foundry children.
interface Running {
  stop: () => Promise<boolean>;
  pids: () => number[];
}

const errorName = (e: unknown): string => (e instanceof Error ? e.name : "error");

async function start(cfg: Config, portalLog: PortalLog): Promise<Running> {
  const log = portalLog.line;
  const layout = ensureLayout(cfg.dataDir, cfg.cacheDir);
  // Before anything else touches the data: a live portal here stops this start.
  const ctlSocket = controlPath(cfg.dataDir);
  await clearStale(ctlSocket);
  const brand = readBrand(BRAND_DIR, log);
  if (cfg.oidc) for (const warning of oidcWarnings(cfg)) log(`oidc: ${warning}`);
  const repeated = repeatedKeysLine(cfg.licenseKeys);
  if (repeated !== undefined) log(repeated);

  const campaigns = new CampaignStore(layout, { coreVersion: cfg.foundryVersion, systemVersion: cfg.dnd5e.tag.replace(/^release-/, "") });
  const people = new People(layout);
  // Filled in below; until then no table starts.
  let admin: Admin | undefined;
  let membership: Membership | undefined;
  const manager = new TableManager(cfg, layout, { dir: releaseDir(layout, cfg.foundryVersion), build: cfg.foundryVersion }, campaigns, {
    // The name the person signed in with, else the Directory's from the last refresh.
    names: (uid) => {
      try {
        return people.name(uid) ?? membership?.name(uid);
      } catch {
        return membership?.name(uid);
      }
    },
    log,
    ready: (n) => (admin ? admin.refusal(n) : "The portal is starting."),
  });
  // Sockets, links and locks a crash left; tables a leftover process holds stay unused.
  await manager.prepare();
  membership = new Membership(cfg, ldapMembers, manager, { log });
  admin = new Admin({ cfg, layout, manager, membership, log: portalLog });
  admin.removeStaleUploads();

  const app = buildServer({ cfg, layout, campaigns, tables: manager, auth: directoryAuth, people, admin, members: membership, brand, clock: Date.now, log });
  await app.listen({ host: "0.0.0.0", port: cfg.port });
  log(`listening on :${cfg.port}`);

  // `ctl status` shows the same states as the admin page; `ctl unload-all` is the admin's unload.
  const command = async (c: Command): Promise<unknown> => {
    if (c === "unload-all") {
      await manager.unloadAll("ctl").catch((e: unknown) => {
        throw new ControlError(e instanceof Error ? e.message : "the tables did not stop");
      });
    }
    return controlStatus(admin.status(), await manager.views(), cfg.signIn);
  };
  const control = await serveControl(ctlSocket, command, log);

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

  // True when every table stopped; the manager logs the ones that did not.
  const unloadAll = (): Promise<boolean> =>
    manager.unloadAll("shutdown").then(
      () => true,
      () => false,
    );
  const stop = async (): Promise<boolean> => {
    for (const timer of timers) clearInterval(timer);
    admin.close();
    await control.close();
    // The server stops taking requests while the tables stop; a load that was under way when it
    // closed is unloaded by the second round.
    const [, first] = await Promise.all([app.close(), unloadAll()]);
    const second = await unloadAll();
    return first && second;
  };
  const pids = (): number[] => cfg.licenseKeys.flatMap((_key, i) => manager.table(i + 1)?.pid ?? []);
  return { stop, pids };
}

async function main(): Promise<void> {
  const portalLog = new PortalLog();
  // The handlers come first: a signal while the portal starts waits for the start to settle, then
  // stops it. A second signal while stopping is ignored. The guard starts with the first signal,
  // so a start or a stop that hangs (a table that is still starting holds its lock) still exits.
  let running: Running | undefined;
  let ready!: (r: Running) => void;
  const started = new Promise<Running>((resolve) => (ready = resolve));
  let stopping = false;
  const onSignal = (signal: NodeJS.Signals): void => {
    if (stopping) return;
    stopping = true;
    portalLog.line(`stopping on ${signal}`);
    setTimeout(() => {
      for (const pid of running?.pids() ?? []) {
        try {
          process.kill(pid, "SIGKILL");
        } catch {
          // gone already
        }
      }
      process.stderr.write(`tabletop: could not stop within ${STOP_GUARD_MS / 1000} s; Foundry processes killed\n`);
      // At most 1 s more for the line: the stop stays within 30 s.
      exitWhenDrained(1, undefined, undefined, 1_000);
    }, STOP_GUARD_MS).unref();
    started
      .then((r) => r.stop())
      .then(
        (ok) => exitWhenDrained(ok ? 0 : 1),
        (e: unknown) => {
          process.stderr.write(`tabletop: could not stop: ${errorName(e)}\n`);
          exitWhenDrained(1);
        },
      );
  };
  process.on("SIGTERM", onSignal);
  process.on("SIGINT", onSignal);
  portalLog.line("starting");
  // The outbound proxy OpsTend gives (src/egress.ts); its URL is never logged.
  const egress = useEnvProxy();
  if (egress === "proxy") portalLog.line("egress: outbound requests go through the proxy from HTTPS_PROXY or HTTP_PROXY, NO_PROXY excepted");
  if (egress === "invalid") portalLog.line("egress: HTTPS_PROXY or HTTP_PROXY is not an http(s) URL; outbound requests connect directly");
  try {
    running = await start(loadConfig(process.env), portalLog);
    ready(running);
  } catch (e) {
    const line = e instanceof ConfigError ? `invalid configuration: ${e.message}` : `could not start: ${e instanceof Error ? e.message : String(e)}`;
    process.stderr.write(`tabletop: ${line.replace(/\s*\n\s*/g, " ")}\n`);
    exitWhenDrained(e instanceof ConfigError ? 2 : 1);
  }
}

await main();
