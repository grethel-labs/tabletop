// What the web layer needs from the rest of the portal. Task 13's TableManager implements
// TableOps; AuthOps are the sign-in functions of src/auth, replaced by stubs in tests.
import type { ldapAccess, ldapMembers, ldapSignIn } from "./auth/ldap.ts";
import type { admitOidc, oidcFinish, oidcStart } from "./auth/oidc.ts";
import type { LicenseState } from "./foundry/license.ts";
import type { Table } from "./foundry/table.ts";
import type { RefreshState } from "./membership.ts";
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
  // Joins the running world as p and returns Foundry's session, which the manager keeps as p's for
  // table n. TableRefused when the campaign does not run there or p may not play it; JoinRefused
  // when Foundry refuses.
  join(p: Person, campaignId: string, n: number): Promise<string>;
  // The uid a Foundry session of table n was handed to by join; undefined for any other session.
  playerOf(n: number, session: string): string | undefined;
  // fn runs whenever who may play at a table may have changed: a load, an unload, a member change.
  watch(fn: () => void): void;
}

// The people who left the Directory's groups (the membership refresh's last good read).
export interface MemberGate {
  // True when a person's session issued at iat (ms) has to end: a later good read did not list
  // them in the players' group or an admin group, or, for an admin's session (admin), in an admin
  // group. Never without a Directory or a good read; the emergency admin is never asked.
  left(uid: string, iat: number, admin: boolean): boolean;
  // fn runs after a good read that changed who is in the group.
  watch(fn: () => void): void;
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
  ldapAccess: typeof ldapAccess;
  oidcStart: typeof oidcStart;
  oidcFinish: typeof oidcFinish;
  admitOidc: typeof admitOidc;
}

// A start-up step (the release, dnd5e): under way, done, or failed with a message that names
// settings and hosts, never a secret (C1: a failure is a state, never a stop).
export interface Step {
  state: "pending" | "ok" | "failed";
  error?: string;
}

export interface TableSetup {
  n: number;
  license: LicenseState;
  // The license flow runs for this table now.
  signing: boolean;
  // The last license flow's error, without the key.
  error?: string;
  // Why the running world's users may not match its campaign (a failed live update), without secrets.
  warning?: string;
}

export interface AdminStatus {
  version: string;
  release: Step;
  dnd5e: Step;
  // Who accepted the current release's EULA, and when; undefined while nobody has.
  eula?: { by: string; at: string };
  tables: TableSetup[];
  // The modules installed in shared/modules.
  modules: { id: string; version: string }[];
  // The last membership refresh; undefined before the first one.
  membership?: RefreshState;
}

// What the admin page needs; src/admin.ts implements it.
export interface AdminOps {
  status(): AdminStatus;
  // The release's license.html; undefined while the release is not installed.
  eula(): string | undefined;
  // Records that `by` accepted the EULA whose license.html has this sha256, then signs the
  // tables in the background. AdminRefused without a release or when the text has changed.
  acceptEula(by: string, sha256: string): void;
  installModule(manifestUrl: string): Promise<{ id: string; version: string }>;
  // Moves a free table's license of a changed key to the trash, so the key in the settings is
  // applied. AdminRefused when its license is for that key; TableRefused while it is in use.
  resetLicense(by: string, n: number): Promise<void>;
  // A release zip the admin uploaded, checked like a download. AdminRefused unless the release
  // step failed; ReleaseError when the zip fails a check.
  uploadRelease(zipPath: string): Promise<void>;
  // Where an upload is written before it is checked.
  uploads(): string;
  // The largest release zip an upload may be, in bytes.
  readonly maxUpload: number;
  // The portal's last lines.
  log(): string[];
  // Table n's last Foundry lines.
  tableLog(n: number): string[];
}

// An admin action that cannot run now; the message is shown as it is.
export class AdminRefused extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AdminRefused";
  }
}
