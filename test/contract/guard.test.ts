// The contract tests must never run the fake on a table someone named: that table may hold a
// real license, which the fake would rewrite.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";

const ROOT = resolve(import.meta.dirname, "../..");

test("the contract tests refuse TABLETOP_TEST_TABLE_DIR with the fake, and leave its license alone", { timeout: 120_000 }, () => {
  const table = mkdtempSync(resolve(tmpdir(), "guard-"));
  try {
    mkdirSync(resolve(table, "Config"));
    const license = resolve(table, "Config/license.json");
    // Not in Foundry's key format: the fake would delete it.
    const original = JSON.stringify({ license: "not-a-fake-key", signature: "owner's" });
    writeFileSync(license, original);
    const env: NodeJS.ProcessEnv = { ...process.env, TABLETOP_TEST_TABLE_DIR: table };
    delete env.TABLETOP_TEST_FOUNDRY;
    delete env.NODE_TEST_CONTEXT; // else the child reports to this runner instead of running
    const run = spawnSync(process.execPath, ["--import", "tsx", "--test", "test/contract/foundry.contract.test.ts"], {
      cwd: ROOT, env, encoding: "utf8", timeout: 100_000,
    });
    assert.notEqual(run.status, 0, "the contract tests ran the fake on a named table");
    assert.match(run.stdout + run.stderr, /TABLETOP_TEST_TABLE_DIR is set but TABLETOP_TEST_FOUNDRY is not/);
    assert.equal(readFileSync(license, "utf8"), original, "the table's license.json was changed");
  } finally {
    rmSync(table, { recursive: true, force: true });
  }
});
