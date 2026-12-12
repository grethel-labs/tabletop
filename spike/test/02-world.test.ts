// Spike check 2: a world made from files, with a shared system, is launched at start.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { startTable, request } from "../lib/foundry.ts";
import { installSystem, createWorld, linkWorld, unlinkWorld } from "../lib/world.ts";

const versions = JSON.parse(readFileSync(resolve(import.meta.dirname, "../versions.json"), "utf8"));

test("a world created from files launches on table 1 and shows the join page", async () => {
  await installSystem(versions.dnd5e);
  await createWorld("spike-a", "Spike A");
  await linkWorld(1, "spike-a");
  const table = await startTable(1, { world: "spike-a" });
  try {
    const join = await request(table, "/play/1/join");
    assert.equal(join.status, 200, `join answered ${join.status}\n${table.log()}`);

    const status = JSON.parse((await request(table, "/play/1/api/status")).body);
    assert.equal(status.active, true, `status ${JSON.stringify(status)}`);
    assert.equal(status.world, "spike-a");
    assert.equal(status.system, "dnd5e");

    const system = await request(table, "/play/1/systems/dnd5e/system.json");
    assert.equal(system.status, 200, "the linked system's files are served");
  } finally {
    await table.stop();
    await unlinkWorld(1, "spike-a");
  }
});
