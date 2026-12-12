// Spike proxy: one origin (127.0.0.1:8080) in front of the tables' Unix sockets.
// /play/<n>/... goes to table n, HTTP and WebSocket alike.
import http from "node:http";
import { createProxyServer } from "http-proxy-3";
import { socketPath } from "./lib/foundry.ts";

const ROUTE = /^\/play\/([12])(\/|$|\?)/;

export async function startProxy(): Promise<{ stop(): Promise<void> }> {
  const proxy = createProxyServer({ ws: true, xfwd: false });
  proxy.on("error", (err, _req, res) => {
    if (res instanceof http.ServerResponse && !res.headersSent) res.writeHead(502).end(String(err));
    else res?.destroy?.();
  });

  const target = (url: string | undefined) => {
    const m = ROUTE.exec(url ?? "");
    return m ? { n: Number(m[1]), socketPath: socketPath(Number(m[1])) } : null;
  };

  const server = http.createServer((req, res) => {
    const t = target(req.url);
    if (!t) return void res.writeHead(404).end();
    // Foundry sets its cookies on Path=/, so two tables on one origin would overwrite each
    // other's "session". Each table's cookies are scoped to its own prefix.
    proxy.web(req, res, { target: { socketPath: t.socketPath } as never, cookiePathRewrite: `/play/${t.n}/` });
  });
  server.on("upgrade", (req, socket, head) => {
    const t = target(req.url);
    if (!t) return void socket.destroy();
    proxy.ws(req, socket, head, { target: { socketPath: t.socketPath } as never });
  });
  // No idle timeout on proxied connections; Foundry's own ping (20 s) keeps them alive.
  server.timeout = 0;
  server.keepAliveTimeout = 75_000;

  await new Promise<void>((ok) => server.listen(8080, "127.0.0.1", ok));
  return {
    stop: () =>
      new Promise<void>((done) => {
        proxy.close();
        server.closeAllConnections();
        server.close(() => done());
      }),
  };
}
