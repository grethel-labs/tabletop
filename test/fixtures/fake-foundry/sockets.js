// Socket.IO on /<prefix>/socket.io, WebSocket only, signed in by the "session" cookie. Signed-in
// sockets make their user active (api/status "users"); a signed-in socket may get User documents,
// and a Gamemaster's may create and update them, with modifyDocument.
import { Server } from "socket.io";
import { createPassword } from "./auth.js";
import { hostOf, hostnameOf, parseCookies, protocolOf } from "./http.js";
import { log } from "./log.js";
import { randomId, ROLES } from "./world.js";

// Users with an open signed-in socket.
export class Activity {
  users = new Map();

  constructor(io, socketsOf) {
    this.io = io;
    this.socketsOf = socketsOf;
  }

  activate(userId) {
    if (this.users.has(userId)) return;
    const state = { active: true, lastActivityTime: Date.now(), idle: false };
    this.users.set(userId, state);
    this.io.emit("userActivity", userId, state);
  }

  deactivate(userId) {
    if (this.socketsOf(userId).length) return false;
    if (this.users.delete(userId)) this.io.emit("userActivity", userId, { active: false, idle: false });
    return true;
  }
}

export function attachSockets(game, server) {
  const io = new Server(server, {
    path: `${game.base}/socket.io`,
    transports: ["websocket"],
    pingInterval: 20_000,
    pingTimeout: 600_000,
    cookie: false,
    maxHttpBufferSize: 1e8,
    allowRequest: (req, done) => (originAllowed(game.options, req) ? done(null, true) : done("Origin not allowed", false)),
  });
  const socketsOf = (userId) => [...io.of("/").sockets.values()].filter((s) => s.userId === userId);
  game.activity = new Activity(io, socketsOf);
  io.on("connection", (socket) => activate(game, socket, socketsOf));
  return io;
}

// Without an Origin header the handshake is allowed; with one it must match protocol://Host, or
// the configured hostname, localHostname or request hostname on the configured port.
function originAllowed(options, req) {
  if (req.headers.origin === undefined) return true;
  const origin = URL.parse(req.headers.origin);
  if (!origin || !["http:", "https:"].includes(origin.protocol)) return reject(req);
  const host = hostOf(req);
  if (host && origin.origin === URL.parse(`${protocolOf(req)}://${host}`)?.origin) return true;
  const scheme = options.proxySSL ? "https" : "http";
  const port = options.proxyPort ?? options.port ?? (scheme === "https" ? 443 : 80);
  const names = [options.hostname, options.localHostname, hostnameOf(req)].filter(Boolean);
  return names.some((name) => URL.parse(`${scheme}://${name}:${port}`)?.origin === origin.origin) || reject(req);
}

function reject(req) {
  log("warn", `Rejected socket handshake from origin ${JSON.stringify(req.headers.origin)} (Host ${JSON.stringify(req.headers.host)}). `
    + "If Foundry VTT is running behind a reverse proxy, preserve the Host header or configure hostname and proxyPort.");
  return false;
}

function activate(game, socket, socketsOf) {
  const id = parseCookies(socket.handshake.headers.cookie).session;
  const session = game.sessions.sessions.get(id);
  if (!session || session.expires <= Date.now()) {
    if (session) game.sessions.sessions.delete(id);
    socket.emit("session", null);
    socket.disconnect(true);
    return;
  }
  socket.session = session;
  const { world } = game;
  if (world) {
    const user = world.users.get(session.worlds[world.id]);
    if (user && user.role !== ROLES.NONE) socket.userId = user._id;
    else delete session.worlds[world.id];
  }
  socket.emit("session", { sessionId: session.id, userId: socket.userId ?? null });
  if (!socket.userId) return;
  socket.join("world");
  game.activity.activate(socket.userId);
  socket.on("disconnect", () => game.activity.deactivate(socket.userId));
  socket.on("modifyDocument", (request, ack) => modifyDocument(game, socket, socketsOf, request, ack));
}

