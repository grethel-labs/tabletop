import { Client, InvalidCredentialsError, NoSuchObjectError, type Entry } from "ldapts";
import type { LdapConfig } from "../config.ts";
import type { Person } from "../rules.ts";

// The directory could not answer: unreachable, TLS refused, service bind rejected or a base
// missing. Callers must not read it as "no" (nobody is removed, nobody is admitted).
export class LdapUnavailable extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "LdapUnavailable";
  }
}

const TIMEOUT_MS = 5000;

// RFC 4515 escaping of a value placed in a search filter.
export function escapeFilter(value: string): string {
  return value.replace(/[\\*()\0]/g, (c) => "\\" + c.charCodeAt(0).toString(16).padStart(2, "0"));
}

const first = (v: unknown): string | undefined => {
  const one = Array.isArray(v) ? v[0] : v;
  return typeof one === "string" && one !== "" ? one : undefined;
};

function personOf(e: Entry): Person | undefined {
  const uid = first(e.uid);
  if (uid === undefined) return undefined;
  return { uid, name: first(e.displayName) ?? first(e.cn) ?? uid, admin: false };
}

function open(cfg: LdapConfig): Client {
  if (!cfg.url.toLowerCase().startsWith("ldaps://")) throw new LdapUnavailable("the directory URL must use ldaps://");
  return new Client({
    url: cfg.url,
    timeout: TIMEOUT_MS,
    connectTimeout: TIMEOUT_MS,
    tlsOptions: { ca: cfg.ca, rejectUnauthorized: true },
  });
}

async function close(c: Client): Promise<void> {
  try {
    await c.unbind();
  } catch {
    // Already closed.
  }
}

// Runs `fn` with a client bound as the service account. Every failure but a thrown
// LdapUnavailable becomes one; the message never carries a password.
async function asService<T>(cfg: LdapConfig, fn: (c: Client) => Promise<T>): Promise<T> {
  const c = open(cfg);
  try {
    await c.bind(cfg.bindDn, cfg.bindPassword);
    return await fn(c);
  } catch (e) {
    if (e instanceof LdapUnavailable) throw e;
    throw new LdapUnavailable(`the directory failed: ${e instanceof Error ? e.name : "error"}`, { cause: e });
  } finally {
    await close(c);
  }
}

async function findUser(c: Client, cfg: LdapConfig, uid: string): Promise<Entry | undefined> {
  const { searchEntries } = await c.search(cfg.userBase, {
    scope: "sub",
    filter: `(uid=${escapeFilter(uid)})`,
    attributes: ["uid", "cn", "displayName"],
    sizeLimit: 2,
  });
  return searchEntries.length === 1 ? searchEntries[0] : undefined;
}

// The group entry's `member` values are the direct members; nested groups are not followed.
// The server compares the DN, so case and spacing differences do not matter.
async function isMemberOf(c: Client, cfg: LdapConfig, group: string, dn: string): Promise<boolean> {
  const { searchEntries } = await c.search(cfg.groupBase, {
    scope: "sub",
    filter: `(&(cn=${escapeFilter(group)})(member=${escapeFilter(dn)}))`,
    attributes: ["cn"],
    sizeLimit: 1,
  });
  return searchEntries.length > 0;
}

// null: not a member, unknown, locked or a wrong password. Throws LdapUnavailable when the
// directory cannot answer.
export async function ldapSignIn(
  cfg: LdapConfig,
  group: string,
  uid: string,
  password: string,
): Promise<Person | null> {
  if (uid === "" || password === "") return null;
  const found = await asService(cfg, async (c) => {
    const entry = await findUser(c, cfg, uid);
    return entry ? { entry, member: await isMemberOf(c, cfg, group, entry.dn) } : undefined;
  });
  if (!found) return null;

  const user = open(cfg);
  try {
    await user.bind(found.entry.dn, password);
  } catch (e) {
    if (e instanceof InvalidCredentialsError) return null;
    throw new LdapUnavailable(`the directory failed: ${e instanceof Error ? e.name : "error"}`, { cause: e });
  } finally {
    await close(user);
  }
  return found.member ? (personOf(found.entry) ?? null) : null;
}

export async function ldapIsMember(cfg: LdapConfig, group: string, uid: string): Promise<boolean> {
  if (uid === "") return false;
  return asService(cfg, async (c) => {
    const entry = await findUser(c, cfg, uid);
    return entry ? isMemberOf(c, cfg, group, entry.dn) : false;
  });
}

// Direct members of the group that are people under userBase. A missing group throws: an
// empty list would read as "everybody left".
export async function ldapMembers(cfg: LdapConfig, group: string): Promise<Person[]> {
  return asService(cfg, async (c) => {
    const { searchEntries } = await c.search(cfg.groupBase, {
      scope: "sub",
      filter: `(cn=${escapeFilter(group)})`,
      attributes: ["member"],
      sizeLimit: 1,
    });
    if (searchEntries.length === 0) throw new LdapUnavailable("the group was not found");
    const raw = searchEntries[0]!.member;
    const base = cfg.userBase.toLowerCase();
    const dns = (Array.isArray(raw) ? raw : raw === undefined ? [] : [raw])
      .map(String)
      .filter((dn) => dn.toLowerCase().endsWith(base));
    const people = await Promise.all(
      dns.map(async (dn) => {
        try {
          const { searchEntries: e } = await c.search(dn, {
            scope: "base",
            attributes: ["uid", "cn", "displayName"],
          });
          return e[0] ? personOf(e[0]) : undefined;
        } catch (err) {
          if (err instanceof NoSuchObjectError) return undefined;
          throw err;
        }
      }),
    );
    const byUid = new Map<string, Person>();
    for (const p of people) if (p) byUid.set(p.uid, p);
    return [...byUid.values()];
  });
}
