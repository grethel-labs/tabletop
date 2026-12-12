// Spike check 3: users written into a stopped world can join with the portal's password.
import { test } from "node:test";
import assert from "node:assert/strict";
import { startTable, request } from "../lib/foundry.ts";
import { installSystem, createWorld, linkWorld, unlinkWorld } from "../lib/world.ts";
import { writeUsers, join, userId } from "../lib/users.ts";

test("written users join with their password; wrong and blocked ones are refused", async () => {
  await installSystem("release-6.1.2");
  const world = await createWorld("spike-a", "Spike A");
  await writeUsers(world, [
    { id: userId("alice"), name: "alice", role: 4, password: "pw-a" },
    { id: userId("bob"), name: "bob", role: 1, password: "pw-b" },
    { id: userId("carol"), name: "carol", role: 1, password: null },
  ]);
  await linkWorld(1, "spike-a");
  const table = await startTable(1, { world: "spike-a" });
  try {
    const alice = await join(1, userId("alice"), "pw-a");
    assert.ok(alice.ok, `alice refused: ${alice.status}`);
    assert.ok(alice.cookie, "alice got no session cookie");
    assert.ok((await join(1, userId("bob"), "pw-b")).ok, "bob refused");
    assert.equal((await join(1, userId("bob"), "wrong")).ok, false, "bob joined with a wrong password");
    assert.equal((await join(1, userId("carol"), "")).ok, false, "blocked carol joined without a password");
    assert.equal((await join(1, userId("carol"), "pw-c")).ok, false, "blocked carol joined");

    const game = await request(table, "/play/1/game", { headers: { cookie: `session=${alice.cookie}` } });
    assert.equal(game.status, 200, `alice's session did not open the game: ${game.status} ${game.headers.location ?? ""}`);
    const anonymous = await request(table, "/play/1/game");
    assert.notEqual(anonymous.status, 200, "the game opened without a session");
  } finally {
    await table.stop();
  }

  // A member removed later is blocked even with the password they knew.
  await writeUsers(world, [{ id: userId("bob"), name: "bob", role: 1, password: null }]);
  const again = await startTable(1, { world: "spike-a" });
  try {
    assert.equal((await join(1, userId("bob"), "pw-b")).ok, false, "removed bob joined with his old password");
    assert.ok((await join(1, userId("alice"), "pw-a")).ok, "alice refused after the rewrite");
  } finally {
    await again.stop();
    await unlinkWorld(1, "spike-a");
  }
});
