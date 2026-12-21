import {
  Client,
  ConstraintViolationError,
  InappropriateAuthError,
  InsufficientAccessError,
  InvalidCredentialsError,
  NoSuchObjectError,
  UnwillingToPerformError,
  type Entry,
} from "ldapts";
import type { LdapConfig } from "../config.ts";
import type { Person } from "../rules.ts";
import { isReservedUid } from "./admin.ts";

// The directory could not answer: unreachable, TLS refused, service bind rejected or a base
// missing. Callers must not read it as "no" (nobody is removed, nobody is admitted).
export class LdapUnavailable extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "LdapUnavailable";
  }
}

// A group that does not exist (ldapMembers). Still an LdapUnavailable: the players' group fails
// closed; an admin group that is missing counts as empty (docs/design-admins.md).
export class GroupNotFound extends LdapUnavailable {
  constructor(readonly group: string) {
    super("the group was not found");
    this.name = "GroupNotFound";
  }
}

// Who is let in: direct members of `group` or of one of `adminGroups`; admins: direct members
// of one of `adminGroups`.
export interface Access {
  group: string;
  adminGroups: readonly string[];
}

const TIMEOUT_MS = 5000;

// A failed bind as the person that means "this person may not sign in": a wrong password, or
// FreeIPA's lock (53 "Account inactivated") and lockout (19 "Too many failed logins"). Anything
// else (connection, TLS, timeout, busy, unavailable) is the directory failing, not a refusal.
export function isUserRefusal(e: unknown): boolean {
  return (
    e instanceof InvalidCredentialsError ||
    e instanceof UnwillingToPerformError ||
    e instanceof ConstraintViolationError ||
    e instanceof InappropriateAuthError ||
    e instanceof InsufficientAccessError
  );
}

// RFC 4515 escaping of a value placed in a search filter.
export function escapeFilter(value: string): string {
  return value.replace(/[\\*()\0]/g, (c) => "\\" + c.charCodeAt(0).toString(16).padStart(2, "0"));
}