async function modifyDocument(game, socket, socketsOf, request, ack) {
  const user = game.world.users.get(socket.userId);
  const { type, action, operation = {} } = request ?? {};
  const response = { type, action, operation, userId: user?._id, sideEffect: false };
  try {
    if (type !== "User") throw new Error(`The fake Foundry has no "${type}" documents; it handles only User`);
    if (action === "get") response.result = getUsers(game.world, operation);
    else if (action === "create") response.result = await createUsers(game.world, user, operation);
    else if (action === "update") response.result = await updateUsers(game, user, operation, socket, socketsOf);
    else throw new Error(`The fake Foundry does not ${action} Users`);
    response.broadcast = action === "get" ? false : operation.broadcast ?? true;
  } catch (e) {
    log("error", e.message);
    response.error = { class: "ServerError", message: e.message, stack: e.stack };
    response.broadcast = false;
  }
  // Foundry removes passwords from the operation: other players never see them.
  if (Array.isArray(operation.data)) operation.data = operation.data.map(visible);
  if (Array.isArray(operation.updates)) operation.updates = operation.updates.map(visible);
  response.timestamp = Date.now();
  if (typeof ack === "function") ack(response);
  if (response.broadcast) socket.to("world").emit("modifyDocument", response);
}

const visible = (doc) => {
  if (!doc || typeof doc !== "object") return doc;
  const { password, passwordSalt, ...rest } = doc;
  return rest;
};

// An update merges objects into the stored ones, key by key, as Foundry's mergeObject does.
const isObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
function merge(target, changes) {
  const out = { ...target };
  for (const [k, v] of Object.entries(changes)) out[k] = isObject(v) && isObject(out[k]) ? merge(out[k], v) : v;
  return out;
}

// As Foundry 14.371 answers a get: whole documents whose fields equal the query's, with password and
// passwordSalt as empty strings.
function getUsers(world, { query = {} }) {
  return [...world.users.values()]
    .filter((u) => Object.entries(query).every(([k, v]) => u[k] === v))
    .map((u) => ({ ...u, password: "", passwordSalt: "" }));
}

async function createUsers(world, by, { data = [], keepId = false }) {
  const names = new Set([...world.users.values()].map((u) => u.name));
  const docs = [];
  for (const item of data) {
    const _id = keepId && item._id ? item._id : randomId();
    if (!/^[a-zA-Z0-9]{16}$/.test(_id)) throw new Error(`User validation errors:\n  _id: must be a valid 16-character alphanumeric ID`);
    if (world.users.has(_id)) throw new Error(`The _id [${_id}] already exists within the User collection`);
    if (by.role !== ROLES.GAMEMASTER) throw new Error(`User ${by.name} lacks permission to create User [${_id}]`);
    if (typeof item.name !== "string" || !item.name) throw new Error("User validation errors:\n  name: may not be undefined");
    if (names.has(item.name)) throw new Error(`User names must be unique, but the name "${item.name}" is already taken.`);
    names.add(item.name);
    docs.push(world.newUser({ ...item, _id }, by._id));
  }
  for (const doc of docs) await world.saveUser(doc);
  return docs.map(visible);
}

// A new password or role 0 ends the user's sessions and drops their sockets, except the acting one.
async function updateUsers(game, by, { updates = [] }, acting, socketsOf) {
  const { world } = game;
  const results = [];
  for (const { _id, ...changes } of updates) {
    const user = world.users.get(_id);
    // Foundry 14.371 fails this way on an unknown id.
    if (!user) throw new TypeError("Cannot read properties of undefined (reading '_id')");
    if (by.role !== ROLES.GAMEMASTER) throw new Error(`User ${by.name} lacks permission to update User [${_id}]`);
    if ("role" in changes && changes.role < ROLES.GAMEMASTER && user.role === ROLES.GAMEMASTER
      && ![...world.users.values()].some((u) => u.role === ROLES.GAMEMASTER && u._id !== _id)) {
      throw new Error("You may not demote the only Gamemaster user within the World.");
    }
    if ("name" in changes && [...world.users.values()].some((u) => u.name === changes.name && u._id !== _id)) {
      throw new Error(`User names must be unique, but the name "${changes.name}" is already taken.`);
    }
    const doc = { ...merge(user, changes), _stats: { ...user._stats, modifiedTime: Date.now(), lastModifiedBy: by._id } };
    if ("password" in changes) {
      const { hash, salt } = createPassword(String(changes.password));
      Object.assign(doc, { password: hash, passwordSalt: salt });
    }
    await world.saveUser(doc);
    if ("password" in changes || doc.role === ROLES.NONE) {
      game.sessions.deactivateUser(world.id, _id);
      for (const s of socketsOf(_id)) {
        s.emit("logOut");
        if (s !== acting) s.disconnect();
      }
    }
    results.push(visible({ _id, ...changes, _stats: doc._stats }));
  }
  return results;
}
