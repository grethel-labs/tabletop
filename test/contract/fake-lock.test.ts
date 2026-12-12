// The fake's data path lock must be taken atomically, like proper-lockfile's mkdir: a process
// that loses the race between its check and its mkdir must not take over the lock.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { FAKE_FOUNDRY } from "../helpers/foundry-dir.ts";

// Runs acquireLock in a child whose first stat of the lock directory lets "another process"
// create it just then, as if it won the race.
function raceLost(file: string): string {
  const script = `
    import fs from "node:fs";
    import { syncBuiltinESMExports } from "node:module";
    const realStat = fs.statSync;
    let first = true;
    fs.statSync = (p, ...rest) => {
      if (first && String(p).endsWith(".lock")) {
        first = false;
        fs.mkdirSync(p);
        throw Object.assign(new Error("ENOENT: no such file or directory"), { code: "ENOENT" });
      }
      return realStat(p, ...rest);
    };
    syncBuiltinESMExports();
    const { acquireLock } = await import(${JSON.stringify(pathToFileURL(resolve(FAKE_FOUNDRY, "lock.js")).href)});
    try {
      acquireLock(${JSON.stringify(file)});
      console.log("taken");
    } catch (e) {
      console.log("refused: " + e.message);
    }
    process.removeAllListeners("exit");
  `;
  const run = spawnSync(process.execPath, ["--input-type=module", "-e", script], { encoding: "utf8" });
  assert.equal(run.status, 0, run.stderr);
  return run.stdout.trim();
}

test("the fake's lock is refused when another process takes it between check and mkdir", () => {
  const dir = mkdtempSync(resolve(tmpdir(), "lock-"));
  try {
    const file = resolve(dir, "options.json");
    writeFileSync(file, "{}");
    assert.equal(raceLost(file), "refused: Lock file is already being held");
    assert.ok(existsSync(`${file}.lock`), "the other process' lock was removed");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
