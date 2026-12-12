// Spike check 5: count connected players, and create or block users while the world runs.
import { test } from "node:test";
import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { resolve } from "node:path";
import { startTable, worldsDir } from "../lib/foundry.ts";
import { installSystem, createWorld, linkWorld, unlinkWorld } from "../lib/world.ts";
import { writeUsers, readUsers, join, userId } from "../lib/users.ts";
import { connectedUsers, connectAs, createUserLive, setRoleLive } from "../lib/live.ts";

async function until(what: string, check: () => Promise<boolean>, ms: number): Promise<number> {
  const start = Date.now();
  while (Date.now() - start < ms) {
    if (await check()) return Date.now() - start;
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`${what} not within ${ms} ms`);
}

test("players are counted live, and users are created and blocked without a restart", { timeout: 120_000 }, async (t) => {
  await installSystem("release-6.1.2");
  // A fresh world each run: users created live persist, so a reused world would already hold dave.
  rmSync(resolve(worldsDir, "spike-live"), { recursive: true, force: true });
  const world = await createWorld("spike-live", "Spike Live");
  await writeUsers(world, [
    { id: userId("alice"), name: "alice", role: 4, password: "pw-a" },
    { id: userId("bob"), name: "bob", role: 1, password: "pw-b" },
  ]);
  await linkWorld(1, "spike-live");
  const table = await startTable(1, { world: "spike-live" });
  try {
    assert.equal(await connectedUsers(1), 0);

    const bob = await join(1, userId("bob"), "pw-b");
    const bobSocket = await connectAs(1, bob.cookie!);
    const up = await until("bob counted", async () => (await connectedUsers(1)) === 1, 5_000);
    bobSocket.close();
    const down = await until("bob gone", async () => (await connectedUsers(1)) === 0, 30_000);
    t.diagnostic(`count up after ${up} ms, down after ${down} ms`);

    const alice = await join(1, userId("alice"), "pw-a");
    const gm = await connectAs(1, alice.cookie!);
    try {
      const daveId = await createUserLive(gm, { id: userId("dave"), name: "Dave", role: 1, password: "pw-d" });
      assert.equal(daveId, userId("dave"));
      assert.ok((await join(1, daveId, "pw-d")).ok, "dave refused right after live creation");

      await setRoleLive(gm, daveId, 0);
      assert.equal((await join(1, daveId, "pw-d")).ok, false, "dave joined after being blocked live");
    } finally {
      gm.close();
    }
  } finally {
    await table.stop();
    await unlinkWorld(1, "spike-live");
  }

  // What the live session wrote survives Foundry's SIGTERM stop.
  const dave = (await readUsers(world)).find((u) => u._id === userId("dave"));
  assert.ok(dave, "dave missing from the world after stop");
  assert.equal(dave.role, 0);
});
