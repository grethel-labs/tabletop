// The HTTP side of a table, in the order Foundry's Express app runs it: trailing-slash redirect,
// the route prefix, the entry page, blocked files, static files from Data, the session, the
// same-origin check for POSTs, then the views the portal uses.
import { createReadStream, readFileSync, statSync } from "node:fs";
import { extname, resolve, sep } from "node:path";
import { testPassword } from "./auth.js";
import { escape, hostOf, json, page, protocolOf, readBody, redirect, send } from "./http.js";
import { log } from "./log.js";
import { ROLES } from "./world.js";

const BLOCKED = [/^(.*)\.db$/i, /^signature\.json$/i, /^([0-9]{6})\.ldb$/i, /^([0-9]{6})\.log$/i, /^MANIFEST-([0-9]{6})$/i,
  /^CURRENT$/i, /^LOCK$/i, /^LOG$/i, /^LOG\.old$/i];
const TYPES = { ".json": "application/json; charset=utf-8", ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8", ".png": "image/png",
  ".webp": "image/webp", ".svg": "image/svg+xml", ".txt": "text/plain; charset=utf-8" };

export function handler(game) {
  return (req, res) => {
    route(game, req, res).catch((e) => {
      log("error", e.stack);
      if (!res.headersSent) send(res, 500, page("Error", "Internal Server Error"));
    });
  };
}

async function route(game, req, res) {
  const url = new URL(req.url, "http://fake");
  const path = url.pathname;
  const get = req.method === "GET" || req.method === "HEAD";

  if (get && path.length > 1 && path.endsWith("/")) {
    const target = path.slice(0, -1).replace(/^[\\/]+/, "/") + url.search;
    if (/^\/[^/\\]/.test(target)) return redirect(res, target);
  }
  if (path !== game.base && !path.startsWith(`${game.base}/`)) return notFound(req, res, path);
  const sub = path.slice(game.base.length) || "/";
  if (get && sub === "/") return home(game, res);

  let decoded;
  try {
    decoded = decodeURIComponent(sub);
  } catch {
    return send(res, 400, "400 Bad Request", null);
  }
  const base = decoded.split("/").at(-1);
  if (BLOCKED.some((p) => p.test(base))) return send(res, 403, "403 Forbidden", null);
  res.setHeader("cache-control", req.method === "GET" ? "no-cache" : "no-store");
  if (get && serveData(game, decoded, req, res)) return;

  const session = game.sessions.getOrCreate(req, res);
  req.user = game.world ? session.worlds[game.world.id] || null : undefined;
  res.setHeader("access-control-allow-origin", "*");
  res.setHeader("access-control-allow-headers", "Origin, X-Requested-With, Content-Type, Accept");
  res.setHeader("x-frame-options", "DENY");
  if (req.method === "POST" && !sameOrigin(req)) return json(res, 400, { error: "The request could not be processed." });

  req.body = req.method === "POST" ? await readBody(req) : {};
  req.originalUrl = req.url;
  // Tests read these lines from the table's log: POST, path and field names, never values.
  if (req.method === "POST") log("info", `fake-request POST ${sub} fields=${Object.keys(req.body ?? {}).sort().join(",")}`);
  const view = `${req.method === "HEAD" ? "GET" : req.method} ${sub}`;
  switch (view) {
    case "GET /api/status": return status(game, res);
    case "GET /join": return joinPage(game, req, res);
    case "POST /join": return joinPost(game, req, res);
    case "GET /game": return gamePage(game, req, res);
    case "GET /license": return licensePage(game, req, res);
    case "POST /license": return licensePost(game, req, res);
    case "GET /setup": return setupPage(game, req, res);
    case "POST /setup": return setupPost(game, req, res);
    case "GET /auth": return authPage(game, req, res);
    case "POST /auth": return authPost(game, req, res);
    case "GET /license.html": return licenseHtml(game, res);
  }
  return notFound(req, res, path);
}

// Express's final handler.
function notFound(req, res, path) {
  res.setHeader("content-security-policy", "default-src 'none'");
  res.setHeader("x-content-type-options", "nosniff");
  send(res, 404, `<!DOCTYPE html>\n<html lang="en">\n<head>\n<meta charset="utf-8">\n<title>Error</title>\n</head>\n<body>\n<pre>Cannot ${req.method} ${escape(path)}</pre>\n</body>\n</html>\n`);
}

