// World users written straight into a stopped world's LevelDB, and a server-side join.
import { ClassicLevel } from "classic-level";
import { createHash, pbkdf2Sync, randomBytes } from "node:crypto";
import { resolve } from "node:path";
import { request, socketPath } from "./foundry.ts";

export interface SpikeUser {
  id: string;
  name: string;
  role: 1 | 4;
  password: string | null; // null = blocked
}

const ALNUM = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";

// Foundry document ids are 16 alphanumeric characters; derive a stable one from a name.
export function userId(name: string): string {
  const bytes = createHash("sha256").update(`tabletop-user:${name}`).digest();
  return Array.from(bytes.subarray(0, 16), (b) => ALNUM[b % ALNUM.length]).join("");
}

// Foundry 14: pbkdf2(password, salt, 1000, 64, "sha512") as hex; salt is 64 hex characters.
function hashed(password: string): { password: string; passwordSalt: string } {
  const passwordSalt = randomBytes(32).toString("hex");
  return { password: pbkdf2Sync(password, passwordSalt, 1000, 64, "sha512").toString("hex"), passwordSalt };
}

export async function writeUsers(worldDir: string, users: SpikeUser[]): Promise<void> {
  const db = new ClassicLevel<string, string>(resolve(worldDir, "data/users"), { valueEncoding: "utf8" });
  try {
    const now = Date.now();
    for (const u of users) {
      const key = `!users!${u.id}`;
      const old = await db.get(key).catch(() => undefined);
      const base = old ? JSON.parse(old) : {
        avatar: null, character: null, color: "#4b7bec", pronouns: "", hotbar: {}, permissions: {}, flags: {},
        _stats: { coreVersion: "14.371", systemId: "dnd5e", systemVersion: "6.1.2", createdTime: now,
          modifiedTime: now, lastModifiedBy: null, compendiumSource: null, duplicateSource: null, exportSource: null },
      };
      // A blocked user gets role 0 (no access) and a random password nobody knows.
      const secret = u.password ?? randomBytes(32).toString("hex");
      const doc = { ...base, _id: u.id, name: u.name, role: u.password === null ? 0 : u.role, ...hashed(secret) };
      doc._stats = { ...doc._stats, modifiedTime: now };
      await db.put(key, JSON.stringify(doc));
    }
  } finally {
    await db.close();
  }
}

// The stored user documents of a stopped world, as Foundry wrote them.
export async function readUsers(worldDir: string): Promise<Record<string, any>[]> {
  const db = new ClassicLevel<string, string>(resolve(worldDir, "data/users"), { valueEncoding: "utf8" });
  try {
    const users: Record<string, any>[] = [];
    for await (const value of db.values()) users.push(JSON.parse(value));
    return users;
  } finally {
    await db.close();
  }
}

export async function join(n: number, id: string, password: string): Promise<{ ok: boolean; cookie?: string; status: number }> {
  const body = new URLSearchParams({ action: "join", userId: id, password }).toString();
  const res = await request({ socket: socketPath(n) }, `/play/${n}/join`, {
    method: "POST",
    // Foundry refuses a POST unless Sec-Fetch-Site is same-origin or Origin matches protocol://host.
    headers: {
      origin: "http://localhost",
      "content-type": "application/x-www-form-urlencoded",
      "content-length": String(Buffer.byteLength(body)),
    },
    body,
  });
  const setCookie = ([] as string[]).concat(res.headers["set-cookie"] ?? []);
  // A join sets "session" twice: a fresh session, then the rotated one. The last one counts.
  const session = setCookie.map((c) => /^session=([^;]+)/.exec(c)?.[1]).filter(Boolean).at(-1);
  let reply: { status?: string } = {};
  try {
    reply = JSON.parse(res.body);
  } catch {}
  const ok = res.status === 200 && reply.status === "success";
  return { ok, status: res.status, cookie: ok ? session : undefined };
}
