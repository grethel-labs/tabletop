// Start and stop Foundry processes as "tables" for the spike.
// A table listens only on a Unix socket (options.json "unixSocket"); it opens no TCP port.
import { spawn, type ChildProcess } from "node:child_process";
import { mkdirSync, writeFileSync, existsSync, rmSync } from "node:fs";
import http, { type IncomingHttpHeaders } from "node:http";
import { resolve } from "node:path";

const ROOT = resolve(import.meta.dirname, "..", "..");
// Not under a dot folder: Foundry sends license.html with Express sendFile, which refuses
// any path with a dot segment (the EULA dialog then fails with 404).
export const FOUNDRY_DIR = process.env.FOUNDRY_DIR ?? "/srv/foundry/14.371";
export const worldsDir = resolve(ROOT, ".local/campaigns");
export const dataPath = (n: number): string => resolve(ROOT, `.local/tables/${n}`);
export const socketPath = (n: number): string => resolve(dataPath(n), "foundry.sock");

export interface TableProcess {
  n: number;
  pid: number;
  socket: string;
  prefix: string;
  stop(): Promise<void>;
  log(): string;
}

export interface Answer {
  status: number;
  headers: IncomingHttpHeaders;
  body: string;
}

// One HTTP request to a table over its Unix socket. Does not follow redirects.
export function request(
  table: Pick<TableProcess, "socket">,
  path: string,
  init: { method?: string; headers?: Record<string, string>; body?: string } = {},
): Promise<Answer> {
  return new Promise((done, fail) => {
    const req = http.request(
      { socketPath: table.socket, path, method: init.method ?? "GET", headers: { host: "localhost", ...init.headers } },
      (res) => {
        let body = "";
        res.setEncoding("utf8");
        res.on("data", (d: string) => (body += d));
        res.on("end", () => done({ status: res.statusCode ?? 0, headers: res.headers, body }));
      },
    );
    req.on("error", fail);
    req.end(init.body);
  });
}

export async function startTable(n: 1 | 2, opts: { world?: string }): Promise<TableProcess> {
  const main = resolve(FOUNDRY_DIR, "main.js");
  if (!existsSync(main)) throw new Error(`Foundry not found at ${main}; see spike/README.md`);

  const prefix = `play/${n}`;
  const socket = socketPath(n);
  const config = resolve(dataPath(n), "Config");
  mkdirSync(config, { recursive: true });
  rmSync(socket, { force: true });
  writeFileSync(
    resolve(config, "options.json"),
    JSON.stringify({ unixSocket: socket, routePrefix: prefix, upnp: false, updateChannel: "stable" }, null, 2),
  );

  const args = [main, `--dataPath=${dataPath(n)}`, "--noupnp"];
  if (opts.world) args.push(`--world=${opts.world}`);
  let output = "";
  const child: ChildProcess = spawn(process.execPath, args, { stdio: ["ignore", "pipe", "pipe"] });
  child.stdout?.on("data", (d: Buffer) => (output += d.toString()));
  child.stderr?.on("data", (d: Buffer) => (output += d.toString()));

  const deadline = Date.now() + 60_000;
  for (;;) {
    if (child.exitCode !== null) throw new Error(`Foundry exited (${child.exitCode}):\n${output}`);
    try {
      await request({ socket }, `/${prefix}/api/status`);
      break;
    } catch {
      if (Date.now() > deadline) {
        child.kill("SIGTERM");
        throw new Error(`Foundry did not answer within 60 s:\n${output}`);
      }
      await new Promise((r) => setTimeout(r, 500));
    }
  }

  return {
    n,
    pid: child.pid ?? -1,
    socket,
    prefix,
    log: () => output,
    // Foundry answers SIGTERM with process.exit(0); its exit handler does not reliably
    // unlink the socket, so stop() removes it once the process is gone.
    stop: () =>
      new Promise<void>((done) => {
        const finish = () => {
          rmSync(socket, { force: true });
          done();
        };
        if (child.exitCode !== null || child.signalCode !== null) return finish();
        const timer = setTimeout(() => child.kill("SIGKILL"), 15_000);
        child.once("exit", () => {
          clearTimeout(timer);
          finish();
        });
        child.kill("SIGTERM");
      }),
  };
}
