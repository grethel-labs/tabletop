// Talk to a running table: player count, and a Gamemaster socket that changes users live.
import http from "node:http";
import net from "node:net";
import { io, type Socket } from "socket.io-client";
import { request, socketPath } from "./foundry.ts";
import type { SpikeUser } from "./users.ts";

export async function connectedUsers(n: number): Promise<number> {
  const res = await request({ socket: socketPath(n) }, `/play/${n}/api/status`);
  return JSON.parse(res.body).users ?? 0;
}

// A Socket.IO client over the table's Unix socket, signed in by the session cookie.
export async function connectAs(n: number, cookie: string): Promise<Socket> {
  const agent = new http.Agent();
  (agent as unknown as { createConnection: () => net.Socket }).createConnection = () => net.connect(socketPath(n));
  const socket = io("http://localhost", {
    path: `/play/${n}/socket.io`,
    transports: ["websocket"],
    upgrade: false,
    reconnection: false,
    agent: agent as never,
    extraHeaders: { cookie: `session=${cookie}`, origin: "http://localhost" },
  });
  await new Promise<void>((ok, fail) => {
    socket.once("connect", () => ok());
    socket.once("connect_error", (e) => fail(e));
  });
  return socket;
}

type Reply = { result?: { _id: string }[]; error?: { message?: string } } & Record<string, unknown>;

function modify(gm: Socket, type: string, action: string, operation: Record<string, unknown>): Promise<Reply> {
  return new Promise((ok, fail) => {
    const timer = setTimeout(() => fail(new Error(`no reply to ${type} ${action}`)), 10_000);
    gm.emit("modifyDocument", { type, action, operation: { modifiedTime: Date.now(), render: true, ...operation } }, (reply: Reply) => {
      clearTimeout(timer);
      if (reply?.error) return fail(new Error(`${type} ${action}: ${JSON.stringify(reply.error)}`));
      ok(reply);
    });
  });
}

// Foundry hashes the plain password itself when a user is created through the socket.
export async function createUserLive(gm: Socket, user: SpikeUser): Promise<string> {
  const data = { _id: user.id, name: user.name, role: user.password === null ? 0 : user.role, password: user.password ?? "" };
  const reply = await modify(gm, "User", "create", { data: [data], keepId: true, renderSheet: false });
  const id = reply.result?.[0]?._id;
  if (!id) throw new Error(`User create answered ${JSON.stringify(reply).slice(0, 300)}`);
  return id;
}

export async function setRoleLive(gm: Socket, id: string, role: number): Promise<void> {
  await modify(gm, "User", "update", { updates: [{ _id: id, role }], diff: true });
}