// RFC 4514 escaping of a value used as an RDN value.
function escapeRdn(value: string): string {
  return value
    .replace(/[\\,+"<>;=]/g, (c) => "\\" + c)
    .replace(/^[ #]/, (c) => "\\" + c)
    .replace(/ $/, "\\ ")
    .replace(/\0/g, "\\00");
}

// Splits a DN into normalized RDNs: attribute names lower-cased, spaces around `,` `=` and
// `+` dropped, values compared case-insensitively. Escapes are kept as written.
function parseDn(dn: string): string[] {
  const rdns: string[] = [];
  let cur = "";
  for (let i = 0; i < dn.length; i++) {
    const ch = dn[i]!;
    if (ch === "\\" && i + 1 < dn.length) {
      cur += ch + dn[++i];
    } else if (ch === ",") {
      rdns.push(cur);
      cur = "";
    } else {
      cur += ch;
    }
  }
  rdns.push(cur);
  return rdns.map((r) =>
    r
      .split("+")
      .map((ava) => {
        const eq = ava.indexOf("=");
        return eq < 0 ? ava.trim().toLowerCase() : `${ava.slice(0, eq).trim().toLowerCase()}=${ava.slice(eq + 1).trim().toLowerCase()}`;
      })
      .join("+"),
  );
}

// Whether `dn` lies below `base`, compared RDN by RDN.
function isUnder(dn: string, base: string): boolean {
  const d = parseDn(dn);
  const b = parseDn(base);
  return d.length > b.length && b.every((r, i) => d[d.length - b.length + i] === r);
}

const first = (v: unknown): string | undefined => {
  const one = Array.isArray(v) ? v[0] : v;
  return typeof one === "string" && one !== "" ? one : undefined;
};

function personOf(e: Entry): Person | undefined {
  const uid = first(e.uid);
  if (uid === undefined || isReservedUid(uid)) return undefined;
  return { uid, name: first(e.cn) ?? uid, admin: false };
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
    attributes: ["uid", "cn"],
    sizeLimit: 2,
  });
  return searchEntries.length === 1 ? searchEntries[0] : undefined;
}

const groupDn = (cfg: LdapConfig, group: string): string => `cn=${escapeRdn(group)},${cfg.groupBase}`;

// Reads the group at its exact DN (`cn=<group>,<groupBase>`); the entry's `member` values are
// the direct members, nested groups are not followed. undefined: no such group.
async function readGroup(c: Client, cfg: LdapConfig, group: string): Promise<Entry | undefined> {
  try {
    const { searchEntries } = await c.search(groupDn(cfg, group), { scope: "base", attributes: ["cn", "member"] });
    return searchEntries[0];
  } catch (e) {
    if (e instanceof NoSuchObjectError) return undefined;
    throw e;
  }
}

// Membership is decided by the server comparing DNs, so case and spacing do not matter.
// A group that does not exist refuses everybody; the log line tells it from a plain "no".
async function isMemberOf(c: Client, cfg: LdapConfig, group: string, dn: string, admin = false): Promise<boolean> {
  try {
    const { searchEntries } = await c.search(groupDn(cfg, group), {
      scope: "base",
      filter: `(member=${escapeFilter(dn)})`,
      attributes: ["cn"],
    });
    return searchEntries.length > 0;
  } catch (e) {
    if (!(e instanceof NoSuchObjectError)) throw e;
    console.warn(admin ? `ldap: the admin group ${group} was not found; it counts as empty` : "ldap: the sign-in group was not found, refusing everybody");
    return false;
  }
}

// Whether the person at dn is a direct member of the players' group, and of any admin group.
async function accessOf(c: Client, cfg: LdapConfig, access: Access, dn: string): Promise<{ member: boolean; admin: boolean }> {
  const member = await isMemberOf(c, cfg, access.group, dn);
  let admin = false;
  for (const g of access.adminGroups) {
    if (await isMemberOf(c, cfg, g, dn, true)) {
      admin = true;
      break;
    }
  }
  return { member, admin };
}

// null: in neither group, unknown, locked, reserved or a wrong password. A direct member of an
// admin group is an admin. Throws LdapUnavailable when the directory cannot answer.
export async function ldapSignIn(
  cfg: LdapConfig,
  access: Access,
  uid: string,
  password: string,
): Promise<Person | null> {
  if (uid === "" || password === "" || isReservedUid(uid)) return null;
  const found = await asService(cfg, async (c) => {
    const entry = await findUser(c, cfg, uid);
    if (!entry || isReservedUid(first(entry.uid) ?? "")) return undefined;
    return { entry, ...(await accessOf(c, cfg, access, entry.dn)) };
  });
  if (!found) return null;

  const user = open(cfg);
  try {
    await user.bind(found.entry.dn, password);
  } catch (e) {
    if (isUserRefusal(e)) return null;
    throw new LdapUnavailable(`the directory failed: ${e instanceof Error ? e.name : "error"}`, { cause: e });
  } finally {
    await close(user);
  }
  if (!found.member && !found.admin) return null;
  const p = personOf(found.entry);
  return p ? { ...p, admin: found.admin } : null;
}

// The exact uid's standing now: in the players' group, and an admin. Reserved and unknown uids
// are neither.
export async function ldapAccess(cfg: LdapConfig, access: Access, uid: string): Promise<{ member: boolean; admin: boolean }> {
  const none = { member: false, admin: false };
  if (uid === "" || isReservedUid(uid)) return none;
  return asService(cfg, async (c) => {
    const entry = await findUser(c, cfg, uid);
    const found = entry && first(entry.uid);
    if (!entry || found !== uid || isReservedUid(found)) return none;
    return accessOf(c, cfg, access, entry.dn);
  });
}

export async function ldapIsMember(cfg: LdapConfig, group: string, uid: string): Promise<boolean> {
  if (uid === "" || isReservedUid(uid)) return false;
  return asService(cfg, async (c) => {
    const entry = await findUser(c, cfg, uid);
    // The (uid=...) filter matches case- and space-insensitively; only the same uid, byte for byte, is that person.
    const found = entry && first(entry.uid);
    if (!entry || found !== uid || isReservedUid(found)) return false;
    return isMemberOf(c, cfg, group, entry.dn);
  });
}

// Direct members of the group that are people under userBase, reserved uids left out. Fails
// closed (LdapUnavailable) when the directory cannot show who is in the group: a missing group,
// a read error on a member, or a group with member values of which none resolves to a person
// (the reader lost access, all were deleted, or none lies under userBase). An empty list is only ever the truth.
export async function ldapMembers(cfg: LdapConfig, group: string): Promise<Person[]> {
  return asService(cfg, async (c) => {
    const entry = await readGroup(c, cfg, group);
    if (!entry) throw new GroupNotFound(group);
    const raw = entry.member;
    const values = (Array.isArray(raw) ? raw : raw === undefined ? [] : [raw]).map(String);
    const dns = values.filter((dn) => isUnder(dn, cfg.userBase));
    const read = await Promise.all(
      dns.map(async (dn) => {
        try {
          const { searchEntries } = await c.search(dn, { scope: "base", attributes: ["uid", "cn"] });
          return searchEntries[0];
        } catch (err) {
          // A deleted person may be skipped; any other error means the list cannot be trusted.
          if (err instanceof NoSuchObjectError) return undefined;
          throw err;
        }
      }),
    );
    const entries = read.filter((e): e is Entry => e !== undefined && first(e.uid) !== undefined);
    if (values.length > 0 && entries.length === 0) throw new LdapUnavailable("no member of the group could be read");
    const byUid = new Map<string, Person>();
    for (const e of entries) {
      const p = personOf(e);
      if (p) byUid.set(p.uid, p);
    }
    return [...byUid.values()];
  });
}
