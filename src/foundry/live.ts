import http from "node:http";
import net from "node:net";
import { io, type Socket } from "socket.io-client";
import type { Table } from "./table.ts";
import { PORTAL_UID, foundryPassword, foundryUserId, planUsers, type DesiredUser, type UserChange, type UserDoc } from "./users.ts";

// A running world: the portal's server-side join, and user changes over a Gamemaster socket
// (docs/foundry-contract.md "Join" and "Live user changes").

const ORIGIN = "http://localhost";
const REPLY_MS = 10_000;
const SETTLE_MS = 2_000;

// Foundry refused the join. The message names the user and the status, never the password.
export class JoinRefused extends Error {
  constructor(
    readonly uid: string,
    readonly status: number,
  ) {
    super(`table refused the join of ${uid} (${status})`);
    this.name = "JoinRefused";
  }
}

// Joins the world as uid with the derived password and returns the session: a join sets
// "session" twice, and the last one is valid.
export async function serverJoin(table: Table, uid: string, worldId: string, portalKey: string): Promise<string> {
  const body = new URLSearchParams({
    action: "join",
    userId: foundryUserId(uid),
    password: foundryPassword(portalKey, worldId, uid),
  }).toString();
  const res = await table.request("/join", {
    method: "POST",
    // Foundry refuses a POST unless Origin is <protocol>://<Host>.
    headers: { origin: ORIGIN, "content-type": "application/x-www-form-urlencoded" },
    body,
  });
  const session = ([] as string[])
    .concat(res.headers["set-cookie"] ?? [])
    .map((c) => /^session=([^;]+)/.exec(c)?.[1])
    .filter((s): s is string => !!s)
    .at(-1);
  let reply: { status?: unknown } = {};
  try {
    reply = JSON.parse(res.body);
  } catch {
    // a refusal is plain text
  }
  if (res.status !== 200 || reply.status !== "success" || !session) throw new JoinRefused(uid, res.status);
  return session;
}

// Makes a running world's users match the desired users, as syncStopped does for a stopped one.
// The portal signs in as its own Gamemaster for this and closes the socket before it returns:
// an open socket counts in api/status users, and a table in use is not stopped.
export async function syncLive(table: Table, worldId: string, portalKey: string, desired: DesiredUser[]): Promise<void> {
  await asPortal(table, worldId, portalKey, async (gm) => {
    const reply = await modify(gm, "get", { query: {}, broadcast: false }, []);
    const changes = planUsers((reply.result ?? []) as UserDoc[], desired, worldId, portalKey);
    // In the plan's order: blocks, then updates (renames ordered), then the new users.
    for (const change of changes.filter((c) => !c.create)) {
      await modify(gm, "update", { updates: [fields(change)], diff: true }, secrets(change));
    }
    const creates = changes.filter((c) => c.create);
    if (creates.length) {
      await modify(gm, "create", { data: creates.map(fields), keepId: true, renderSheet: false }, creates.flatMap(secrets));
    }
  });
}

// Sets uid's password in a running world back to the derived one: for a player who changed it in
// Foundry, or whose Gamemaster did, and is refused at the next join.
export async function resetPassword(table: Table, worldId: string, portalKey: string, uid: string): Promise<void> {
  const password = foundryPassword(portalKey, worldId, uid);
  await asPortal(table, worldId, portalKey, async (gm) => {
    await modify(gm, "update", { updates: [{ _id: foundryUserId(uid), password }], diff: true }, [password]);
  });
}

// Runs fn on a socket signed in as the portal's own Gamemaster, closed before this returns.
async function asPortal(table: Table, worldId: string, portalKey: string, fn: (gm: Socket) => Promise<void>): Promise<void> {
  const before = (await table.status()).users;
  const gm = await connect(table, await serverJoin(table, PORTAL_UID, worldId, portalKey));
  try {
    await fn(gm);
  } finally {
    await close(gm);
    await settle(table, before);
  }
}

const fields = ({ uid, create, ...doc }: UserChange): Omit<UserChange, "uid" | "create"> => doc;
const secrets = (change: UserChange): string[] => (change.password ? [change.password] : []);

// A Socket.IO client over the table's Unix socket, signed in by the session cookie.
async function connect(table: Table, session: string): Promise<Socket> {
  const agent = new http.Agent();
  (agent as unknown as { createConnection: () => net.Socket }).createConnection = () => net.connect(table.socketPath);
  const socket = io(ORIGIN, {
    path: `/${table.prefix}/socket.io`,
    transports: ["websocket"],
    upgrade: false,
    reconnection: false,
    timeout: REPLY_MS,
    agent: agent as never,
    extraHeaders: { cookie: `session=${session}`, origin: ORIGIN },
  });
  try {
    await new Promise<void>((ok, fail) => {
      socket.once("connect", () => ok());
      socket.once("connect_error", (err) => fail(new Error(`table ${table.n}: the portal's socket did not connect: ${err.message}`)));
    });
  } catch (err) {
    socket.close();
    throw err;
  }
  return socket;
}

type Reply = { result?: unknown[]; error?: { message?: string } };

// One modifyDocument request for Users. Errors never carry the passwords sent with it.
function modify(gm: Socket, action: string, operation: Record<string, unknown>, passwords: string[]): Promise<Reply> {
  const redact = (text: string): string => passwords.reduce((t, p) => t.split(p).join("[password]"), text);
  return new Promise((ok, fail) => {
    const done = (err?: Error, reply?: Reply): void => {
      clearTimeout(timer);
      gm.off("disconnect", dropped);
      if (err) fail(err);
      else ok(reply ?? {});
    };
    const dropped = (reason: string): void => done(new Error(`User ${action}: the portal's socket closed (${reason})`));
    const timer = setTimeout(() => done(new Error(`User ${action}: no reply within ${REPLY_MS / 1000} s`)), REPLY_MS);
    gm.once("disconnect", dropped);
    gm.emit("modifyDocument", { type: "User", action, operation: { modifiedTime: Date.now(), render: true, ...operation } }, (reply: Reply) => {
      if (reply?.error) done(new Error(redact(`User ${action}: ${reply.error.message ?? "failed"}`)));
      else done(undefined, reply);
    });
  });
}

// Closes the socket and waits until the connection under it is gone.
async function close(socket: Socket): Promise<void> {
  const engine = socket.io.engine;
  if (!engine || engine.readyState === "closed") {
    socket.close();
    return;
  }
  const closed = new Promise<void>((done) => engine.once("close", () => done()));
  socket.close();
  await Promise.race([closed, new Promise((r) => setTimeout(r, SETTLE_MS))]);
}

// Waits briefly until Foundry no longer counts the portal's socket: users back to the count before
// it connected. Gives up quietly after SETTLE_MS, when players came or went meanwhile.
async function settle(table: Table, before: number): Promise<void> {
  const deadline = Date.now() + SETTLE_MS;
  while (Date.now() < deadline) {
    try {
      if ((await table.status()).users <= before) return;
    } catch {
      return;
    }
    await new Promise((r) => setTimeout(r, 50));
  }
}
