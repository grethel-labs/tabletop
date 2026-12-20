// The gated proxy: /play/<n>/... goes to table n's Unix socket, HTTP and WebSocket upgrades alike
// (docs/foundry-contract.md "Proxy"). Only someone canPlay lets through gets there, decided per
// request against the campaign loaded on n at that moment, and again for every open WebSocket
// whenever that may have changed (recheck). Foundry's join, setup, auth and license pages and its
// admin-only create, update and quit views (R29) stay closed to players; the emergency admin
// reaches setup only. Foundry's "session" cookie goes through only to the person it was handed to.
// A browser's page request it refuses goes to the portal's home with a notice; anything else gets 403.
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import type { Socket } from "node:net";
import type { Duplex } from "node:stream";
import { createProxyServer } from "http-proxy-3";
import type { CampaignStore } from "./campaigns.ts";
import type { TableOps } from "./ports.ts";
import { canPlay, type Person } from "./rules.ts";
import { TABLE_REFUSED } from "./web/context.ts";
import { PORTAL_COOKIES, type Session } from "./web/session.ts";

export interface ProxyDeps {
  publicUrl: string;
  campaigns: Pick<CampaignStore, "get">;
  tables: Pick<TableOps, "loaded" | "table" | "playerOf">;
  // The portal session in a Cookie header.
  session(cookieHeader: string | undefined): Session | undefined;
  // Whether a genuine session still stands (its person has not left the group).
  valid(s: Session): boolean;
  // Whether the peer is one of cfg.trustedProxies.
  trusted(address: string | undefined): boolean;
  log(line: string): void;
}

const ROUTE = /^\/play\/([1-9]\d{0,3})(?=[/?]|$)/;
const BLOCKED = new Set(["join", "setup", "auth", "license", "create", "update", "quit"]);
const FORWARDED = /^(x-forwarded-.*|forwarded|x-real-ip)$/;

type Gate = { n: number; socketPath: string; url: string; s: Session } | { status: 400 | 403 | 404; text: string };

// The request target as http-proxy-3 forwards it: it rebuilds the path with WHATWG URL parsing,
// which drops a fragment, turns "\" into "/", strips tab and newlines and resolves dot segments,
// also "%2e%2e". The gate checks this string and the proxy forwards it unchanged. undefined: a
// fragment (browsers never send one) or a target WHATWG cannot read as a path.
function canonical(raw: string): string | undefined {
  if (raw.includes("#") || !raw.startsWith("/") || raw.startsWith("//")) return undefined;
  try {
    const u = new URL(raw, "http://base.invalid");
    return u.origin === "http://base.invalid" ? `${u.pathname}${u.search}` : undefined;
  } catch {
    return undefined;
  }
}

