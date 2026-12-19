// LDAP sign-in and the emergency admin, against a throwaway slapd in the FreeIPA layout.
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import type { LdapConfig } from "../src/config.ts";
import { adminSignIn } from "../src/auth/admin.ts";
import { escapeFilter, ldapIsMember, ldapMembers, ldapSignIn, LdapUnavailable } from "../src/auth/ldap.ts";
import { RateLimit } from "../src/auth/ratelimit.ts";
import { findSlapd, startLdap, type LdapFixture } from "./fixtures/ldap/slapd.ts";

const REQUIRED = process.env.TABLETOP_TEST_LDAP === "1";
const HAVE_SLAPD = findSlapd() !== undefined;
if (!HAVE_SLAPD) console.log("note: slapd not found, the LDAP tests are skipped");
const skip = !HAVE_SLAPD && !REQUIRED;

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
    assert.deepEqual(await ldapSignIn(cfg, "tabletop", "alice", "alice-test-password"), {
      uid: "alice",
      name: "Alice Archer",
      admin: false,
    });
  });

  test("carol, who is not in the group, gets null", async () => {
    assert.equal(await ldapSignIn(cfg, "tabletop", "carol", "carol-test-password"), null);
  });

  test("a wrong password and an unknown uid get null", async () => {
    assert.equal(await ldapSignIn(cfg, "tabletop", "alice", "nope"), null);
    assert.equal(await ldapSignIn(cfg, "tabletop", "nobody", "x"), null);
  });

  test("a filter-injection uid gets null and is escaped", async () => {
    assert.equal(await ldapSignIn(cfg, "tabletop", "*)(uid=*", "alice-test-password"), null);
    assert.equal(await ldapSignIn(cfg, "tabletop", "*", "alice-test-password"), null);
    assert.equal(escapeFilter("*)(uid=*"), "\\2a\\29\\28uid=\\2a");
  });

  test("an empty password gets null, also for the unlocked-looking uid", async () => {
    assert.equal(await ldapSignIn(cfg, "tabletop", "alice", ""), null);
    assert.equal(await ldapSignIn(cfg, "tabletop", "dave", ""), null);
  });

  test("dave, who is locked, gets null", async () => {
    assert.equal(await ldapSignIn(cfg, "tabletop", "dave", "anything"), null);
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

  test("a wrong service password is LdapUnavailable, not a refusal", async () => {
    const bad = { ...cfg, bindPassword: "wrong" };
    await assert.rejects(ldapSignIn(bad, "tabletop", "alice", "alice-test-password"), LdapUnavailable);
    await assert.rejects(ldapMembers(bad, "tabletop"), LdapUnavailable);
  });

  test("a server certificate not signed by the given CA is LdapUnavailable", async () => {
    const wrong = { ...cfg, ca: fx.otherCa };
    await assert.rejects(ldapSignIn(wrong, "tabletop", "alice", "alice-test-password"), LdapUnavailable);
    await assert.rejects(ldapMembers(wrong, "tabletop"), LdapUnavailable);
    await assert.rejects(ldapIsMember(wrong, "tabletop", "alice"), LdapUnavailable);
  });

  test("a plain ldap:// URL is refused", async () => {
    const plain = { ...cfg, url: cfg.url.replace("ldaps://", "ldap://") };
    await assert.rejects(ldapMembers(plain, "tabletop"), LdapUnavailable);
  });

  test("with the directory stopped, every call throws LdapUnavailable", async () => {
    const second = await startLdap();
    const down: LdapConfig = { url: second.url, ca: second.ca, bindDn: second.bindDn, bindPassword: second.bindPassword, userBase: second.userBase, groupBase: second.groupBase };
    assert.ok(await ldapSignIn(down, "tabletop", "alice", "alice-test-password"));
    await second.stop();
    await assert.rejects(ldapSignIn(down, "tabletop", "alice", "alice-test-password"), LdapUnavailable);
    await assert.rejects(ldapMembers(down, "tabletop"), LdapUnavailable);
    await assert.rejects(ldapIsMember(down, "tabletop", "alice"), LdapUnavailable);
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
  test("refuses after ten failures within five minutes", () => {
    let t = 0;
    const rl = new RateLimit(10, 300_000, () => t);
    for (let i = 0; i < 10; i++) {
      assert.equal(rl.allowed("alice", `10.0.0.${i}`), true, `attempt ${i + 1}`);
      rl.fail("alice", `10.0.0.${i}`);
    }
    assert.equal(rl.allowed("alice", "10.9.9.9"), false, "eleventh attempt, by uid");
    assert.equal(rl.allowed("bob", "10.9.9.9"), true);
  });

  test("keys by address too", () => {
    const rl = new RateLimit(3, 1000, () => 0);
    for (const u of ["a", "b", "c"]) rl.fail(u, "1.2.3.4");
    assert.equal(rl.allowed("d", "1.2.3.4"), false);
    assert.equal(rl.allowed("d", "5.6.7.8"), true);
  });

  test("failures age out and a success clears the uid", () => {
    let t = 0;
    const rl = new RateLimit(2, 1000, () => t);
    rl.fail("a", "x");
    rl.fail("a", "x");
    assert.equal(rl.allowed("a", "y"), false);
    t = 1001;
    assert.equal(rl.allowed("a", "x"), true);
    rl.fail("a", "x");
    rl.fail("a", "x");
    rl.succeed("a");
    assert.equal(rl.allowed("a", "y"), true);
    assert.equal(rl.allowed("b", "x"), false, "the address count stays");
  });
});
