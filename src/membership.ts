// The membership refresh: with a Directory, people who left the group are set to "removed" in
// every campaign that lists them, and running worlds block them at once. The admin groups are read
// too (docs/design-admins.md): their direct members are let in like the group's, an admin's
// session ends once they left every admin group, and a table drops an admin who joined it as one.
// An admin group that does not exist counts as empty and is named on the admin page. People are matched by
// uid only; an OIDC sign-in has the Directory's uid. Without a Directory (OIDC only) a removal
// takes effect at the person's next sign-in, so the refresh does nothing.
// The last good read is kept: a session issued before it, of someone it does not list, ends
// (MemberGate). A read that fails keeps the last good one: nobody is locked out by a directory
// that is down, and nobody who left gets back in.
import { GroupNotFound, LdapUnavailable, type ldapMembers } from "./auth/ldap.ts";
import type { Role } from "./campaigns.ts";
import type { Config } from "./config.ts";
import type { MemberGate } from "./ports.ts";
import type { Person } from "./rules.ts";
import type { TableManager } from "./tables.ts";

// The last refresh: when, the error if a group could not be read, and the admin groups that do
// not exist. For the admin page.
export interface RefreshState {
  at: string;
  error?: string;
  missing?: string[];
}

export interface MembershipOptions {
  log?: (line: string) => void;
  clock?: () => number;
}

export class Membership implements MemberGate {
  #last: RefreshState | undefined;
  // The last good read: who was let in (uid to the Directory's name), who of them is an admin,
  // and when the read began.
  #good: { at: number; names: Map<string, string>; admins: Set<string> } | undefined;
  readonly #watchers: (() => void)[] = [];
  #running: Promise<void> | undefined;
  readonly #log: (line: string) => void;
  readonly #clock: () => number;

  // people: the group's members as the Directory lists them (ldapMembers; tests stub it).
  constructor(
    readonly cfg: Config,
    readonly people: typeof ldapMembers,
    readonly manager: Pick<TableManager, "campaigns" | "memberChanged" | "dropGuests">,
    options: MembershipOptions = {},
  ) {
    this.#log = options.log ?? ((line) => console.log(line));
    this.#clock = options.clock ?? Date.now;
  }

  last(): RefreshState | undefined {
    return this.#last;
  }

  left(uid: string, iat: number, admin: boolean): boolean {
    const good = this.#good;
    if (this.cfg.ldap === undefined || good === undefined || iat >= good.at) return false;
    return admin ? !good.admins.has(uid) : !good.names.has(uid);
  }

  watch(fn: () => void): void {
    this.#watchers.push(fn);
  }

  // A member's name (cn) as the last good read gave it.
  name(uid: string): string | undefined {
    return this.#good?.names.get(uid);
  }

  // One refresh at a time: a call while one runs waits for that one.
  refresh(): Promise<void> {
    this.#running ??= this.#refresh().finally(() => (this.#running = undefined));
    return this.#running;
  }

  async #refresh(): Promise<void> {
    const ldap = this.cfg.ldap;
    if (!ldap) return;
    const began = this.#clock();
    const at = new Date(began).toISOString();
    let group: Person[];
    const admins: Person[] = [];
    const missing: string[] = [];
    try {
      group = await this.people(ldap, this.cfg.group);
      for (const g of this.cfg.adminGroups) {
        try {
          admins.push(...(await this.people(ldap, g)));
        } catch (e) {
          if (!(e instanceof GroupNotFound)) throw e;
          missing.push(g);
          this.#log(`membership: the admin group ${g} was not found; it counts as empty`);
        }
      }
    } catch (e) {
      // Nobody is removed or blocked on a group that cannot be read; the next interval tries again.
      // LdapUnavailable's message never carries a password; any other error is named only.
      const error = e instanceof LdapUnavailable ? e.message : `the directory failed: ${e instanceof Error ? e.name : "error"}`;
      this.#last = { at, error };
      this.#log(`membership: a group could not be read; nothing changed: ${error}`);
      return;
    }
    // From the list to the last update there is no await: every campaign is read and written
    // as it is stored now. Admin-group members are let in like the group's.
    const names = new Map([...admins, ...group].map((p) => [p.uid, p.name]));
    const inGroup = new Set(names.keys());
    const adminSet = new Set(admins.map((p) => p.uid));
    const before = this.#good;
    this.#good = { at: began, names, admins: adminSet };
    const changed: string[] = [];
    const store = this.manager.campaigns;
    for (const c of store.list()) {
      // The owner too (R30): the owner field stays, the role becomes "removed".
      const removed = Object.entries(c.members).filter(([uid, role]) => role !== "removed" && !inGroup.has(uid)).map(([uid]) => uid);
      if (removed.length === 0) continue;
      const members: Record<string, Role> = { ...c.members };
      for (const uid of removed) members[uid] = "removed";
      store.update(c.id, { members });
      this.#log(`membership: campaign ${c.id}: removed ${removed.join(", ")}: not in the group any more`);
      changed.push(c.id);
    }
    this.#last = missing.length > 0 ? { at, missing } : { at };
    const same = (a: Set<string> | Map<string, string>, b: Set<string>): boolean => a.size === b.size && [...b].every((uid) => a.has(uid));
    if (!before || !same(before.names, inGroup) || !same(before.admins, adminSet)) {
      for (const fn of this.#watchers) fn();
    }
    // Admins who joined a table as one and left the admin groups are blocked there.
    try {
      await this.manager.dropGuests((uid) => adminSet.has(uid));
    } catch (e) {
      this.#log(`membership: an admin who left was not blocked in a running world: ${e instanceof Error ? e.name : "error"}; at the next load they are`);
    }
    for (const id of changed) {
      try {
        await this.manager.memberChanged(id, "directory");
      } catch (e) {
        // The campaign stands; the world follows at its next load.
        this.#log(`membership: campaign ${id}: the running world was not updated: ${e instanceof Error ? e.name : "error"}`);
      }
    }
  }
}
