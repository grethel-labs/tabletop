// LDAP sign-in and the emergency admin, against a throwaway slapd in the FreeIPA layout.
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import {
  BusyError, ConstraintViolationError, InappropriateAuthError, InsufficientAccessError,
  InvalidCredentialsError, UnavailableError, UnwillingToPerformError, Client,
} from "ldapts";
import type { LdapConfig } from "../src/config.ts";
import { adminSignIn, RESERVED_UIDS } from "../src/auth/admin.ts";
import { escapeFilter, GroupNotFound, isUserRefusal, ldapAccess, ldapIsMember, ldapMembers, ldapSignIn, LdapUnavailable } from "../src/auth/ldap.ts";
import { RateLimit } from "../src/auth/ratelimit.ts";
import { findSlapd, startLdap, type LdapFixture } from "./fixtures/ldap/slapd.ts";

const REQUIRED = process.env.TABLETOP_TEST_LDAP === "1";
const HAVE_SLAPD = findSlapd() !== undefined;
if (!HAVE_SLAPD) console.log("note: slapd not found, the LDAP tests are skipped");
const skip = !HAVE_SLAPD && !REQUIRED;
// Who is let in: the players' group, no admin groups (as in 0.1.0), or with them.
const PLAYERS = { group: "tabletop", adminGroups: [] };
const ADMINS = { group: "tabletop", adminGroups: ["fleet-admins"] };

test("slapd is present when TABLETOP_TEST_LDAP=1", () => {
  if (REQUIRED) assert.ok(HAVE_SLAPD, "TABLETOP_TEST_LDAP=1 but slapd was not found");
});

