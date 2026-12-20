import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, readdirSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { ensureLayout } from "../src/layout.ts";
import { CampaignStore } from "../src/campaigns.ts";

const WORLD = { coreVersion: "14.371", systemVersion: "6.1.2" };

function setup() {
  const root = mkdtempSync(resolve(tmpdir(), "campaigns-"));
  const layout = ensureLayout(resolve(root, "data"), resolve(root, "cache"));
  return { layout, store: new CampaignStore(layout, WORLD) };
}

test("ensureLayout creates absolute paths", () => {
  const { layout } = setup();
  for (const p of [layout.campaigns, layout.shared.systems, layout.shared.modules, layout.tables, layout.portal, layout.trash, layout.cache]) {
    assert.ok(p.startsWith("/"));
    assert.ok(existsSync(p), p);
  }
});

test("create writes meta.json, world/ and assets/; list returns it", () => {
  const { layout, store } = setup();
  const c = store.create("Lost Mine", "alice");
  assert.match(c.id, /^c-[a-z2-7]{10}$/);
  assert.deepEqual(c.members, { alice: "gm" });
  const dir = resolve(layout.campaigns, c.id);
  assert.deepEqual(JSON.parse(readFileSync(resolve(dir, "meta.json"), "utf8")), c);
  assert.ok(existsSync(resolve(dir, "world")));
  assert.ok(existsSync(resolve(dir, "assets")));
  assert.deepEqual(store.list(), [c]);
  assert.deepEqual(store.get(c.id), c);
});

test("create writes world.json for Foundry 14", () => {
  const { layout, store } = setup();
  const c = store.create("Lost Mine", "alice");
  const world = JSON.parse(readFileSync(resolve(layout.campaigns, c.id, "world/world.json"), "utf8"));
  assert.deepEqual(world, {
    id: c.id,
    title: "Lost Mine",
    description: "",
    system: "dnd5e",
    systemVersion: "6.1.2",
    coreVersion: "14.371",
    compatibility: { minimum: "14", verified: "14.371" },
  });
});

test("update title rewrites world.json title and keeps other fields", () => {
  const { layout, store } = setup();
  const c = store.create("Old", "alice");
  const updated = store.update(c.id, { title: "New" });
  assert.equal(updated.title, "New");
  assert.equal(store.get(c.id)?.title, "New");
  const world = JSON.parse(readFileSync(resolve(layout.campaigns, c.id, "world/world.json"), "utf8"));
  assert.equal(world.title, "New");
  assert.equal(world.id, c.id);
  assert.equal(world.system, "dnd5e");
  assert.equal(world.coreVersion, "14.371");
});

test("update keeps the owner gm or removed: a removed owner stays removed until set back to gm", () => {
  const { store } = setup();
  const c = store.create("T", "alice");
  assert.equal(store.update(c.id, { members: { alice: "player", bob: "player" } }).members.alice, "gm");
  assert.equal(store.update(c.id, { members: { bob: "gm" } }).members.alice, "gm");
  assert.equal(store.update(c.id, { members: { alice: "removed", bob: "gm" } }).members.alice, "removed");
  assert.equal(store.update(c.id, { members: { bob: "gm" } }).members.alice, "removed", "leaving the owner out restored them");
  assert.equal(store.update(c.id, { title: "U" }).members.alice, "removed");
  assert.equal(store.get(c.id)?.members.alice, "removed");
  assert.equal(store.get(c.id)?.owner, "alice");
  assert.equal(store.update(c.id, { members: { alice: "gm", bob: "gm" } }).members.alice, "gm");
});

test("update keeps removed members listed", () => {
  const { store } = setup();
  const c = store.create("T", "alice");
  const u = store.update(c.id, { members: { alice: "gm", bob: "removed" } });
  assert.deepEqual(u.members, { alice: "gm", bob: "removed" });
});

test("update of an unknown campaign throws", () => {
  const { store } = setup();
  assert.throws(() => store.update("c-aaaaaaaaaa", { title: "x" }));
});

test("writes are atomic: a leftover meta.json.tmp is ignored", () => {
  const { layout, store } = setup();
  const c = store.create("T", "alice");
  writeFileSync(resolve(layout.campaigns, c.id, "meta.json.tmp"), "{ broken");
  assert.deepEqual(store.list(), [c]);
  // a campaign dir with only a tmp file is not listed
  mkdirSync(resolve(layout.campaigns, "c-bbbbbbbbbb"));
  writeFileSync(resolve(layout.campaigns, "c-bbbbbbbbbb", "meta.json.tmp"), "{}");
  assert.equal(store.list().length, 1);
  store.update(c.id, { title: "U" });
  assert.ok(!readdirSync(resolve(layout.campaigns, c.id)).includes("meta.json.tmp"));
});

test("remove moves to trash; purge honours 30 days", () => {
  const { layout, store } = setup();
  const c = store.create("T", "alice");
  const now = new Date("2026-12-12T10:00:00.000Z");
  store.remove(c.id, now);
  assert.equal(store.get(c.id), undefined);
  assert.deepEqual(store.list(), []);
  assert.deepEqual(readdirSync(layout.trash), [`${c.id}-${now.toISOString()}`]);
  const day = 24 * 60 * 60 * 1000;
  assert.deepEqual(store.purgeTrash(new Date(now.getTime() + 29 * day)), []);
  assert.equal(readdirSync(layout.trash).length, 1);
  assert.deepEqual(store.purgeTrash(new Date(now.getTime() + 31 * day)), [`${c.id}-${now.toISOString()}`]);
  assert.equal(readdirSync(layout.trash).length, 0);
});

test("ids are unique across 1000 creates", () => {
  const { store } = setup();
  const ids = new Set<string>();
  for (let i = 0; i < 1000; i++) ids.add(store.create(`t${i}`, "alice").id);
  assert.equal(ids.size, 1000);
});
