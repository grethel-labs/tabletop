import { test } from "node:test";
import assert from "node:assert/strict";
import { loadConfig, ConfigError } from "../src/config.ts";

const base = {
  TABLETOP_ADMIN_PASSWORD: "admin-password-0123",
  TABLETOP_PORTAL_KEY: "portal-key-0123456789",
  TABLETOP_OIDC_ISSUER: "https://idp.example/",
  TABLETOP_OIDC_CLIENT_ID: "tabletop",
  TABLETOP_OIDC_CLIENT_SECRET: "oidc-secret",
};
const ldap = {
  TABLETOP_LDAP_URL: "ldaps://ldap.example",
  TABLETOP_LDAP_BIND_DN: "cn=svc,dc=example",
  TABLETOP_LDAP_BIND_PASSWORD: "ldap-secret",
  TABLETOP_LDAP_USER_BASE: "ou=people,dc=example",
  TABLETOP_LDAP_GROUP_BASE: "ou=groups,dc=example",
};

test("splits license keys and trims them", () => {
  const c = loadConfig({ ...base, TABLETOP_LICENSE_KEYS: " AAAA-1 , BBBB-2 " });
  assert.deepEqual(c.licenseKeys, ["AAAA-1", "BBBB-2"]);
});

test("defaults", () => {
  const c = loadConfig(base);
  assert.equal(c.foundryVersion, "14.371");
  assert.equal(c.group, "tabletop");
  assert.equal(c.port, 8080);
  assert.equal(c.dataDir, "/data");
  assert.equal(c.cacheDir, "/data/cache");
  assert.equal(c.membershipRefreshMinutes, 15);
  assert.deepEqual(c.licenseKeys, []);
  assert.deepEqual(c.trustedProxies, []);
  assert.equal(c.dnd5e.tag, "release-6.1.2");
  assert.equal(c.dnd5e.size, 109027068);
  assert.equal(c.ldap, undefined);
});

test("reads LDAP, OIDC and list settings", () => {
  const c = loadConfig({ ...base, ...ldap, TABLETOP_TRUSTED_PROXIES: "10.0.0.0/8, 127.0.0.1/32", TABLETOP_PORT: "9000" });
  assert.equal(c.ldap?.userBase, "ou=people,dc=example");
  assert.equal(c.oidc?.clientId, "tabletop");
  assert.deepEqual(c.trustedProxies, ["10.0.0.0/8", "127.0.0.1/32"]);
  assert.equal(c.port, 9000);
});

test("needs at least one sign-in method besides the admin", () => {
  assert.throws(
    () => loadConfig({ TABLETOP_ADMIN_PASSWORD: base.TABLETOP_ADMIN_PASSWORD, TABLETOP_PORTAL_KEY: base.TABLETOP_PORTAL_KEY }),
    (e) => e instanceof ConfigError && /ldap_url or oidc_issuer/.test(e.message),
  );
});

test("partial LDAP settings are an error", () => {
  assert.throws(
    () => loadConfig({ ...base, TABLETOP_LDAP_URL: "ldaps://ldap.example" }),
    (e) => e instanceof ConfigError && /ldap_bind_dn/.test(e.message),
  );
});

test("admin password and portal key are required, at least 16 characters", () => {
  const { TABLETOP_ADMIN_PASSWORD, TABLETOP_PORTAL_KEY, ...rest } = base;
  assert.throws(() => loadConfig({ ...rest, TABLETOP_PORTAL_KEY }), /admin_password/);
  assert.throws(() => loadConfig({ ...rest, TABLETOP_ADMIN_PASSWORD }), /portal_key/);
  assert.throws(() => loadConfig({ ...base, TABLETOP_ADMIN_PASSWORD: "short" }), /admin_password/);
  assert.throws(() => loadConfig({ ...base, TABLETOP_PORTAL_KEY: "short" }), /portal_key/);
});

test("error messages never contain secret values", () => {
  const { TABLETOP_LDAP_USER_BASE, ...partial } = ldap;
  try {
    loadConfig({ ...base, ...partial, TABLETOP_LDAP_BIND_PASSWORD: "s3cr3t-value", TABLETOP_ADMIN_PASSWORD: "tiny" });
    assert.fail("expected ConfigError");
  } catch (e) {
    assert.ok(e instanceof ConfigError);
    assert.ok(!e.message.includes("s3cr3t-value"));
    assert.ok(!e.message.includes("tiny"));
    assert.match(e.message, /ldap_user_base/);
  }
});

test("rejects a bad port", () => {
  assert.throws(() => loadConfig({ ...base, TABLETOP_PORT: "abc" }), /port/);
});
