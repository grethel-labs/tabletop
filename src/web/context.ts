// What the page modules share: the Web context that server.ts builds, and a few helpers and
// strings. Page modules import this file, never server.ts or each other.
import type { FastifyReply, FastifyRequest } from "fastify";
import type { RateLimit } from "../auth/ratelimit.ts";
import type { CampaignStore } from "../campaigns.ts";
import type { Config } from "../config.ts";
import type { People } from "../people.ts";
import type { AdminOps, AuthOps, TableOps } from "../ports.ts";
import type { Person, TableView } from "../rules.ts";
import type { Html, Viewer } from "./html.ts";
import type { Cookies, Session } from "./session.ts";

export const DIRECTORY_DOWN = "The directory cannot be reached; try again later.";
// The sign-in page's notice for someone signed out because they left the group (?notice=left).
export const LEFT_GROUP = "left";
// The same for an admin who left the admin groups (?notice=left-admins).
export const LEFT_ADMINS = "left-admins";
// The home page's notice for a browser the proxy refused a page of a table (?notice=table).
export const TABLE_REFUSED = "table";
export const NOTICES: Record<string, string> = {
  [LEFT_GROUP]: "You are no longer a member of the group.",
  [LEFT_ADMINS]: "You are no longer an admin. If you are in the group, sign in again to play.",
  [TABLE_REFUSED]: "The table was unloaded or you are not let in; join again from here.",
};

// The notice a page was asked to show (?notice=<key>); undefined for any other value.
export function noticeOf(query: unknown): string | undefined {
  const key = (query as { notice?: unknown } | undefined)?.notice;
  return typeof key === "string" && Object.hasOwn(NOTICES, key) ? NOTICES[key] : undefined;
}
export const PEOPLE_UNREADABLE = "The list of people who signed in cannot be read; the admin can see the log.";
export const ROLE_NAMES: Record<string, string> = { gm: "Game master", player: "Player" };
// Why a free table cannot be loaded, as the pages say it.
export const BLOCKED: Record<NonNullable<TableView["blocked"]>, string> = {
  busy: "Held by a process the portal did not start",
  memory: "Not enough memory",
  setup: "Not ready yet",
  loading: "Loading a campaign",
  stopping: "Unloading",
};

export interface Web {
  cfg: Config;
  campaigns: CampaignStore;
  tables: TableOps;
  auth: AuthOps;
  people: People;
  admin: AdminOps;
  clock: () => number;
  log: (line: string) => void;
  cookies: Cookies;
  // Directory sign-ins: per uid and per address.
  rate: RateLimit;
  // The emergency admin: per address only, so nobody can lock the admin out from elsewhere.
  adminRate: RateLimit;
  // publicUrl without a trailing slash.
  base: string;
  // The request's session, unless it is not genuine, has expired or its person left the group.
  session(req: FastifyRequest): Session | undefined;
  // Whether a genuine session still stands: its person has not left the group.
  valid(s: Session): boolean;
  // Set-Cookie lines that clear Foundry's session on every table's path.
  tableCookies: string[];
  // For GET pages: the session, or a redirect to /signin has been sent (with a notice and the
  // cookie cleared for someone who left the group).
  signedIn(req: FastifyRequest, reply: FastifyReply): Session | undefined;
  // For every POST but sign-in: the session if the form's csrf matches it, or 403 has been sent
  // (or, for someone who left the group, what signedIn sends).
  posting(req: FastifyRequest, reply: FastifyReply): Session | undefined;
  // An own string field of the form; a repeated field (an array) counts as missing.
  field(req: FastifyRequest, name: string): string | undefined;
  send(reply: FastifyReply, status: number, page: Html): FastifyReply;
  // A load or unload that threw: the manager's refusal is shown (409), anything else logged (500).
  failed(reply: FastifyReply, s: Session, what: string, e: unknown): FastifyReply;
}

export const viewer = (s: Session): Viewer => ({ name: s.name, admin: s.admin, csrf: s.csrf });
export const personOf = (s: Session): Person => ({ uid: s.uid, name: s.name, admin: s.admin });

// people.json read once; undefined (and one log line without its content) when it is damaged.
export function knownPeople(web: Web): Person[] | undefined {
  try {
    return web.people.list();
  } catch (e) {
    web.log(`people: people.json cannot be read: ${e instanceof Error ? e.name : "error"}`);
    return undefined;
  }
}
