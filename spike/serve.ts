// Spike helper: run both tables (worlds spike-a, spike-b, user alice with pw-1 / pw-2) and
// the proxy on 127.0.0.1:8080 (with /handoff/<n>/alice) until SIGTERM, for a real browser.
import { startTable, type TableProcess } from "./lib/foundry.ts";
import { installSystem, createWorld, linkWorld, unlinkWorld } from "./lib/world.ts";
import { writeUsers, userId } from "./lib/users.ts";
import { startProxy } from "./proxy.ts";

await installSystem("release-6.1.2");
const tables: TableProcess[] = [];
for (const [n, id] of [[1, "spike-a"], [2, "spike-b"]] as const) {
  const world = await createWorld(id, id);
  await writeUsers(world, [{ id: userId("alice"), name: "alice", role: 4, password: `pw-${n}` }]);
  await linkWorld(n, id);
  tables.push(await startTable(n, { world: id }));
}
const proxy = await startProxy({ passwords: { alice: { 1: "pw-1", 2: "pw-2" } } });
console.log("serving on 127.0.0.1:8080");
process.once("SIGTERM", async () => {
  await proxy.stop();
  for (const t of tables) await t.stop();
  await unlinkWorld(1, "spike-a");
  await unlinkWorld(2, "spike-b");
  process.exit(0);
});
