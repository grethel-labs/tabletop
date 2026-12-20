// What the web layer needs from the rest of the portal. Task 13's TableManager implements
// TableOps; AuthOps are the sign-in functions of src/auth, replaced by stubs in tests.
import type { ldapMembers, ldapSignIn } from "./auth/ldap.ts";
import type { admitOidc, oidcFinish, oidcStart } from "./auth/oidc.ts";
import type { Table } from "./foundry/table.ts";
import type { Person, TableView } from "./rules.ts";

export interface TableOps {
  views(): Promise<TableView[]>;
  loaded(n: number): string | undefined;
  table(n: number): Table | undefined;
  load(p: Person, campaignId: string, n: number): Promise<void>;
  unload(p: Person, n: number): Promise<void>;
  // actor: who changed the members, for the audit line (a uid, or "directory").
  memberChanged(campaignId: string, actor: string): Promise<void>;
  // Runs remove unless a table holds the campaign (loaded or loading); false when it does.
  deleteIfUnloaded(campaignId: string, remove: () => void): Promise<boolean>;
}

// A load or unload the manager refused; the message is written for the person and is shown
// as it is. Any other error is shown as a plain failure and only logged.
export class TableRefused extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TableRefused";
  }
}

export interface AuthOps {
  ldapSignIn: typeof ldapSignIn;
  ldapMembers: typeof ldapMembers;
  oidcStart: typeof oidcStart;
  oidcFinish: typeof oidcFinish;
  admitOidc: typeof admitOidc;
}
