import { test } from "node:test";
import assert from "node:assert/strict";
import type { Campaign } from "../src/campaigns.ts";
import { canDelete, canLoad, canManage, canPlay, canSee, canUnload, foundryRole } from "../src/rules.ts";
import type { Person, TableView } from "../src/rules.ts";

const person = (uid: string, admin = false): Person => ({ uid, name: uid, admin });
const owner = person("owner");
const gm = person("gm");
const player = person("player");
const outsider = person("outsider");
const removed = person("removed");
const admin = person("root", true);

const camp: Campaign = {
  id: "c-1",
  title: "Camp",
  owner: "owner",
  members: { owner: "gm", gm: "gm", player: "player", removed: "removed" },
  created: "2026-12-12T00:00:00.000Z",
};
const other: Campaign = { ...camp, id: "c-2" };

const free: TableView = { n: 1, users: 0 };
const loadedFree: TableView = { n: 1, campaignId: "c-1", users: 0 };
const inUse: TableView = { n: 1, campaignId: "c-1", users: 2 };

const all: [string, Person][] = [
  ["owner", owner], ["gm", gm], ["player", player], ["non-member", outsider], ["removed", removed], ["admin", admin],
];

function expectFor(fn: (p: Person) => boolean, yes: string[]) {
  for (const [name, p] of all) assert.equal(fn(p), yes.includes(name), name);
}

test("canSee: members and the admin", () => {
  expectFor((p) => canSee(p, camp), ["owner", "gm", "player", "admin"]);
});

test("canManage: GMs and the admin", () => {
  expectFor((p) => canManage(p, camp), ["owner", "gm", "admin"]);
});

test("canDelete: the owner and the admin", () => {
  expectFor((p) => canDelete(p, camp), ["owner", "admin"]);
});

test("canLoad on a free table", () => {
  expectFor((p) => canLoad(p, camp, free, false).ok, ["owner", "gm", "player", "admin"]);
  assert.deepEqual(canLoad(outsider, camp, free, false), { ok: false, reason: "not-member" });
  assert.deepEqual(canLoad(removed, camp, free, false), { ok: false, reason: "not-member" });
});

test("admin may load onto a table in use", () => {
  assert.deepEqual(canLoad(admin, camp, inUse, false), { ok: true });
});

test("a member may not, reason in-use", () => {
  for (const p of [owner, gm, player]) assert.deepEqual(canLoad(p, camp, inUse, false), { ok: false, reason: "in-use" });
});

test("no one may load a campaign that is loaded elsewhere", () => {
  for (const p of [owner, gm, player, admin]) assert.deepEqual(canLoad(p, camp, free, true), { ok: false, reason: "loaded-elsewhere" });
  assert.deepEqual(canLoad(outsider, camp, free, true), { ok: false, reason: "not-member" });
});

test("canUnload: members while free, admin always", () => {
  expectFor((p) => canUnload(p, loadedFree, camp), ["owner", "gm", "player", "admin"]);
});

test("a member may not unload a table in use", () => {
  expectFor((p) => canUnload(p, inUse, camp), ["admin"]);
});

test("canUnload: a member of another campaign may not", () => {
  expectFor((p) => canUnload(p, loadedFree, other), ["admin"]);
  assert.equal(canUnload(player, loadedFree, undefined), false);
  assert.equal(canUnload(admin, free, undefined), true);
});

test("canPlay: members of the loaded campaign and the admin", () => {
  expectFor((p) => canPlay(p, loadedFree, camp), ["owner", "gm", "player", "admin"]);
  expectFor((p) => canPlay(p, inUse, camp), ["owner", "gm", "player", "admin"]);
});

test("canPlay: a member of another campaign may not", () => {
  const view: TableView = { n: 1, campaignId: "c-2", users: 0 };
  assert.equal(canPlay(player, view, camp), false);
  assert.equal(canPlay(player, free, undefined), false);
});

test("a removed member sees nothing and may not play", () => {
  assert.equal(canSee(removed, camp), false);
  assert.equal(canManage(removed, camp), false);
  assert.equal(canDelete(removed, camp), false);
  assert.equal(canPlay(removed, loadedFree, camp), false);
  assert.equal(canUnload(removed, loadedFree, camp), false);
  assert.equal(canLoad(removed, camp, free, false).ok, false);
});

test("foundryRole maps roles to Foundry numbers", () => {
  assert.equal(foundryRole("gm"), 4);
  assert.equal(foundryRole("player"), 1);
  assert.equal(foundryRole("removed"), 0);
});

test("inherited property names are not members", () => {
  for (const uid of ["constructor", "toString", "__proto__", "hasOwnProperty"]) {
    const p = person(uid);
    assert.equal(canSee(p, camp), false, uid);
    assert.equal(canManage(p, camp), false, uid);
    assert.equal(canDelete(p, camp), false, uid);
    assert.deepEqual(canLoad(p, camp, free, false), { ok: false, reason: "not-member" }, uid);
    assert.equal(canUnload(p, loadedFree, camp), false, uid);
    assert.equal(canPlay(p, loadedFree, camp), false, uid);
  }
});
