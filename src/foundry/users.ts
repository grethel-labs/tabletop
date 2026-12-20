import { createHash, hkdfSync, pbkdf2Sync, randomBytes, timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { ClassicLevel } from "classic-level";

// World users (docs/foundry-contract.md "Users"): one Foundry user per campaign member, with an id
// and a password derived from the member's uid. Nothing is stored: rotating the portal key changes
// every password, and the next sync writes them again.

export interface DesiredUser {
  uid: string;
  name: string;
  role: 4 | 1 | 0;
}

// Every synced world has these two Gamemasters. The portal signs in as its own user to change
// users while a world runs, so no person shows as online when it does.
export const ADMIN_UID = "admin";
export const PORTAL_UID = "tabletop-portal";
const ALWAYS: DesiredUser[] = [
  { uid: ADMIN_UID, name: "Admin", role: 4 },
  { uid: PORTAL_UID, name: "Portal", role: 4 },
];

const ALNUM = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";

// Foundry document ids are 16 characters [A-Za-z0-9].
export function foundryUserId(uid: string): string {
  const bytes = createHash("sha256").update(`tabletop-user:${uid}`).digest();
  return Array.from(bytes.subarray(0, 16), (b) => ALNUM[b % ALNUM.length]).join("");
}

export function foundryPassword(portalKey: string, worldId: string, uid: string): string {
  return Buffer.from(hkdfSync("sha256", portalKey, "", `world-user:${worldId}:${uid}`, 16)).toString("hex");
}

// A user document as Foundry stores it (stopped) or sends it (live: password and passwordSalt are
// empty strings there).
export interface UserDoc {
  _id: string;
  name: string;
  role: number;
  password?: string;
  passwordSalt?: string;
  flags?: { tabletop?: { uid?: unknown } } & Record<string, unknown>;
  [field: string]: unknown;
}

// One change to the world's users. password is plain text; Foundry (live) or syncStopped hashes it.
export interface UserChange {
  _id: string;
  uid: string;
  create: boolean;
  name?: string;
  role?: number;
  password?: string;
  flags?: { tabletop: { uid: string } };
}

// The uid a document was created for, if the portal created it: the flag the portal writes,
// confirmed by the derived id. Foundry's own "Gamemaster" and users made in Foundry have none.
function portalUid(doc: UserDoc): string | undefined {
  const uid = doc.flags?.tabletop?.uid;
  return typeof uid === "string" && foundryUserId(uid) === doc._id ? uid : undefined;
}

// Whether the stored hash is of this password; undefined when the document carries no hash (live).
function hasPassword(doc: UserDoc, password: string): boolean | undefined {
  if (!doc.password || !doc.passwordSalt) return undefined;
  const stored = Buffer.from(doc.password, "hex");
  const given = pbkdf2Sync(password, doc.passwordSalt, 1000, 64, "sha512");
  return stored.length === given.length && timingSafeEqual(stored, given);
}

const randomPassword = (): string => randomBytes(32).toString("hex");

// The changes that make the world's users match the desired ones. stored: the documents carry their
// hashes (a stopped world's database); then a desired user without one gets the derived password
// (live, Foundry sends no hashes, and nothing can be told). Desired users are created or
// updated with their derived passwords; a user the portal created that is removed (role 0) or no
// longer desired gets role 0 and a random password. No document is deleted, and documents the
// portal did not create are left alone. Each user gets a unique name: the display name, or
// "<display name> (<uid>)" when another user in the world has it; "Admin" and "Portal" keep theirs.
// The changes come in the order a running world takes them: blocks first, so a refused change
// never leaves a removed member in; then updates, renames ordered so each name is freed before it
// is taken; then creates.
export function planUsers(existing: UserDoc[], desired: DesiredUser[], worldId: string, portalKey: string, stored = false): UserChange[] {
  const wanted = new Map<string, DesiredUser>();
  for (const d of desired) if (d.uid !== ADMIN_UID && d.uid !== PORTAL_UID) wanted.set(d.uid, d);
  for (const d of ALWAYS) wanted.set(d.uid, d);
  const docs = new Map(existing.map((d) => [d._id, d]));

  const active = [...wanted.values()].filter((d) => d.role !== 0);
  const activeIds = new Set(active.map((d) => foundryUserId(d.uid)));
  // Names held by documents that keep their name: everyone but the active desired users.
  const fixed = new Set(existing.filter((d) => !activeIds.has(d._id)).map((d) => d.name));
  const always = new Set(ALWAYS.map((d) => d.uid));
  const reserved = new Set(ALWAYS.map((d) => d.name));
  const base = (d: DesiredUser): string => d.name.trim() || d.uid;
  const count = new Map<string, number>();
  for (const d of active) count.set(base(d), (count.get(base(d)) ?? 0) + 1);
  const nameOf = (d: DesiredUser): string => {
    const name = base(d);
    const free = always.has(d.uid) ? !fixed.has(name) : count.get(name) === 1 && !fixed.has(name) && !reserved.has(name);
    return free ? name : `${name} (${d.uid})`;
  };

  const creates: UserChange[] = [];
  const updates: UserChange[] = [];
  const blocks: UserChange[] = [];
  const taken = new Set(fixed);
  for (const d of active) {
    const _id = foundryUserId(d.uid);
    const password = foundryPassword(portalKey, worldId, d.uid);
    const name = nameOf(d);
    if (taken.has(name)) throw new Error(`user ${d.uid}: the name ${JSON.stringify(name)} is taken`);
    taken.add(name);
    const doc = docs.get(_id);
    if (!doc) {
      creates.push({ _id, uid: d.uid, create: true, name, role: d.role, password, flags: { tabletop: { uid: d.uid } } });
      continue;
    }
    const change: UserChange = { _id, uid: d.uid, create: false };
    if (doc.name !== name) change.name = name;
    if (doc.role !== d.role) change.role = d.role;
    // A blocked user's password is random; one whose hash is not of the derived password gets it,
    // and so does a stored one without a hash (a password someone cleared).
    const has = hasPassword(doc, password);
    if (doc.role === 0 || has === false || (stored && has === undefined)) change.password = password;
    if (doc.flags?.tabletop?.uid !== d.uid) change.flags = { tabletop: { uid: d.uid } };
    if (["name", "role", "password", "flags"].some((k) => k in change)) updates.push(change);
  }

  // Removed members, and users the portal created that are no longer desired.
  const removed = new Map<string, string>();
  for (const d of wanted.values()) if (d.role === 0) removed.set(foundryUserId(d.uid), d.uid);
  for (const doc of existing) {
    if (activeIds.has(doc._id)) continue;
    const uid = removed.get(doc._id) ?? portalUid(doc);
    if (uid === undefined) continue;
    // Already blocked: role 0, and (where the hash can be read) not the derived password.
    if (doc.role === 0 && hasPassword(doc, foundryPassword(portalKey, worldId, uid)) !== true) continue;
    blocks.push({ _id: doc._id, uid, create: false, role: 0, password: randomPassword() });
  }
  return [...blocks, ...orderRenames(updates, existing), ...creates];
}

// Foundry refuses a rename to a name another user still has. Renames go after the name's holder
// has moved on; in a cycle (two users swap names) one of them first moves to a passing name.
function orderRenames(updates: UserChange[], existing: UserDoc[]): UserChange[] {
  const holder = new Map(existing.map((d) => [d.name, d._id]));
  const current = new Map(existing.map((d) => [d._id, d.name]));
  const rename = (id: string, name: string): void => {
    holder.delete(current.get(id) ?? "");
    holder.set(name, id);
    current.set(id, name);
  };
  const out = updates.filter((c) => c.name === undefined);
  const pending = updates.filter((c) => c.name !== undefined);
  while (pending.length) {
    const ready = pending.findIndex((c) => (holder.get(c.name!) ?? c._id) === c._id);
    if (ready >= 0) {
      const [c] = pending.splice(ready, 1);
      rename(c._id, c.name!);
      out.push(c);
      continue;
    }
    // Every pending name is held by another pending user: they form a cycle. Move one whose name
    // another wants out of the way.
    const c = pending.find((p) => pending.some((o) => o.name === current.get(p._id)));
    if (!c) throw new Error("user names: no order of renames frees the names they need");
    const passing = `${current.get(c._id)} [${c._id}]`;
    out.push({ _id: c._id, uid: c.uid, create: false, name: passing });
    rename(c._id, passing);
  }
  return out;
}

const hashed = (password: string): { password: string; passwordSalt: string } => {
  const passwordSalt = randomBytes(32).toString("hex");
  return { password: pbkdf2Sync(password, passwordSalt, 1000, 64, "sha512").toString("hex"), passwordSalt };
};

// Makes a stopped world's data/users match the desired users. The world must not run: Foundry
// holds the database's lock while it does.
export async function syncStopped(worldDir: string, worldId: string, portalKey: string, desired: DesiredUser[]): Promise<void> {
  const manifest = JSON.parse(readFileSync(resolve(worldDir, "world.json"), "utf8"));
  const db = new ClassicLevel<string, string>(resolve(worldDir, "data/users"), { valueEncoding: "utf8" });
  try {
    const existing: UserDoc[] = [];
    for await (const [key, value] of db.iterator({ gte: "!users!", lt: "!users!\uffff" })) existing.push(JSON.parse(value));
    const docs = new Map(existing.map((d) => [d._id, d]));
    const now = Date.now();
    const batch = db.batch();
    for (const change of planUsers(existing, desired, worldId, portalKey, true)) {
      const { _id, uid, create, password, ...fields } = change;
      const old = docs.get(_id) ?? newDoc(manifest, now);
      const doc: UserDoc = { ...old, _id, ...fields, flags: { ...old.flags, ...fields.flags } };
      if (password !== undefined) Object.assign(doc, hashed(password));
      doc._stats = { ...(old._stats as object), modifiedTime: now };
      docs.set(_id, doc);
      batch.put(`!users!${_id}`, JSON.stringify(doc));
    }
    await batch.write();
  } finally {
    await db.close();
  }
}

// The fields Foundry 14 gives a new user (docs/foundry-contract.md "Users").
function newDoc(manifest: { coreVersion?: string; system?: string; systemVersion?: string }, now: number): UserDoc {
  return {
    _id: "",
    name: "",
    role: 0,
    avatar: null,
    character: null,
    color: "#4b7bec",
    pronouns: "",
    hotbar: {},
    permissions: {},
    flags: {},
    _stats: {
      coreVersion: manifest.coreVersion ?? null,
      systemId: manifest.system ?? null,
      systemVersion: manifest.systemVersion ?? null,
      createdTime: now,
      modifiedTime: now,
      lastModifiedBy: null,
      compendiumSource: null,
      duplicateSource: null,
      exportSource: null,
    },
  };
}