function home(game, res) {
  if (game.license.needsSignature) return redirect(res, `${game.base}/license`);
  return redirect(res, `${game.base}/${game.world ? "join" : "setup"}`);
}

// Sec-Fetch-Site must be same-origin when sent; otherwise Origin must equal protocol://Host.
function sameOrigin(req) {
  const site = req.headers["sec-fetch-site"];
  if (site) return site === "same-origin";
  const origin = URL.parse(req.headers.origin ?? "")?.origin;
  const host = hostOf(req);
  const own = host && URL.parse(`${protocolOf(req)}://${host}`)?.origin;
  return !!origin && origin === own;
}

// express.static over Data: follows links, skips dot segments and directories.
function serveData(game, decoded, req, res) {
  const parts = decoded.split("/").filter(Boolean);
  if (!parts.length || parts.some((p) => p.startsWith("."))) return false;
  const file = resolve(game.paths.data, ...parts);
  if (!file.startsWith(game.paths.data + sep)) return false;
  let stat;
  try {
    stat = statSync(file);
  } catch {
    return false;
  }
  if (!stat.isFile()) return false;
  const ext = extname(file).toLowerCase();
  if (ext === ".html" || ext === ".xml") {
    res.setHeader("content-type", "text/plain; charset=utf-8");
    res.setHeader("x-content-type-options", "nosniff");
    res.setHeader("content-security-policy", "sandbox; default-src 'none'");
  } else {
    res.setHeader("content-type", TYPES[ext] ?? "application/octet-stream");
  }
  res.setHeader("content-length", stat.size);
  if (req.method === "HEAD") res.end();
  else createReadStream(file).pipe(res);
  return true;
}

function status(game, res) {
  const { world } = game;
  const reply = { active: false, version: game.version };
  if (world) {
    Object.assign(reply, { active: true, world: world.id, system: world.system.id, systemVersion: world.system.version,
      users: game.activity.users.size, uptime: Date.now() - world.started });
  }
  json(res, 200, reply);
}

const noWorld = (res) =>
  send(res, 200, page("No Active Game", "<p>There is currently no active game session. Please wait for the host to configure the world and then refresh this page.</p>"));

const wrongDestination = (req) => {
  const dest = req.headers["sec-fetch-dest"];
  return dest && !["document", "empty"].includes(dest);
};

// Signs the session out of the running world; the user stays counted while a socket is open.
function logoutWorld(game, req, res) {
  const session = game.sessions.get(req, res);
  if (!game.world || !session) return;
  const userId = session.worlds[game.world.id];
  delete session.worlds[game.world.id];
  if (userId && game.world.users.has(userId)) game.activity.deactivate(userId);
}

function joinPage(game, req, res) {
  if (wrongDestination(req)) return send(res, 403, "This route does not accept this type of request");
  if (!game.world) return noWorld(res);
  logoutWorld(game, req, res);
  send(res, 200, page(game.world.title, `<h1>${game.world.title}</h1><form method="post"></form>`));
}

async function joinPost(game, req, res) {
  if (!game.world) return noWorld(res);
  if (req.body.action !== "join") return json(res, 200, {});
  logoutWorld(game, req, res);
  const { world, sessions } = game;
  let session = sessions.getOrCreate(req, res);
  const { userId, password } = req.body;
  const user = world.users.get(userId);
  if (!user) {
    log("warn", `User authentication failed: no user with ID of ${userId}`);
    return send(res, 401, "JOIN.ErrorUserDoesNotExist");
  }
  if (user.role === ROLES.NONE) {
    log("warn", `User authentication failed for user ${user.name}: banned`);
    return send(res, 401, "JOIN.ErrorBanned");
  }
  const device = sessions.deviceKey(req, user._id, user.password);
  const wait = sessions.retryAfter(device);
  if (wait) {
    res.setHeader("retry-after", String(wait));
    return send(res, 429, "JOIN.ErrorTooManyAttempts");
  }
  let ok;
  try {
    ok = testPassword(password, user.password, user.passwordSalt);
  } catch {
    ok = false;
  }
  if (!ok) {
    sessions.failed(device);
    log("warn", `User authentication failed for user ${user.name}: invalid password`);
    return send(res, 401, "JOIN.ErrorInvalidPassword");
  }
  sessions.succeeded(device);
  session = sessions.rotate(req, res);
  sessions.setDevice(res, user._id, user.password);
  session.worlds[world.id] = user._id;
  log("info", `User authentication successful for user ${user.name}`);
  const back = session.gameRedirect?.world === world.id ? session.gameRedirect.path : `${game.base}/game`;
  delete session.gameRedirect;
  json(res, 200, { request: "join", status: "success", message: "JOIN.LoginSuccess", redirect: back });
}

