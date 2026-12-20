// The control socket (design I1, C2): `node dist/ctl.js status|unload-all` talks to the running
// portal over <TABLETOP_DATA_DIR>/portal/ctl.sock, mode 0600. One JSON line each way:
// {"command":"status"} → {"data":…} or {"error":"…"}. Both sides live here; ctl.js imports
// nothing else, so it runs without the portal's settings.
import { chmodSync, lstatSync, rmSync } from "node:fs";
import net from "node:net";
import { resolve } from "node:path";

export const COMMANDS = ["status", "unload-all"] as const;
export type Command = (typeof COMMANDS)[number];
export type Answer = { data: unknown } | { error: string };

export const NOT_RUNNING = "the portal is not running";
// The longest a request line may be; commands are short.
const MAX_LINE = 1024;
// How long the portal waits for a request line, and how long it keeps a connection open after
// its answer was written (a client that never closes holds no descriptor beyond that).
const READ_MS = 5_000;
const LINGER_MS = 500;
// More clients at once than any panel needs; further connections are refused.
const MAX_CLIENTS = 32;

export function controlPath(dataDir: string): string {
  return resolve(dataDir, "portal", "ctl.sock");
}

export const isCommand = (c: unknown): c is Command => typeof c === "string" && (COMMANDS as readonly string[]).includes(c);

// A refusal or failure whose message ctl may print as it is. Any other error is printed by name.
export class ControlError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ControlError";
  }
}

export interface Control {
  // Stops taking commands, drops open connections and removes the socket.
  close(): Promise<void>;
}

// "live" when something accepts connections on the socket (or does not answer within 2 s, which
// is taken as a live but busy portal), "dead" when nothing listens (ECONNREFUSED) or it is gone
// (ENOENT); any other error (EACCES, ENOTSOCK, …) is its code: nothing is known.
function probe(path: string): Promise<"live" | "dead" | string> {
  return new Promise((done) => {
    const conn = net.connect(path);
    conn.setTimeout(2_000, () => {
      conn.destroy();
      done("live");
    });
    conn.once("connect", () => {
      conn.destroy();
      done("live");
    });
    conn.once("error", (e: NodeJS.ErrnoException) => {
      conn.destroy();
      done(e.code === "ECONNREFUSED" || e.code === "ENOENT" ? "dead" : (e.code ?? e.name));
    });
  });
}

// At start, before anything else touches the data folder: a socket nobody listens on (a crash
// left it) is removed; one a live portal answers on, or one that cannot be checked, stops this
// start and stays.
export async function clearStale(path: string): Promise<void> {
  try {
    lstatSync(path);
  } catch {
    return;
  }
  const found = await probe(path);
  if (found === "live") throw new Error("another portal is running on this data dir");
  if (found !== "dead") throw new Error(`the control socket ${path} cannot be checked: ${found}`);
  rmSync(path, { force: true });
}

// Listens on path, mode 0600 from the moment it exists (the umask is narrowed around the bind,
// which happens synchronously inside listen). Call it before any background work starts files.
export async function serveControl(path: string, handle: (command: Command) => Promise<unknown>, log: (line: string) => void): Promise<Control> {
  const open = new Set<net.Socket>();
  const server = net.createServer((socket) => {
    open.add(socket);
    socket.once("close", () => open.delete(socket));
    socket.on("error", () => socket.destroy());
    socket.setEncoding("utf8");
    socket.setTimeout(READ_MS, () => socket.destroy());
    let line = "";
    const onData = (chunk: string): void => {
      line += chunk;
      const end = line.indexOf("\n");
      if (end < 0) {
        if (line.length > MAX_LINE) socket.destroy();
        return;
      }
      socket.off("data", onData);
      socket.setTimeout(0);
      void answer(line.slice(0, end)).then((a) =>
        socket.end(`${JSON.stringify(a)}\n`, () => setTimeout(() => socket.destroy(), LINGER_MS).unref()),
      );
    };
    socket.on("data", onData);
  });

  const answer = async (text: string): Promise<Answer> => {
    let command: unknown;
    try {
      command = (JSON.parse(text) as { command?: unknown })?.command;
    } catch {
      return { error: "not a request" };
    }
    if (!isCommand(command)) return { error: "unknown command; use status or unload-all" };
    try {
      return { data: await handle(command) };
    } catch (e) {
      if (e instanceof ControlError) return { error: e.message };
      const name = e instanceof Error ? e.name : "error";
      log(`ctl: ${command} failed: ${name}`);
      return { error: `${command} failed: ${name}` };
    }
  };

  server.maxConnections = MAX_CLIENTS;
  const umask = process.umask(0o177);
  try {
    server.listen(path);
  } finally {
    process.umask(umask);
  }
  await new Promise<void>((ok, fail) => {
    server.once("listening", ok);
    server.once("error", fail);
  });
  chmodSync(path, 0o600);

  return {
    close: async () => {
      const closed = new Promise<void>((done) => server.close(() => done()));
      for (const socket of open) socket.destroy();
      await closed;
      rmSync(path, { force: true });
    },
  };
}

// ctl's side: one command, one answer. A missing socket or one nobody answers on means the portal
// is not running.
export function ask(path: string, command: Command, timeoutMs = 60_000): Promise<Answer> {
  return new Promise((done) => {
    const conn = net.connect(path);
    let text = "";
    let settled = false;
    const finish = (a: Answer): void => {
      if (settled) return;
      settled = true;
      conn.destroy();
      done(a);
    };
    conn.setEncoding("utf8");
    conn.setTimeout(timeoutMs, () => finish({ error: `the portal did not answer within ${timeoutMs / 1000} s` }));
    conn.once("connect", () => conn.write(`${JSON.stringify({ command })}\n`));
    conn.on("data", (chunk: string) => {
      text += chunk;
      const end = text.indexOf("\n");
      if (end < 0) return;
      try {
        const a = JSON.parse(text.slice(0, end)) as Partial<{ data: unknown; error: unknown }>;
        if (typeof a?.error === "string") return finish({ error: a.error });
        if (a && "data" in a) return finish({ data: a.data });
      } catch {
        // falls through
      }
      finish({ error: "the portal gave an answer ctl does not understand" });
    });
    conn.once("end", () => finish({ error: "the portal closed the connection without an answer" }));
    conn.once("error", (e: NodeJS.ErrnoException) => {
      if (e.code === "ENOENT" || e.code === "ECONNREFUSED" || e.code === "ENOTSOCK") finish({ error: NOT_RUNNING });
      else finish({ error: `the control socket cannot be used: ${e.code ?? e.name}` });
    });
  });
}
