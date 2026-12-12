// Spike check 1: a Foundry table starts on a route prefix, behind a Unix socket only.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { startTable, request } from "../lib/foundry.ts";

test("table 1 answers under /play/1 on its Unix socket and opens no TCP port", async () => {
  const table = await startTable(1, {});
  try {
    const res = await request(table, "/play/1/api/status");
    assert.equal(res.status, 200, `status route answered ${res.status}`);
    assert.deepEqual(JSON.parse(res.body), { active: false, version: "14.371" });

    const entry = await request(table, "/play/1");
    assert.ok(entry.status >= 300 && entry.status < 400, `entry answered ${entry.status}`);
    assert.match(String(entry.headers.location ?? ""), /\/play\/1\/(license|setup|join|auth)$/);

    // The EULA dialog loads this file; Express refuses to send it from a path under a dot folder.
    const eula = await request(table, "/play/1/license.html");
    assert.equal(eula.status, 200, `license.html answered ${eula.status}`);

    const tcp = execFileSync("ss", ["-ltnp"], { encoding: "utf8" });
    assert.doesNotMatch(tcp, new RegExp(`pid=${table.pid},`), "Foundry opened a TCP listener");
  } finally {
    await table.stop();
  }
  assert.equal(existsSync(table.socket), false, "socket left behind after stop");
});
