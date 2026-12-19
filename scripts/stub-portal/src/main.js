// A stand-in for the portal that keeps the process contract (design I1), so the image,
// the installer and the builds can be tried before the portal exists. Not product code:
// it has no sign-in, no tables and no Foundry. CI uses it only while the repository's
// package.json has no "build" script.
import { spawn } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";

const env = process.env;
const problems = [];
const admin = env.TABLETOP_ADMIN_PASSWORD ?? "";
if (admin.length < 16) problems.push("admin_password (at least 16 characters)");
const key = env.TABLETOP_PORTAL_KEY ?? "";
if (key.length < 16) problems.push("portal_key (at least 16 characters)");
const port = Number(env.TABLETOP_PORT ?? "8080");
if (!Number.isInteger(port) || port < 1 || port > 65535) problems.push("port");
if (problems.length) {
  console.error(`tabletop: invalid configuration: ${problems.join(", ")}`);
  process.exit(2);
}

const data = env.TABLETOP_DATA_DIR ?? "/data";
const cache = env.TABLETOP_CACHE_DIR ?? join(data, "cache");
mkdirSync(join(data, "portal"), { recursive: true });
mkdirSync(cache, { recursive: true });
writeFileSync(join(data, "portal", "stub.json"), JSON.stringify({ started: new Date().toISOString() }));

// Like a loaded table: a child process that ignores SIGTERM, as Foundry may.
const children = [];
if (env.TABLETOP_STUB_TABLE === "1") {
  const child = spawn(process.execPath, ["-e", "process.on('SIGTERM',()=>{});setInterval(()=>{},1000)"], {
    stdio: "ignore",
  });
  children.push(child);
  console.log(`table 1 loaded (stub pid ${child.pid})`);
}

const server = createServer((req, res) => {
  if (req.method === "GET" && req.url === "/healthz") {
    res.writeHead(200, { "content-type": "application/json" });
    res.end('{"ok":true}');
    return;
  }
  res.writeHead(404, { "content-type": "text/plain" });
  res.end("stub portal\n");
});
server.listen(port, () => console.log(`listening on :${port}`));

let stopping = false;
function stop(signal) {
  if (stopping) return;
  stopping = true;
  console.log(`${signal}: unloading every table`);
  server.close();
  for (const child of children) {
    child.kill("SIGTERM");
    setTimeout(() => child.kill("SIGKILL"), 2000).unref();
  }
  const done = () => (children.every((c) => c.exitCode !== null || c.signalCode !== null) ? process.exit(0) : null);
  for (const child of children) child.on("exit", done);
  done();
  setTimeout(() => process.exit(1), 28000).unref();
}
process.on("SIGTERM", () => stop("SIGTERM"));
process.on("SIGINT", () => stop("SIGINT"));