describe("LDAP", { skip }, () => {
  let fx: LdapFixture;
  let cfg: LdapConfig;

  before(async () => {
    fx = await startLdap();
    cfg = { url: fx.url, ca: fx.ca, bindDn: fx.bindDn, bindPassword: fx.bindPassword, userBase: fx.userBase, groupBase: fx.groupBase };
  });
  after(async () => {
    await fx?.stop();
  });

  test("alice signs in", async () => {
    assert.deepEqual(await ldapSignIn(cfg, PLAYERS, "alice", "alice-test-password"), {
      uid: "alice",
      name: "Alice Archer",
      admin: false,
    });
  });

  test("carol, who is not in the group, gets null", async () => {
    assert.equal(await ldapSignIn(cfg, PLAYERS, "carol", "carol-test-password"), null);
  });

  test("a wrong password and an unknown uid get null", async () => {
    assert.equal(await ldapSignIn(cfg, PLAYERS, "alice", "nope"), null);
    assert.equal(await ldapSignIn(cfg, PLAYERS, "nobody", "x"), null);
  });

  test("a filter-injection uid gets null and is escaped", async () => {
    assert.equal(await ldapSignIn(cfg, PLAYERS, "*)(uid=*", "alice-test-password"), null);
    assert.equal(await ldapSignIn(cfg, PLAYERS, "*", "alice-test-password"), null);
    assert.equal(escapeFilter("*)(uid=*"), "\\2a\\29\\28uid=\\2a");
  });

  test("an empty password gets null, also for the unlocked-looking uid", async () => {
    assert.equal(await ldapSignIn(cfg, PLAYERS, "alice", ""), null);
    assert.equal(await ldapSignIn(cfg, PLAYERS, "dave", ""), null);
  });

  test("dave, who is locked, gets null", async () => {
    assert.equal(await ldapSignIn(cfg, PLAYERS, "dave", "anything"), null);
  });

  test("ldapMembers returns alice and bob", async () => {
    const people = await ldapMembers(cfg, "tabletop");
    assert.deepEqual(people.map((p) => p.uid).sort(), ["alice", "bob"]);
    assert.equal(people.find((p) => p.uid === "bob")?.name, "Bob Brewer");
  });

  test("ldapMembers throws for a group that does not exist", async () => {
    await assert.rejects(ldapMembers(cfg, "missing"), LdapUnavailable);
  });

  test("ldapIsMember: true for bob, false for carol and for an unknown uid", async () => {
    assert.equal(await ldapIsMember(cfg, "tabletop", "bob"), true);
    assert.equal(await ldapIsMember(cfg, "tabletop", "carol"), false);
    assert.equal(await ldapIsMember(cfg, "tabletop", "nobody"), false);
    assert.equal(await ldapIsMember(cfg, "other", "carol"), true);
  });

  test("ldapIsMember: only the exact uid, not a case or space variant", async () => {
    assert.equal(await ldapIsMember(cfg, "tabletop", "bob"), true);
    assert.equal(await ldapIsMember(cfg, "tabletop", "BOB"), false);
    assert.equal(await ldapIsMember(cfg, "tabletop", "Bob"), false);
    assert.equal(await ldapIsMember(cfg, "tabletop", " bob"), false);
    assert.equal(await ldapIsMember(cfg, "tabletop", "bob "), false);
  });

  test("a wrong service password is LdapUnavailable, not a refusal", async () => {
    const bad = { ...cfg, bindPassword: "wrong" };
    await assert.rejects(ldapSignIn(bad, PLAYERS, "alice", "alice-test-password"), LdapUnavailable);
    await assert.rejects(ldapMembers(bad, "tabletop"), LdapUnavailable);
  });

  test("a server certificate not signed by the given CA is LdapUnavailable", async () => {
    const wrong = { ...cfg, ca: fx.otherCa };
    await assert.rejects(ldapSignIn(wrong, PLAYERS, "alice", "alice-test-password"), LdapUnavailable);
    await assert.rejects(ldapMembers(wrong, "tabletop"), LdapUnavailable);
    await assert.rejects(ldapIsMember(wrong, "tabletop", "alice"), LdapUnavailable);
  });

  test("a plain ldap:// URL is refused", async () => {
    const plain = { ...cfg, url: cfg.url.replace("ldaps://", "ldap://") };
    await assert.rejects(ldapMembers(plain, "tabletop"), LdapUnavailable);
  });

  test("with the directory stopped, every call throws LdapUnavailable", async () => {
    const second = await startLdap();
    try {
      const down: LdapConfig = { url: second.url, ca: second.ca, bindDn: second.bindDn, bindPassword: second.bindPassword, userBase: second.userBase, groupBase: second.groupBase };
      assert.ok(await ldapSignIn(down, PLAYERS, "alice", "alice-test-password"));
      await second.stop();
      await assert.rejects(ldapSignIn(down, PLAYERS, "alice", "alice-test-password"), LdapUnavailable);
      await assert.rejects(ldapMembers(down, "tabletop"), LdapUnavailable);
      await assert.rejects(ldapIsMember(down, "tabletop", "alice"), LdapUnavailable);
    } finally {
      await second.stop();
    }
  });

  test("userBase written with spaces after the commas still finds the members", async () => {
    const spaced = { ...cfg, userBase: cfg.userBase.replaceAll(",", ", "), groupBase: cfg.groupBase.replaceAll(",", ", ") };
    assert.deepEqual((await ldapMembers(spaced, "tabletop")).map((p) => p.uid).sort(), ["alice", "bob"]);
    assert.ok(await ldapSignIn(spaced, PLAYERS, "alice", "alice-test-password"));
    assert.equal(await ldapIsMember(spaced, "tabletop", "bob"), true);
  });

  test("reserved uids are never admitted: admin is in the group but refused", async () => {
    assert.deepEqual([...RESERVED_UIDS].sort(), ["admin", "tabletop-portal"]);
    assert.equal(await ldapSignIn(cfg, PLAYERS, "admin", "admin-ldap-test-password"), null);
    assert.equal(await ldapSignIn(cfg, PLAYERS, "ADMIN", "admin-ldap-test-password"), null);
    assert.equal(await ldapIsMember(cfg, "tabletop", "admin"), false);
    assert.equal(await ldapIsMember(cfg, "tabletop", "tabletop-portal"), false);
    assert.ok(!(await ldapMembers(cfg, "tabletop")).some((p) => p.uid === "admin"));
  });

  test("the reader sees only its scope: people's sn and passwords are hidden", async () => {
    const c = new Client({ url: fx.url, tlsOptions: { ca: fx.ca } });
    try {
      await c.bind(fx.bindDn, fx.bindPassword);
      const { searchEntries } = await c.search(fx.userBase, { filter: "(uid=alice)", attributes: ["uid", "sn", "userPassword"] });
      assert.equal(searchEntries[0]?.uid, "alice");
      const hidden = (v: unknown): boolean => v === undefined || (Array.isArray(v) && v.length === 0);
      assert.ok(hidden(searchEntries[0]?.sn), "sn is outside the read scope");
      assert.ok(hidden(searchEntries[0]?.userPassword), "passwords are never readable");
    } finally {
      await c.unbind();
    }
  });

  test("people the reader cannot read: ldapMembers throws, it does not return []", async () => {
    const blind = { ...cfg, bindDn: fx.groupsOnlyDn, bindPassword: fx.groupsOnlyPassword };
    await assert.rejects(ldapMembers(blind, "tabletop"), LdapUnavailable);
  });

  test("a group whose only member was deleted throws; a deleted member beside a live one is skipped", async () => {
    await assert.rejects(ldapMembers(cfg, "stale"), LdapUnavailable);
    assert.deepEqual((await ldapMembers(cfg, "mixed")).map((p) => p.uid), ["alice"]);
  });

  test("a group holding only a reserved person is valid and empty", async () => {
    assert.deepEqual(await ldapMembers(cfg, "onlyadmin"), []);
  });

  test("a member outside userBase (the reader itself) is not a person", async () => {
    assert.deepEqual((await ldapMembers(cfg, "withsys")).map((p) => p.uid), ["alice"]);
    const odd = { ...cfg, userBase: cfg.userBase.toUpperCase().replaceAll(",", " , ").replace("CN=", "cn =") };
    assert.deepEqual((await ldapMembers(odd, "withsys")).map((p) => p.uid), ["alice"]);
  });

  test("a group whose members are all outside userBase throws, it does not read as empty", async () => {
    await assert.rejects(ldapMembers(cfg, "outside"), LdapUnavailable);
  });

  test("the reserved check also covers the entry found, not only the typed uid", async () => {
    assert.equal(await ldapSignIn(cfg, PLAYERS, "admin ", "admin-ldap-test-password"), null);
    assert.equal(await ldapIsMember(cfg, "tabletop", "admin "), false);
    assert.equal(await ldapIsMember(cfg, "tabletop", "ADMIN"), false);
  });

  test("a missing group refuses sign-in and membership, and ldapMembers throws", async () => {
    assert.equal(await ldapSignIn(cfg, { group: "missing", adminGroups: [] }, "alice", "alice-test-password"), null);
    assert.equal(await ldapIsMember(cfg, "missing", "alice"), false);
    await assert.rejects(ldapMembers(cfg, "missing"), LdapUnavailable);
  });

  // --- admin groups (docs/design-admins.md)

  test("a direct member of an admin group signs in as admin, even outside the players' group", async () => {
    assert.deepEqual(await ldapSignIn(cfg, ADMINS, "carol", "carol-test-password"), { uid: "carol", name: "Carol Cooper", admin: true });
    assert.deepEqual(await ldapSignIn(cfg, ADMINS, "bob", "bob-test-password"), { uid: "bob", name: "Bob Brewer", admin: true });
    assert.deepEqual(await ldapSignIn(cfg, ADMINS, "alice", "alice-test-password"), { uid: "alice", name: "Alice Archer", admin: false });
  });

  test("an admin still needs the right password", async () => {
    assert.equal(await ldapSignIn(cfg, ADMINS, "carol", "nope"), null);
  });

  test("without admin groups an admin-group member outside the players' group is refused", async () => {
    assert.equal(await ldapSignIn(cfg, PLAYERS, "carol", "carol-test-password"), null);
    assert.equal((await ldapSignIn(cfg, PLAYERS, "bob", "bob-test-password"))?.admin, false);
  });

  test("an admin group that does not exist counts as empty and stops nothing", async () => {
    assert.equal(await ldapSignIn(cfg, { group: "tabletop", adminGroups: ["no-such-group"] }, "carol", "carol-test-password"), null);
    assert.equal((await ldapSignIn(cfg, { group: "tabletop", adminGroups: ["no-such-group"] }, "alice", "alice-test-password"))?.admin, false);
    assert.equal((await ldapSignIn(cfg, { group: "tabletop", adminGroups: ["no-such-group", "fleet-admins"] }, "carol", "carol-test-password"))?.admin, true);
  });

  test("only direct members of an admin group are admins: a group inside it does not count", async () => {
    // outside holds the group other, which holds carol.
    assert.equal(await ldapSignIn(cfg, { group: "tabletop", adminGroups: ["outside"] }, "carol", "carol-test-password"), null);
  });

  test("the Directory's admin person stays refused through an admin group", async () => {
    assert.equal(await ldapSignIn(cfg, { group: "tabletop", adminGroups: ["onlyadmin"] }, "admin", "admin-ldap-test-password"), null);
    assert.deepEqual(await ldapAccess(cfg, { group: "tabletop", adminGroups: ["onlyadmin"] }, "admin"), { member: false, admin: false });
  });

  test("ldapAccess: member and admin for the exact uid only", async () => {
    assert.deepEqual(await ldapAccess(cfg, ADMINS, "carol"), { member: false, admin: true });
    assert.deepEqual(await ldapAccess(cfg, ADMINS, "bob"), { member: true, admin: true });
    assert.deepEqual(await ldapAccess(cfg, ADMINS, "alice"), { member: true, admin: false });
    assert.deepEqual(await ldapAccess(cfg, ADMINS, "Carol"), { member: false, admin: false });
    assert.deepEqual(await ldapAccess(cfg, ADMINS, "nobody"), { member: false, admin: false });
    assert.deepEqual(await ldapAccess(cfg, { group: "tabletop", adminGroups: ["no-such-group"] }, "carol"), { member: false, admin: false });
  });

  test("ldapMembers of a group that does not exist throws GroupNotFound, an LdapUnavailable", async () => {
    await assert.rejects(ldapMembers(cfg, "no-such-group"), (e: unknown) => e instanceof GroupNotFound && e instanceof LdapUnavailable);
    await assert.rejects(ldapMembers({ ...cfg, bindPassword: "wrong" }, "fleet-admins"), (e: unknown) => e instanceof LdapUnavailable && !(e instanceof GroupNotFound));
    assert.deepEqual((await ldapMembers(cfg, "fleet-admins")).map((p) => p.uid).sort(), ["bob", "carol"]);
  });
});