// The first path segment after the prefix as Foundry may see it: decoded (its static files are),
// without dot segments or empty ones, lower case (Express matches routes ignoring case).
// undefined: the path cannot be decoded or climbs above the prefix.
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
// request listeners server had before (the portal's pages). close() ends the upgraded connections;
// recheck() ends those whose person may no longer play at their table.
export function attachProxy(server: http.Server, deps: ProxyDeps): { close(): void; recheck(): void } {
  const proto = new URL(deps.publicUrl).protocol.replace(/:$/, "");
  const proxy = createProxyServer({ ws: true, xfwd: false });
  // Every upgraded connection, with its table and the portal session that opened it.
  const upgraded = new Map<Duplex, { n: number; s: Session }>();
  const tableOf = new WeakMap<IncomingMessage, number>();

  proxy.on("error", (err: Error & { code?: string }, req, res) => {
    deps.log(`proxy: table ${tableOf.get(req) ?? "?"}: ${err.code ?? err.name}`);
    if (res instanceof http.ServerResponse) {
      if (res.headersSent) res.destroy();
      else plain(res, 502, "The table does not answer. It may be starting or stopping; try again soon.");
    } else res?.destroy();
  });

  // Whether the session's person may play at table n now.
  const plays = (n: number, s: Session): boolean => {
    if (!deps.valid(s)) return false;
    const p: Person = { uid: s.uid, name: s.name, admin: s.admin };
    const campaignId = deps.tables.loaded(n);
    const c = campaignId === undefined ? undefined : deps.campaigns.get(campaignId);
    return canPlay(p, { n, campaignId, users: 0 }, c);
  };

  // undefined: not a /play request. A target whose raw and canonical forms do not name the same
  // table (a fragment, a climb above the prefix, "/play/1\x") is refused with 400.
  const gate = (req: IncomingMessage): Gate | undefined => {
    const raw = req.url ?? "";
    const url = canonical(raw);
    const r = ROUTE.exec(raw);
    const m = url === undefined ? null : ROUTE.exec(url);
    if (!r && !m) return undefined;
    if (!r || !m || url === undefined || r[1] !== m[1]) return refusal(400);
    const n = Number(m[1]);
    const s = deps.session(req.headers.cookie);
    if (!s || !plays(n, s)) return refusal(403);
    const segment = firstSegment(url.slice(m[0].length));
    if (segment === undefined) return refusal(400);
    if (BLOCKED.has(segment) && !(s.admin && segment === "setup")) return refusal(403);
    const table = deps.tables.table(n);
    if (!table) return refusal(404);
    tableOf.set(req, n);
    return { n, socketPath: table.socketPath, url, s };
  };

  // What Foundry gets: never x-admin-* or the portal's own cookies, and a "session" cookie only
  // if join handed it to this person for this table (a shared browser keeps another person's);
  // forwarded headers only from a trusted proxy; X-Forwarded-Proto always from the public URL.
  // Host and Origin stay.
  const clean = (req: IncomingMessage, g: { n: number; s: Session }): void => {
    const trusted = deps.trusted(req.socket.remoteAddress);
    for (const name of Object.keys(req.headers)) {
      if (name.startsWith("x-admin-") || (!trusted && FORWARDED.test(name))) delete req.headers[name];
    }
    req.headers["x-forwarded-proto"] = proto;
    const kept = (req.headers.cookie ?? "")
      .split(";")
      .filter((part) => {
        const eq = part.indexOf("=");
        const name = (eq < 0 ? part : part.slice(0, eq)).trim();
        if (PORTAL_COOKIES.includes(name)) return false;
        return name !== "session" || deps.tables.playerOf(g.n, part.slice(eq + 1).trim()) === g.s.uid;
      })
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
    if ("status" in g) {
      // A browser that asks for a page gets the portal's home and why, not a bare 403.
      if (g.status === 403 && page(req)) return void res.writeHead(303, { location: `/?notice=${TABLE_REFUSED}`, "cache-control": "no-store" }).end();
      return void plain(res, g.status, g.text);
    }
    req.url = g.url;
    clean(req, g);
    // Foundry sets its cookies on Path=/: each table's go under its own prefix, so two tables in
    // one browser keep their own "session".
    proxy.web(req, res, { target: { socketPath: g.socketPath } as never, cookiePathRewrite: `/play/${g.n}/` });
  });

  server.on("upgrade", (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    const g: Gate = gate(req) ?? { status: 404, text: "Not found." };
    if ("status" in g) return void refuseUpgrade(socket, g.status, g.text);
    req.url = g.url;
    clean(req, g);
    // No idle timeout on an upgraded connection; Foundry pings every 20 s.
    (socket as Socket).setTimeout(0);
    upgraded.set(socket, { n: g.n, s: g.s });
    socket.once("close", () => upgraded.delete(socket));
    proxy.ws(req, socket, head, { target: { socketPath: g.socketPath } as never });
  });

  return {
    close() {
      for (const socket of upgraded.keys()) socket.destroy();
      upgraded.clear();
      proxy.close();
    },
    recheck() {
      for (const [socket, { n, s }] of [...upgraded]) {
        if (plays(n, s)) continue;
        upgraded.delete(socket);
        socket.destroy();
        deps.log(`proxy: table ${n}: the connection of ${s.uid} was closed: they may no longer play there`);
      }
    },
  };
}

// A browser's request for a page: GET or HEAD that accepts HTML.
function page(req: IncomingMessage): boolean {
  return (req.method === "GET" || req.method === "HEAD") && /\btext\/html\b/i.test(req.headers.accept ?? "");
}

function plain(res: ServerResponse, status: number, text: string): void {
  res.writeHead(status, { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store", "x-content-type-options": "nosniff" });
  res.end(`${text}\n`);
}

// After an upgrade the socket is half-open capable and has no timeout: a client that never sends
// its FIN would keep it. The refusal is written, then the socket is destroyed.
function refuseUpgrade(socket: Duplex, status: number, text: string): void {
  const body = `${text}\n`;
  socket.on("error", () => socket.destroy());
  socket.end(
    `HTTP/1.1 ${status} ${http.STATUS_CODES[status]}\r\nConnection: close\r\nContent-Type: text/plain; charset=utf-8\r\n` +
      `Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`,
    () => socket.destroy(),
  );
}
