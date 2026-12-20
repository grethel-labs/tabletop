#!/usr/bin/env node
// A fake Foundry VTT 14.371 (Node.js build) for the portal's tests. It is not Foundry code: it
// imitates what docs/foundry-contract.md names, and test/contract/foundry.contract.test.ts holds
// it to the same checks as the real one. Started like Foundry:
//   node <dir>/main.js --dataPath=<table dir> --noupnp [--noipdiscovery] [--world=<id>]
// It listens only on the Unix socket named in <table dir>/Config/options.json ("unixSocket").
import { access, constants } from "node:fs/promises";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import http from "node:http";
import { dirname, resolve } from "node:path";
import { License } from "./license.js";
import { acquireLock } from "./lock.js";
import { log } from "./log.js";
import { handler } from "./server.js";
import { Sessions } from "./sessions.js";
import { attachSockets } from "./sockets.js";
import { launchWorld } from "./world.js";

const IP_DISCOVERY_MS = 1500;
// Foundry falls back to a built-in salt when options.json has no passwordSalt; this stands in for it.
const DEFAULT_SALT = "fake-foundry-default-salt";

const README = {
  systems: "This directory contains systems which define game frameworks for use in Foundry VTT. Each system has its own uniquely named subdirectory containing a system.json manifest file.",
  modules: "This directory contains add-on modules which add or extend core VTT functionality. Each module has its own uniquely named subdirectory containing a module.json manifest file.",
  worlds: "This directory contains worlds which define the game and campaign settings in Foundry VTT. Each world has its own uniquely named subdirectory containing a world.json manifest file.",
  assets: "This folder is a recommended location for users to upload assets that are preserved across updates.",
};

// "--name=value" gives the value, "--name" gives true; as Foundry parses its arguments.
function parseArgs(argv) {
  const args = {};
  for (const arg of argv) {
    if (!arg.startsWith("--")) continue;
    const parts = arg.slice(2).split("=");
    args[parts[0]] = parts.length > 1 ? parts[1] : true;
  }
  return args;
}

async function fatal(message) {
  log("error", message);
  await new Promise(() => setTimeout(() => process.exit(1), 100));
}

async function main() {
  const root = import.meta.dirname;
  const { release } = JSON.parse(readFileSync(resolve(root, "package.json"), "utf8"));
  const version = `${release.generation}.${release.build}`;
  const args = parseArgs(process.argv);
  // Not Foundry: with FAKE_FOUNDRY_PID_DIR set, the process leaves an empty file named after its
  // pid there, so a test can check that no Foundry process outlived the portal.
  if (process.env.FAKE_FOUNDRY_PID_DIR) writeFileSync(resolve(process.env.FAKE_FOUNDRY_PID_DIR, String(process.pid)), "");
  log("info", `Running on Node.js - Version ${process.versions.node}`);
  log("info", `Foundry Virtual Tabletop - Version ${release.generation} Build ${release.build} (fake)`);
  // Not Foundry: the names (never the values) of the environment it got, for the portal's tests.
  log("info", `fake-env ${Object.keys(process.env).sort().join(",")}`);

  if (typeof args.dataPath !== "string") return fatal("The fake Foundry needs --dataPath=<dir>.");
  const user = resolve(args.dataPath);
  if (!existsSync(dirname(user))) return fatal(`The requested data path parent directory "${dirname(user)}" does not exist.`);
  const paths = { user, data: resolve(user, "Data"), config: resolve(user, "Config"), options: resolve(user, "Config/options.json"), logs: resolve(user, "Logs") };
  log("info", `User Data Directory - "${user}"`);

  let options;
  let license;
  try {
    for (const dir of [paths.user, paths.data, paths.config, paths.logs]) mkdirSync(dir, { recursive: true });
    for (const [name, text] of Object.entries(README)) {
      mkdirSync(resolve(paths.data, name), { recursive: true });
      writeFileSync(resolve(paths.data, name, "README.txt"), text);
    }
    if (!existsSync(paths.options)) writeFileSync(paths.options, "{}");
    acquireLock(paths.options);
    options = JSON.parse(readFileSync(paths.options, "utf8"));
    license = new License(paths.config);
    license.verify();
  } catch (e) {
    return fatal(`A fatal error occurred while trying to start the Foundry Virtual Tabletop server: ${e.message}`);
  }
  if (!options.unixSocket) return fatal("The fake Foundry listens only on a Unix socket: set unixSocket in Config/options.json.");

  // Foundry reads the administrator password hash once, at start; without one setup is open.
  const adminFile = resolve(paths.config, "admin.txt");
  const admin = { hash: existsSync(adminFile) ? readFileSync(adminFile, "utf8") : null, salt: options.passwordSalt || DEFAULT_SALT };

  const prefix = String(options.routePrefix ?? "").replace(/^\/+|\/+$/g, "");
  const game = { root, version, paths, options, license, admin, base: prefix ? `/${prefix}` : "", world: null, sessions: new Sessions(options) };
  if (!license.needsSignature && typeof args.world === "string") game.world = await launchWorld(paths.data, args.world, version);

  const server = http.createServer(handler(game));
  attachSockets(game, server);
  if (process.env.FAKE_FOUNDRY_LOG_HEADERS === "1") recordHeaders(server);
  try {
    await access(dirname(options.unixSocket), constants.W_OK | constants.X_OK).catch(() => {
      throw new Error(`Foundry Virtual Tabletop is unable to write to the socket path ${options.unixSocket}`);
    });
    await new Promise((ok, fail) => {
      server.once("error", fail);
      server.listen(options.unixSocket, ok);
    });
  } catch (e) {
    return fatal(`Unable to start Express server: ${e.message}`);
  }
  log("info", `Server started and listening on socket ${options.unixSocket}`);

  // Foundry sets its own handlers only once IP discovery is done (about 1.5-2 s in the test LXC, up
  // to 5 s per query). A signal before that kills the process: the lock goes, the socket stays.
  // Only the --noipdiscovery flag skips the wait; "noIPDiscovery" in options.json is ignored.
  if (!args.noipdiscovery) await new Promise((r) => setTimeout(r, IP_DISCOVERY_MS));
  process.on("uncaughtException", (e) => log("error", e.stack));
  // Then a signal exits with 0, and the shutdown closes the server, which removes the socket.
  process.once("exit", () => {
    log("info", "Shutting down Foundry Virtual Tabletop server");
    server.close();
    log("info", "Shutdown success. Goodbye!");
  });
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) process.once(signal, () => process.exit(0));
}

// Not Foundry: with FAKE_FOUNDRY_LOG_HEADERS=1 every request and upgrade logs the headers that
// reached the table, so the portal's proxy tests can see what it forwards. Cookies are logged by
// name only, never by value.
function recordHeaders(server) {
  const record = (kind) => (req) => {
    const { cookie, ...headers } = req.headers;
    const names = (cookie ?? "").split(";").map((p) => p.split("=")[0].trim()).filter(Boolean);
    // The request target exactly as it arrived, JSON-quoted.
    log("info", `fake-headers ${kind} ${req.method} ${JSON.stringify(req.url)} ${JSON.stringify({ ...headers, "cookie-names": names })}`);
  };
  server.on("request", record("http"));
  server.on("upgrade", record("upgrade"));
}

await main();
