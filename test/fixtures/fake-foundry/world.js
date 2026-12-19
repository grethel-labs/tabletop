// A world launched from Data/worlds/<id>: its LevelDB collections stay open while it runs, and its
// users live in data/users under "!users!<id>", as in Foundry 14.
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { resolve } from "node:path";
import { ClassicLevel } from "classic-level";
import { createPassword } from "./auth.js";
import { log } from "./log.js";

export const COLLECTIONS = ["actors", "cards", "combats", "effects", "fog", "folders", "items", "journal", "macros",
  "messages", "playlists", "scenes", "settings", "tables", "users"];

export const ROLES = { NONE: 0, PLAYER: 1, TRUSTED: 2, ASSISTANT: 3, GAMEMASTER: 4 };

// Returns the running world, or null when it cannot be launched; the server then starts without one.
export async function launchWorld(dataDir, id, version) {
  const dir = resolve(dataDir, "worlds", id);
  let manifest;
  let system;
  try {
    manifest = JSON.parse(readFileSync(resolve(dir, "world.json"), "utf8"));
    for (const field of ["id", "title", "system", "coreVersion"]) {
      if (typeof manifest[field] !== "string" || !manifest[field]) {
        throw new Error(`World "${id}" Metadata validation failed: ${field}: may not be undefined`);
      }
    }
    if (manifest.id !== id) throw new Error(`World id "${manifest.id}" does not match its directory "${id}"`);
    system = JSON.parse(readFileSync(resolve(dataDir, "systems", manifest.system, "system.json"), "utf8"));
  } catch (e) {
    log("error", e.message);
    log("warn", `The requested World "${id}" is not available to auto-launch.`);
    return null;
  }
  const world = new World(dir, manifest, system, version);
  try {
    await world.setup();
  } catch (e) {
    log("error", `The requested World "${id}" could not be auto-launched as it encountered an error.`);
    log("error", e.stack);
    await world.close();
    return null;
  }
  return world;
}

export class World {
  users = new Map();
  #dbs = new Map();

  constructor(dir, manifest, system, version) {
    this.dir = dir;
    this.id = manifest.id;
    this.title = manifest.title;
    this.manifest = manifest;
    this.system = { id: system.id ?? manifest.system, version: system.version };
    this.version = version;
    this.started = Date.now();
  }

  async setup() {
    mkdirSync(resolve(this.dir, "data"), { recursive: true });
    for (const name of COLLECTIONS) {
      const db = new ClassicLevel(resolve(this.dir, "data", name), { valueEncoding: "utf8" });
      await db.open();
      this.#dbs.set(name, db);
    }
    for await (const [key, value] of this.#dbs.get("users").iterator()) {
      if (key.startsWith("!users!")) {
        const doc = JSON.parse(value);
        this.users.set(doc._id, doc);
      }
    }
    await this.#ensureGamemaster();
    this.manifest.lastPlayed = new Date().toString();
    this.manifest.flags ??= {};
    writeFileSync(resolve(this.dir, "world.json"), JSON.stringify(this.manifest, null, 2));
    this.started = Date.now();
    log("info", `World ${this.id} launched`);
  }

  async close() {
    for (const db of this.#dbs.values()) await db.close().catch(() => undefined);
  }

  async saveUser(doc) {
    await this.#dbs.get("users").put(`!users!${doc._id}`, JSON.stringify(doc));
    this.users.set(doc._id, doc);
  }

  // A new user document as Foundry stores it, with the plain password hashed. Flags are kept as given.
  newUser({ _id, name, role = ROLES.PLAYER, password = "", flags = {} }, by = null) {
    const { hash, salt } = createPassword(String(password));
    const now = Date.now();
    return {
      _id, name, role, password: hash, passwordSalt: salt,
      avatar: null, character: null, color: "#4b7bec", pronouns: "", hotbar: {}, permissions: {}, flags,
      _stats: { coreVersion: this.version, systemId: this.system.id, systemVersion: this.system.version, createdTime: now,
        modifiedTime: now, lastModifiedBy: by, compendiumSource: null, duplicateSource: null, exportSource: null },
    };
  }

  // Foundry makes sure a world has a Gamemaster: an empty users database gets one called "Gamemaster".
  async #ensureGamemaster() {
    const all = [...this.users.values()];
    if (all.some((u) => u.role === ROLES.GAMEMASTER)) return;
    const named = all.find((u) => u.name === "Gamemaster");
    if (named) return this.saveUser({ ...named, role: ROLES.GAMEMASTER });
    let suffix = "";
    while (all.some((u) => u.name === `Gamemaster${suffix}`)) suffix = String((parseInt(suffix) || 0) + 1);
    await this.saveUser(this.newUser({ _id: randomId(), name: `Gamemaster${suffix}`, role: ROLES.GAMEMASTER }));
  }
}

const ALNUM = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";

export function randomId() {
  return Array.from({ length: 16 }, () => ALNUM[Math.floor(Math.random() * ALNUM.length)]).join("");
}