function gamePage(game, req, res) {
  if (wrongDestination(req)) return send(res, 401, "This route does not accept this type of request");
  if (!game.world) return noWorld(res);
  const session = game.sessions.getOrCreate(req, res);
  if (!req.user || !game.world.users.has(req.user)) {
    session.gameRedirect = { world: game.world.id, path: req.originalUrl };
    return redirect(res, `${game.base}/join`);
  }
  send(res, 200, page(game.world.title, `<div id="game" data-user="${req.user}"></div>`));
}

// Setup is open without an administrator password (Config/admin.txt, read at start); with one, a
// session that is not admin is sent to /auth.
function setupPage(game, req, res) {
  if (wrongDestination(req)) return send(res, 403, "This route does not accept this type of request");
  if (game.license.needsSignature) return redirect(res, `${game.base}/license`);
  if (game.world) return redirect(res, `${game.base}/${req.user ? "game" : "join"}`);
  if (!game.sessions.authenticateAdmin(req, res, game.admin)) return redirect(res, `${game.base}/auth`);
  send(res, 200, page("Foundry Virtual Tabletop", "<h1>Setup</h1>"));
}

// Setup actions need the administrator password in the body (or an admin session). Of the actions the
// fake knows only "adminPassword", which checks a password.
function setupPost(game, req, res) {
  if (game.license.needsSignature) return json(res, 400, { error: "The software license must be signed before this request can be processed." });
  if (game.world) return json(res, 400, { error: "This request cannot be processed while a World is active." });
  if (!game.sessions.authenticateAdmin(req, res, game.admin, { strict: true })) {
    return json(res, 401, { error: "You lack server administrator permission to submit this request." });
  }
  if (req.body.action !== "adminPassword") return json(res, 200, { error: `Unsupported setup configuration action ${req.body.action} provided` });
  let result = false;
  try {
    result = !!game.admin.hash && testPassword(req.body.adminPassword, game.admin.hash, game.admin.salt);
  } catch {}
  json(res, 200, { result });
}

function authPage(game, req, res, status = 200) {
  if (wrongDestination(req)) return send(res, 403, "This route does not accept this type of request");
  if (game.license.needsSignature) return redirect(res, `${game.base}/license`);
  if (game.world) return redirect(res, `${game.base}/join`);
  send(res, status, page("Foundry Virtual Tabletop", `<form method="post"><input name="adminPassword" type="password"></form>`));
}

// The admin sign-in form: to setup on success, else the form again with 401.
function authPost(game, req, res) {
  if (!game.world && game.sessions.authenticateAdmin(req, res, game.admin, { strict: true })) return redirect(res, `${game.base}/setup`);
  authPage(game, req, res, res.statusCode);
}

function licenseView(game, res, step) {
  const form = step === "eula"
    ? `<iframe src="${game.base}/license.html"></iframe><form method="post"><button name="agree">Agree</button><button name="decline">Decline</button></form>`
    : `<form method="post"><input name="licenseKey"><button>Submit</button></form>`;
  send(res, 200, page("Foundry Virtual Tabletop", form));
}

function licensePage(game, req, res) {
  if (wrongDestination(req)) return send(res, 401, "This route does not accept this type of request");
  if (!game.license.needsSignature) return redirect(res, "/");
  licenseView(game, res, game.license.license ? "eula" : "key");
}

function licensePost(game, req, res) {
  const { license } = game;
  if (!license.needsSignature) return redirect(res, "/");
  let step = license.license ? "eula" : "key";
  if (step === "key") {
    try {
      license.applyLicense(req.body.licenseKey);
      step = "eula";
    } catch (e) {
      log("warn", e.message);
    }
  } else {
    if ("decline" in req.body) {
      license.applyLicense(null);
      process.exit();
    }
    license.sign();
    return redirect(res, `${game.base}/setup`);
  }
  licenseView(game, res, step);
}

// Express sendFile refuses a path with a dot segment: the EULA dialog then gets a 404.
function licenseHtml(game, res) {
  if (game.root.split(sep).some((p) => p.length > 1 && p.startsWith("."))) return send(res, 404, page("Error", "Not Found"));
  send(res, 200, readFileSync(resolve(game.root, "license.html"), "utf8"));
}
