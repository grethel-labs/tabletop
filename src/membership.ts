// The membership refresh: with a Directory, people who left the group are set to "removed" in
// every campaign that lists them, and running worlds block them at once. People are matched by
// uid only; an OIDC sign-in has the Directory's uid. Without a Directory (OIDC only) a removal
// takes effect at the person's next sign-in, so the refresh does nothing.
import { LdapUnavailable, type ldapMembers } from "./auth/ldap.ts";
import type { Role } from "./campaigns.ts";
import type { Config } from "./config.ts";
import type { Person } from "./rules.ts";
import type { TableManager } from "./tables.ts";

// The last refresh: when, and the error if the group could not be read. For the admin page.
export interface RefreshState {
  at: string;
  error?: string;
}

export interface MembershipOptions {
  log?: (line: string) => void;
  clock?: () => number;
}

export class Membership {
  #last: RefreshState | undefined;
  #running: Promise<void> | undefined;
  readonly #log: (line: string) => void;
  readonly #clock: () => number;

  // people: the group's members as the Directory lists them (ldapMembers; tests stub it).
  constructor(
    readonly cfg: Config,
    readonly people: typeof ldapMembers,
    readonly manager: TableManager,
    options: MembershipOptions = {},
  ) {
    this.#log = options.log ?? ((line) => console.log(line));
    this.#clock = options.clock ?? Date.now;
  }

  last(): RefreshState | undefined {
    return this.#last;
  }

  // One refresh at a time: a call while one runs waits for that one.
  refresh(): Promise<void> {
    this.#running ??= this.#refresh().finally(() => (this.#running = undefined));
    return this.#running;
  }

  async #refresh(): Promise<void> {
    const ldap = this.cfg.ldap;
    if (!ldap) return;
    const at = new Date(this.#clock()).toISOString();
    let group: Person[];
    try {
      group = await this.people(ldap, this.cfg.group);
    } catch (e) {
      // Nobody is removed or blocked on a group that cannot be read; the next interval tries again.
      // LdapUnavailable's message never carries a password; any other error is named only.
      const error = e instanceof LdapUnavailable ? e.message : `the directory failed: ${e instanceof Error ? e.name : "error"}`;
      this.#last = { at, error };
      this.#log(`membership: the group could not be read; nothing changed: ${error}`);
      return;
    }
    // From the list to the last update there is no await: every campaign is read and written
    // as it is stored now.
    const inGroup = new Set(group.map((p) => p.uid));
    const changed: string[] = [];
    const store = this.manager.campaigns;
    for (const c of store.list()) {
      const left = Object.entries(c.members).filter(([uid, role]) => role !== "removed" && !inGroup.has(uid)).map(([uid]) => uid);
      if (left.includes(c.owner)) {
        this.#log(`membership: campaign ${c.id}: its owner ${c.owner} is not in the group any more; an owner stays game master`);
      }
      const removed = left.filter((uid) => uid !== c.owner);
      if (removed.length === 0) continue;
      const members: Record<string, Role> = { ...c.members };
      for (const uid of removed) members[uid] = "removed";
      store.update(c.id, { members });
      this.#log(`membership: campaign ${c.id}: removed ${removed.join(", ")}: not in the group any more`);
      changed.push(c.id);
    }
    this.#last = { at };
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
