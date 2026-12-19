// The gated proxy: /play/<n>/... goes to table n's Unix socket, HTTP and WebSocket upgrades alike
// (docs/foundry-contract.md "Proxy"). Only someone canPlay lets through gets there, decided per
// request against the campaign loaded on n at that moment. Foundry's join, setup, auth and license
// pages stay closed to players; the emergency admin reaches setup only.
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import type { Socket } from "node:net";
import type { Duplex } from "node:stream";
import { createProxyServer } from "http-proxy-3";
import type { CampaignStore } from "./campaigns.ts";
import type { TableOps } from "./ports.ts";
import { canPlay, type Person } from "./rules.ts";
import { PORTAL_COOKIES, type Session } from "./web/session.ts";

export interface ProxyDeps {
  publicUrl: string;
  campaigns: Pick<CampaignStore, "get">;
  tables: Pick<TableOps, "loaded" | "table">;
  // The portal session in a Cookie header.
  session(cookieHeader: string | undefined): Session | undefined;
  // Whether the peer is one of cfg.trustedProxies.
  trusted(address: string | undefined): boolean;
  log(line: string): void;
}

const ROUTE = /^\/play\/([1-9]\d{0,3})(?=[/?]|$)/;
const BLOCKED = new Set(["join", "setup", "auth", "license"]);
const FORWARDED = /^(x-forwarded-.*|forwarded|x-real-ip)$/;

type Gate = { n: number; socketPath: string } | { status: 400 | 403 | 404; text: string };

// The first path segment after the prefix as Foundry's router may see it: decoded, without dot
// segments or empty ones, lower case (Express matches routes ignoring case). undefined: the path
// cannot be decoded or climbs above the prefix.
function firstSegment(rest: string): string | undefined {
  let path: string;
  try {
    path = decodeURIComponent(rest.split("?")[0]!);
  } catch {
    return undefined;
  }
  const parts: string[] = [];
  for (const part of path.replaceAll("\\", "/").split("/")) {
    if (part === "" || part === ".") continue;
    if (part === "..") {
      if (parts.pop() === undefined) return undefined;
    } else parts.push(part);
  }
  return (parts[0] ?? "").toLowerCase();
}

function refusal(status: 403 | 404 | 400): Gate {
  const text = { 400: "Bad request.", 403: "Not allowed. Join this table from the portal.", 404: "There is no such table." }[status];
  return { status, text };
}

// Handles /play/<n>/... HTTP requests and upgrades on server; every other request goes on to the
// request listeners server had before (the portal's pages). close() ends the upgraded connections.
export function attachProxy(server: http.Server, deps: ProxyDeps): { close(): void } {
  const proto = new URL(deps.publicUrl).protocol.replace(/:$/, "");
  const proxy = createProxyServer({ ws: true, xfwd: false });
  const upgraded = new Set<Duplex>();
  const tableOf = new WeakMap<IncomingMessage, number>();

  proxy.on("error", (err: Error & { code?: string }, req, res) => {
    deps.log(`proxy: table ${tableOf.get(req) ?? "?"}: ${err.code ?? err.name}`);
    if (res instanceof http.ServerResponse) {
      if (res.headersSent) res.destroy();
      else plain(res, 502, "The table does not answer. It may be starting or stopping; try again soon.");
    } else res?.destroy();
  });

  const gate = (req: IncomingMessage): Gate | undefined => {
    const m = ROUTE.exec(req.url ?? "");
    if (!m) return undefined;
    const n = Number(m[1]);
    const s = deps.session(req.headers.cookie);
    if (!s) return refusal(403);
    const p: Person = { uid: s.uid, name: s.name, admin: s.admin };
    const campaignId = deps.tables.loaded(n);
    const c = campaignId === undefined ? undefined : deps.campaigns.get(campaignId);
    if (!canPlay(p, { n, campaignId, users: 0 }, c)) return refusal(403);
    const segment = firstSegment((req.url ?? "").slice(m[0].length));
    if (segment === undefined) return refusal(400);
    if (BLOCKED.has(segment) && !(p.admin && segment === "setup")) return refusal(403);
    const table = deps.tables.table(n);
    if (!table) return refusal(404);
    tableOf.set(req, n);
    return { n, socketPath: table.socketPath };
  };

  // What Foundry gets: never x-admin-* or the portal's own cookies; forwarded headers only from
  // a trusted proxy; X-Forwarded-Proto always from the public URL. Host and Origin stay.
  const clean = (req: IncomingMessage): void => {
    const trusted = deps.trusted(req.socket.remoteAddress);
    for (const name of Object.keys(req.headers)) {
      if (name.startsWith("x-admin-") || (!trusted && FORWARDED.test(name))) delete req.headers[name];
    }
    req.headers["x-forwarded-proto"] = proto;
    const kept = (req.headers.cookie ?? "")
      .split(";")
      .filter((part) => !PORTAL_COOKIES.includes(part.split("=")[0]!.trim()))
      .join(";")
      .trim();
    if (kept) req.headers.cookie = kept;
    else delete req.headers.cookie;
  };

  const pages = server.listeners("request") as ((req: IncomingMessage, res: ServerResponse) => void)[];
  server.removeAllListeners("request");
  server.on("request", (req: IncomingMessage, res: ServerResponse) => {
    const g = gate(req);
    if (!g) {
      for (const listener of pages) listener.call(server, req, res);
      return;
    }
    if ("status" in g) return void plain(res, g.status, g.text);
    clean(req);
    // Foundry sets its cookies on Path=/: each table's go under its own prefix, so two tables in
    // one browser keep their own "session".
    proxy.web(req, res, { target: { socketPath: g.socketPath } as never, cookiePathRewrite: `/play/${g.n}/` });
  });

  server.on("upgrade", (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    const g: Gate = gate(req) ?? { status: 404, text: "Not found." };
    if ("status" in g) return void refuseUpgrade(socket, g.status, g.text);
    clean(req);
    // No idle timeout on an upgraded connection; Foundry pings every 20 s.
    (socket as Socket).setTimeout(0);
    upgraded.add(socket);
    socket.once("close", () => upgraded.delete(socket));
    proxy.ws(req, socket, head, { target: { socketPath: g.socketPath } as never });
  });

  return {
    close() {
      for (const socket of upgraded) socket.destroy();
      upgraded.clear();
      proxy.close();
    },
  };
}

function plain(res: ServerResponse, status: number, text: string): void {
  res.writeHead(status, { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store", "x-content-type-options": "nosniff" });
  res.end(`${text}\n`);
}

function refuseUpgrade(socket: Duplex, status: number, text: string): void {
  const body = `${text}\n`;
  socket.end(
    `HTTP/1.1 ${status} ${http.STATUS_CODES[status]}\r\nConnection: close\r\nContent-Type: text/plain; charset=utf-8\r\n` +
      `Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`,
  );
}
