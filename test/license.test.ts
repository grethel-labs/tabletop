// License and EULA, run against the fake Foundry.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { duplicateOf, ensureLicense, eulaAccepted, eulaText, licenseState, recordEulaAcceptance, redact, repeatedKeysLine } from "../src/foundry/license.ts";
import { ensureLayout, type Layout } from "../src/layout.ts";
import { Table } from "../src/foundry/table.ts";
import { FAKE_FOUNDRY } from "./helpers/foundry-dir.ts";

const KEY1 = "AAAAAAAAAAAAAAAAAAAAAAA1";
const KEY2 = "BBBBBBBBBBBBBBBBBBBBBBB2";

function setup(): { layout: Layout; release: { dir: string; build: string }; tables: Table[] } {
  const root = mkdtempSync(resolve(tmpdir(), "license-"));
  const layout = ensureLayout(resolve(root, "data"), resolve(root, "cache"));
  const system = resolve(layout.shared.systems, "dnd5e");
  mkdirSync(system, { recursive: true });
  writeFileSync(resolve(system, "system.json"), JSON.stringify({ id: "dnd5e", version: "6.1.2" }));
  const release = { dir: FAKE_FOUNDRY, build: "14.371" };
  const tables = [1, 2].map((n) => new Table(n, layout, release, "portal-key-for-license-tests", { readyMs: 20_000 }));
  return { layout, release, tables };
}

// What the fake recorded of the table's POSTs: method, path and field names, never values.
function posts(table: Table): string[] {
  return table.log(1000).flatMap((l) => (l.includes("fake-request ") ? [l.slice(l.indexOf("fake-request ") + 13)] : []));
}

test("without acceptance the table stays at needs-eula and no agree POST is sent", async () => {
  const { layout, release, tables } = setup();
  const [t1] = tables;
  const res = await ensureLicense(t1, KEY1, layout, eulaText(release));
  assert.deepEqual(res, { state: "needs-eula" });
  assert.equal(licenseState(t1), "needs-eula");
  assert.equal(JSON.parse(readFileSync(resolve(t1.dir, "Config/license.json"), "utf8")).signature, undefined);
  assert.deepEqual(posts(t1), ["POST /license fields=licenseKey"], "key POST only, no agree POST");
  assert.ok(!t1.log().some((l) => l.includes("signature successfully created")), "the fake signed");
  assert.equal((await t1.status()).running, false, "the table was left running");
});

test("after recordEulaAcceptance the table is signed, and a signed table is left alone", async () => {
  const { layout, release, tables } = setup();
  const [t1] = tables;
  const text = eulaText(release);
  recordEulaAcceptance(layout, "admin", text);
  assert.deepEqual(await ensureLicense(t1, KEY1, layout, text), { state: "signed" });
  assert.equal(licenseState(t1), "signed");
  assert.equal((await t1.status()).running, false);
  assert.deepEqual(posts(t1), ["POST /license fields=licenseKey", "POST /license fields=agree"], "one key POST, exactly one agree POST");
  // Signed: no start and no request at all.
  const logBefore = t1.log();
  let starts = 0;
  const start = t1.start.bind(t1);
  t1.start = async (w) => {
    starts++;
    return start(w);
  };
  const before = readFileSync(resolve(t1.dir, "Config/license.json"), "utf8");
  assert.deepEqual(await ensureLicense(t1, KEY1, layout, text), { state: "signed" });
  // Another key in the settings: the table holds the old key's license (R33); still nothing is
  // started or written.
  assert.deepEqual(await ensureLicense(t1, "CCCCCCCCCCCCCCCCCCCCCCC3", layout, text), { state: "key-changed" });
  assert.equal(licenseState(t1, "cccc-cccc-cccc-cccc-cccc-ccc3"), "key-changed");
  assert.equal(licenseState(t1, "aaaa aaaa-aaaaaaaaaaaaaaa1"), "signed", "the key is compared without spaces, dashes and case");
  assert.equal(readFileSync(resolve(t1.dir, "Config/license.json"), "utf8"), before);
  assert.equal(starts, 0, "a signed table was started");
  assert.deepEqual(t1.log(), logBefore, "a signed table was started");
});

