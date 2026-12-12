// Spike check 5: count connected players, and create or block users while the world runs.
import { test } from "node:test";
import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { resolve } from "node:path";
import { startTable, request, worldsDir } from "../lib/foundry.ts";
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

    // A socket without a valid session connects but is not counted: users counts signed-in users.
    const anonymous = await connectAs(1, "no-such-session");
    await new Promise((r) => setTimeout(r, 500));
    assert.equal(await connectedUsers(1), 0, "an anonymous socket was counted");
    anonymous.close();

    const bob = await join(1, userId("bob"), "pw-b");
    assert.ok(bob.ok, "bob could not join");
    const bobSocket = await connectAs(1, bob.cookie!);
    const up = await until("bob counted", async () => (await connectedUsers(1)) === 1, 5_000);
    bobSocket.close();
    const down = await until("bob gone", async () => (await connectedUsers(1)) === 0, 30_000);
    t.diagnostic(`count up after ${up} ms, down after ${down} ms`);

    const alice = await join(1, userId("alice"), "pw-a");
    assert.ok(alice.ok, "alice could not join");
    const gm = await connectAs(1, alice.cookie!);
    try {
      // The portal's own Gamemaster socket counts as a user: the table looks in use while it is open.
      await until("gm counted", async () => (await connectedUsers(1)) === 1, 5_000);

      const daveId = await createUserLive(gm, { id: userId("dave"), name: "Dave", role: 1, password: "pw-d" });
      assert.equal(daveId, userId("dave"));
      const dave = await join(1, daveId, "pw-d");
      assert.ok(dave.ok, "dave refused right after live creation");
      const daveSocket = await connectAs(1, dave.cookie!);
      let dropped = "";
      daveSocket.on("disconnect", (reason) => (dropped = reason));

      // Blocking live ends what dave already has: his socket and his session.
      await setRoleLive(gm, daveId, 0);
      await until("dave's socket dropped", async () => dropped !== "", 5_000);
      assert.equal(dropped, "io server disconnect");
      const game = await request(table, "/play/1/game", { headers: { cookie: `session=${dave.cookie}` } });
      assert.equal(game.status, 302, `dave's old session still opens the game: ${game.status}`);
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
