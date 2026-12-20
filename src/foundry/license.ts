import { createHash } from "node:crypto";
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { normalizeKey } from "../config.ts";
import type { Layout } from "../layout.ts";
import type { Release } from "./release.ts";
import type { Table } from "./table.ts";

// Table licenses and the EULA. Foundry keeps a table's license in Config/license.json: the key
// first, a signature once the EULA is agreed. The portal applies each table's own key and signs
// the EULA only after the admin has accepted this text of it. Nothing here logs or returns a key.

// key-changed: the table holds the license of a key the settings no longer name for it. Such a
// table never starts until the admin resets its license (the stored file goes to the trash).
// duplicate-key: the settings name the table's key for an earlier table too; one key runs one
// table, so this one is never started, given its key or signed.
export type LicenseState = "none" | "needs-eula" | "signed" | "key-changed" | "duplicate-key";

// The earlier table whose key (spaces, dashes and case aside) table n's key repeats, if any.
export function duplicateOf(keys: readonly string[], n: number): number | undefined {
  const key = keys[n - 1];
  if (key === undefined) return undefined;
  const at = keys.findIndex((k) => normalizeKey(k) === normalizeKey(key));
  return at + 1 < n ? at + 1 : undefined;
}

// The start's one line about repeated keys: the tables, never a key. Undefined when none repeats.
export function repeatedKeysLine(keys: readonly string[]): string | undefined {
  const pairs = keys.flatMap((_k, i) => {
    const m = duplicateOf(keys, i + 1);
    return m === undefined ? [] : [`table ${i + 1} as table ${m}`];
  });
  if (pairs.length === 0) return undefined;
  return `license: license_keys repeats a key (${pairs.join(", ")}); one key runs one table, so ${pairs.length === 1 ? "that table stays" : "those tables stay"} off`;
}

export interface LicenseResult {
  state: LicenseState;
  error?: string;
}

const FORM = { "content-type": "application/x-www-form-urlencoded", origin: "http://localhost" };

// Read from Config/license.json; its content is never returned. With key, the stored key is compared
// with it (spaces, dashes and case aside), never logged or shown.
export function licenseState(table: Table, key?: string): LicenseState {
  const file = resolve(table.dir, "Config/license.json");
  if (!existsSync(file)) return "none";
  let data: { license?: unknown; signature?: unknown };
  try {
    data = JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return "none";
  }
  if (typeof data?.license !== "string" || data.license === "") return "none";
  if (key !== undefined && normalizeKey(data.license) !== normalizeKey(key)) return "key-changed";
  return typeof data.signature === "string" && data.signature !== "" ? "signed" : "needs-eula";
}

// POST /play/<n>/license {licenseKey}. The table must be running.
export async function applyKey(table: Table, key: string): Promise<void> {
  const res = await table.request("/license", { method: "POST", headers: FORM, body: new URLSearchParams({ licenseKey: key }).toString() });
  if (res.status >= 400 || licenseState(table, key) !== "needs-eula") {
    throw new Error(`table ${table.n} did not take its license key (answer ${res.status})`);
  }
}

// The agree POST (anything without "decline"). The table must be running and hold a key.
export async function signEula(table: Table): Promise<void> {
  const res = await table.request("/license", { method: "POST", headers: FORM, body: new URLSearchParams({ agree: "on" }).toString() });
  if (res.status >= 400 || licenseState(table) !== "signed") {
    throw new Error(`table ${table.n} did not sign the EULA (answer ${res.status})`);
  }
}

// The EULA text of a release: its license.html.
export function eulaText(release: Release): string {
  return readFileSync(resolve(release.dir, "license.html"), "utf8");
}

const sha256 = (text: string): string => createHash("sha256").update(text).digest("hex");
const eulaFile = (layout: Layout): string => resolve(layout.portal, "eula.json");

export function recordEulaAcceptance(layout: Layout, by: string, text: string): void {
  const record = { acceptedBy: by, at: new Date().toISOString(), sha256OfLicenseHtml: sha256(text) };
  const tmp = `${eulaFile(layout)}.tmp`;
  writeFileSync(tmp, JSON.stringify(record, null, 2));
  renameSync(tmp, eulaFile(layout));
}

// False when nothing is recorded or the text's hash differs from the accepted one.
export function eulaAccepted(layout: Layout, text: string): boolean {
  try {
    return JSON.parse(readFileSync(eulaFile(layout), "utf8")).sha256OfLicenseHtml === sha256(text);
  } catch {
    return false;
  }
}

// The portal-start flow for one table. Never throws: failures come back as `error`, without the key.
// A signed table is left alone, and so is one whose stored key is not its key (never started).
export async function ensureLicense(table: Table, key: string, layout: Layout, eula: string): Promise<LicenseResult> {
  const state = licenseState(table, key);
  if (state === "signed" || state === "key-changed") return { state };
  let error: string | undefined;
  try {
    await table.start();
    if (licenseState(table) === "none") await applyKey(table, key);
    if (licenseState(table) === "needs-eula" && eulaAccepted(layout, eula)) await signEula(table);
  } catch (err) {
    error = redact(err instanceof Error ? err.message : String(err), key);
  } finally {
    await table.stop().catch((err: unknown) => {
      error ??= redact(err instanceof Error ? err.message : String(err), key);
    });
  }
  return error === undefined ? { state: licenseState(table, key) } : { state: licenseState(table, key), error };
}

export function redact(message: string, key: string): string {
  let out = message;
  for (const secret of new Set([key, key.trim().replace(/-/g, "")])) {
    if (secret !== "") out = out.split(secret).join("[license key]");
  }
  return out;
}