describe("what a failed user bind means", () => {
  test("locked, lockout and policy refusals are refusals", () => {
    for (const e of [new InvalidCredentialsError("x"), new UnwillingToPerformError("Account inactivated"),
      new ConstraintViolationError("Too many failed logins"), new InappropriateAuthError("x"), new InsufficientAccessError("x")]) {
      assert.equal(isUserRefusal(e), true, e.name);
    }
  });
  test("outages are not refusals", () => {
    for (const e of [new BusyError("x"), new UnavailableError("x"), new Error("connect ECONNREFUSED"), "boom", undefined]) {
      assert.equal(isUserRefusal(e), false);
    }
  });
});

describe("emergency admin", () => {
  const cfg = { adminPassword: "a-long-admin-password" };

  test("signs in with the right password", () => {
    assert.deepEqual(adminSignIn(cfg, "admin", "a-long-admin-password"), { uid: "admin", name: "Administrator", admin: true });
  });

  test("is refused otherwise", () => {
    assert.equal(adminSignIn(cfg, "admin", "wrong"), null);
    assert.equal(adminSignIn(cfg, "root", "a-long-admin-password"), null);
    assert.equal(adminSignIn(cfg, "admin", ""), null);
    assert.equal(adminSignIn({ adminPassword: "" }, "admin", ""), null);
  });
});

