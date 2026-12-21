import type { Campaign, Role } from "./campaigns.ts";

export type Person = { uid: string; name: string; admin: boolean };

// The emergency admin signs in with the admin password as `admin`, a uid no Directory person
// may have. Admins from Directory groups are people with admin set (docs/design-admins.md).
export const EMERGENCY_UID = "admin";
export const isEmergencyAdmin = (p: Pick<Person, "uid" | "admin">): boolean => p.admin && p.uid === EMERGENCY_UID;
// blocked: why a table without a running campaign cannot be loaded now. busy: a process the
// portal did not start holds it; memory: it is beyond maxTables(); setup: the release, dnd5e or
// its license is not ready (the admin page says which); loading, stopping: a campaign is being
// loaded or unloaded there.
export type TableView = { n: number; campaignId?: string; users: number; blocked?: "busy" | "memory" | "setup" | "loading" | "stopping" };

export type LoadDecision = { ok: true } | { ok: false; reason: "not-member" | "in-use" | "loaded-elsewhere" };

// A removed member counts as no member.
function roleOf(p: Person, c: Campaign): Role | undefined {
  const role = Object.hasOwn(c.members, p.uid) ? c.members[p.uid] : undefined;
  return role === "gm" || role === "player" ? role : undefined;
}

function isMember(p: Person, c: Campaign): boolean {
  return roleOf(p, c) !== undefined;
}

export function canSee(p: Person, c: Campaign): boolean {
  return p.admin || isMember(p, c);
}

export function canManage(p: Person, c: Campaign): boolean {
  return p.admin || roleOf(p, c) === "gm";
}

export function canDelete(p: Person, c: Campaign): boolean {
  return p.admin || c.owner === p.uid;
}

export function canLoad(p: Person, c: Campaign, t: TableView, loadedElsewhere: boolean): LoadDecision {
  if (!p.admin && !isMember(p, c)) return { ok: false, reason: "not-member" };
  if (loadedElsewhere) return { ok: false, reason: "loaded-elsewhere" };
  if (t.users > 0 && !p.admin) return { ok: false, reason: "in-use" };
  return { ok: true };
}

function memberOfLoaded(p: Person, t: TableView, c?: Campaign): boolean {
  return c !== undefined && t.campaignId === c.id && isMember(p, c);
}

export function canUnload(p: Person, t: TableView, c?: Campaign): boolean {
  return p.admin || (t.users === 0 && memberOfLoaded(p, t, c));
}

export function canPlay(p: Person, t: TableView, c?: Campaign): boolean {
  return p.admin || memberOfLoaded(p, t, c);
}

export function foundryRole(role: Role): 4 | 1 | 0 {
  if (role === "gm") return 4;
  if (role === "player") return 1;
  return 0;
}