test("a changed license.html needs acceptance again", () => {
  const { layout, release } = setup();
  const text = eulaText(release);
  assert.equal(eulaAccepted(layout, text), false);
  recordEulaAcceptance(layout, "admin", text);
  assert.equal(eulaAccepted(layout, text), true);
  const record = JSON.parse(readFileSync(resolve(layout.portal, "eula.json"), "utf8"));
  assert.deepEqual(Object.keys(record).sort(), ["acceptedBy", "at", "sha256OfLicenseHtml"]);
  assert.equal(record.acceptedBy, "admin");
  // A release whose license.html changed.
  const changed = mkdtempSync(resolve(tmpdir(), "eula-"));
  writeFileSync(resolve(changed, "license.html"), `${text}<p>new clause</p>`);
  assert.equal(eulaAccepted(layout, eulaText({ dir: changed, build: "14.372" })), false);
});

test("table 2 never receives table 1's key", async () => {
  const { layout, release, tables } = setup();
  const text = eulaText(release);
  recordEulaAcceptance(layout, "admin", text);
  await ensureLicense(tables[0], KEY1, layout, text);
  await ensureLicense(tables[1], KEY2, layout, text);
  const key = (n: number) => JSON.parse(readFileSync(resolve(tables[n].dir, "Config/license.json"), "utf8")).license;
  assert.equal(key(0), KEY1);
  assert.equal(key(1), KEY2);
});

test("a refused key is a state with an error that does not hold the key", async () => {
  const { layout, release, tables } = setup();
  const bad = "not a valid key 1234";
  const res = await ensureLicense(tables[0], bad, layout, eulaText(release));
  assert.equal(res.state, "none");
  assert.ok(res.error);
  assert.ok(!res.error.includes(bad));
  assert.equal((await tables[0].status()).running, false);
});

test("a table that cannot start is an error, not a throw", async () => {
  const { layout } = setup();
  const broken = new Table(1, layout, { dir: resolve(layout.cache, "missing"), build: "0" }, "k", { readyMs: 3_000 });
  const res = await ensureLicense(broken, KEY1, layout, "text");
  assert.equal(res.state, "none");
  assert.ok(res.error && !res.error.includes(KEY1));
});

test("a failure that names the key is redacted, with dashes or spaces around it", async () => {
  const { layout } = setup();
  const key = " AAAAA-AAAAA-AAAAA-AAAAA-AAAA ";
  const plain = "AAAAAAAAAAAAAAAAAAAAAAAA";
  const stub = {
    n: 9,
    dir: resolve(layout.tables, "9"),
    start: async () => {
      throw new Error(`no start for ${key.trim()} and ${plain}`);
    },
    stop: async () => {
      throw new Error(`no stop for ${plain}`);
    },
  } as unknown as Table;
  const res = await ensureLicense(stub, key, layout, "text");
  assert.equal(res.state, "none");
  assert.ok(res.error?.includes("[license key]"));
  assert.ok(!res.error?.includes("AAAAA"), res.error);
  assert.equal(redact(`x ${plain} y`, " AAAAA-AAAAA-AAAAA-AAAAA-AAAA "), "x [license key] y");
});

test("a key repeats an earlier table's, spaces, dashes and case aside; the start's line names tables, never a key", () => {
  const keys = [KEY1, KEY2, "aaaa-aaaa aaaa-aaaaaaaaaaa1", KEY2.toLowerCase(), "DDDDDDDDDDDDDDDDDDDDDDD4"];
  assert.deepEqual([1, 2, 3, 4, 5, 6].map((n) => duplicateOf(keys, n)), [undefined, undefined, 1, 2, undefined, undefined]);
  const line = repeatedKeysLine(keys)!;
  assert.equal(line, "license: license_keys repeats a key (table 3 as table 1, table 4 as table 2); one key runs one table, so those tables stay off");
  assert.match(repeatedKeysLine([KEY1, KEY1])!, /\(table 2 as table 1\); .* so that table stays off$/);
  assert.equal(repeatedKeysLine([KEY1, KEY2]), undefined);
  for (const k of keys) assert.ok(!line.includes(k));
});