describe("RateLimit", () => {
  test("eleven attempts started before any result: the eleventh is refused", () => {
    const rl = new RateLimit(10, 300_000, () => 0);
    for (let i = 0; i < 10; i++) assert.equal(rl.begin("alice", `10.0.0.${i}`), true, `attempt ${i + 1}`);
    assert.equal(rl.begin("alice", "10.9.9.9"), false, "eleventh, by uid");
    assert.equal(rl.begin("bob", "10.9.9.9"), true);
  });

  test("keys by address too", () => {
    const rl = new RateLimit(3, 1000, () => 0);
    for (const u of ["a", "b", "c"]) assert.equal(rl.begin(u, "1.2.3.4"), true);
    assert.equal(rl.begin("d", "1.2.3.4"), false);
    assert.equal(rl.begin("d", "5.6.7.8"), true);
  });

  test("attempts age out and a success clears the uid", () => {
    let t = 0;
    const rl = new RateLimit(2, 1000, () => t);
    rl.begin("a", "x");
    rl.begin("a", "x");
    assert.equal(rl.begin("a", "y"), false);
    t = 1001;
    assert.equal(rl.begin("a", "x"), true);
    rl.succeed("a", "x");
    assert.equal(rl.begin("a", "x"), true);
    assert.equal(rl.begin("a", "x"), true);
    assert.equal(rl.begin("a", "x"), false);
  });

  test("the sweep runs once per window, not on every call", () => {
    let calls = 0;
    const rl = new RateLimit(5, 1000, () => (calls++, 0));
    for (let i = 0; i < 5000; i++) rl.begin(`u${i}`, `a${i}`);
    calls = 0;
    for (let i = 0; i < 2000; i++) rl.begin(`v${i}`, `b${i}`);
    assert.ok(calls < 100_000, `${calls} clock reads`);
  });

  test("expired keys are swept", () => {
    let t = 0;
    const rl = new RateLimit(1, 1000, () => t);
    for (let i = 0; i < 20_000; i++) rl.begin(`u${i}`, `a${i}`);
    t = 5000;
    rl.begin("late", "late");
    assert.ok(rl.size() <= 4, `size ${rl.size()}`);
  });
});
