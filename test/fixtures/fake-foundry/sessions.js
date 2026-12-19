// Client sessions in memory, as Foundry keeps them: a "session" cookie for every visitor, rotated on
// a successful join; and failed joins limited per user and device.
import { createHmac, timingSafeEqual } from "node:crypto";
import { randomString, testPassword } from "./auth.js";
import { clearCookie, ipOf, parseCookies, setCookie } from "./http.js";
import { log } from "./log.js";

const DAY = 86_400_000;
const DEVICE_LIFE = 2_592_000_000;
const FAILURE_WINDOW = 300_000;
const MAX_FAILURES = 10;

export class Sessions {
  sessions = new Map();
  #failures = new Map();

  constructor(options) {
    this.options = options;
  }

  assign(res, session) {
    setCookie(res, "session", session.id, {
      sameSite: this.options.externalAdminAuth ? "lax" : "strict",
      secure: !!this.options.proxySSL,
      httpOnly: true,
      maxAge: DAY,
    });
  }

  get(req, res) {
    const id = parseCookies(req.headers.cookie).session;
    if (!id) return null;
    const session = this.sessions.get(id);
    if (!session) return null;
    if (Date.now() > session.expires) {
      this.sessions.delete(id);
      clearCookie(res, "session");
      return null;
    }
    return session;
  }

  getOrCreate(req, res) {
    if (req.session) return req.session;
    let session = this.get(req, res);
    if (!session) {
      session = { id: randomString(24), admin: false, expires: Date.now() + DAY, worlds: {}, messages: [] };
      this.sessions.set(session.id, session);
      this.assign(res, session);
    }
    return (req.session = session);
  }

  // A join replaces the session with a copy under a new id, and sets the cookie again.
  rotate(req, res) {
    const old = this.getOrCreate(req, res);
    this.sessions.delete(old.id);
    const session = { ...old, id: randomString(24), messages: [...old.messages], worlds: { ...old.worlds } };
    this.sessions.set(session.id, session);
    this.assign(res, session);
    return (req.session = session);
  }

  // Foundry's authenticateAdmin: an admin session passes, and so does every request while there is no
  // administrator password. With strict, the body's adminPassword is checked against admin.txt's hash
  // and options.passwordSalt: success rotates the session and makes it admin, failure answers 401.
  // The fake does not limit failed admin attempts.
  authenticateAdmin(req, res, admin, { strict = false } = {}) {
    let session = this.getOrCreate(req, res);
    if (session.admin || !admin.hash) return true;
    let ok = false;
    if (strict) {
      try {
        ok = testPassword(req.body?.adminPassword ?? "", admin.hash, admin.salt);
      } catch {
        ok = false;
      }
      if (ok) {
        session = this.rotate(req, res);
        log("info", `Administrator authentication successful for session ${session.id.slice(0, 8)}`);
      } else {
        res.statusCode = 401;
        log("warn", "Administrator authentication failed: invalid credentials");
      }
    }
    session.admin = ok;
    return ok;
  }

  // Ends every session in which the user is signed in to the world.
  deactivateUser(worldId, userId) {
    for (const [id, session] of this.sessions) if (session.worlds[worldId] === userId) this.sessions.delete(id);
  }

  // The rate limit key: a valid device cookie, else "<ip>:<userId>".
  deviceKey(req, userId, secret) {
    const value = parseCookies(req.headers.cookie)[`device-${userId}`];
    const [expires, mac = ""] = value?.split(".") ?? [];
    if (Number(expires) > Date.now()) {
      const want = createHmac("sha256", secret).update(`${userId}.${expires}`).digest();
      const got = Buffer.from(mac, "hex");
      if (got.length === want.length && timingSafeEqual(got, want)) return value;
    }
    return `${ipOf(req)}:${userId}`;
  }

  setDevice(res, userId, secret) {
    const expires = Date.now() + DEVICE_LIFE;
    const mac = createHmac("sha256", secret).update(`${userId}.${expires}`).digest("hex");
    setCookie(res, `device-${userId}`, `${expires}.${mac}`, { sameSite: "strict", httpOnly: true, maxAge: DEVICE_LIFE });
  }

  // Seconds to wait, or 0.
  retryAfter(key) {
    const entry = this.#failures.get(key);
    if (!entry) return 0;
    const left = entry.until - Date.now();
    if (left <= 0) {
      this.#failures.delete(key);
      return 0;
    }
    return entry.count >= MAX_FAILURES ? Math.ceil(left / 1000) : 0;
  }

  failed(key) {
    const now = Date.now();
    for (const [k, entry] of this.#failures) if (entry.until <= now) this.#failures.delete(k);
    const entry = this.#failures.get(key) ?? { count: 0 };
    entry.count++;
    entry.until = now + FAILURE_WINDOW;
    this.#failures.set(key, entry);
  }

  succeeded(key) {
    this.#failures.delete(key);
  }
}
