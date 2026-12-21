import { test } from "node:test";
import assert from "node:assert/strict";
import { loadConfig, ConfigError } from "../src/config.ts";

const base = {
  TABLETOP_ADMIN_PASSWORD: "admin-password-0123",
  TABLETOP_PORTAL_KEY: "portal-key-0123456789",
  TABLETOP_OIDC_ISSUER: "https://idp.example/",
  TABLETOP_OIDC_CLIENT_ID: "tabletop",
  TABLETOP_OIDC_CLIENT_SECRET: "oidc-secret",
  TABLETOP_PUBLIC_URL: "https://tabletop.example",
};
const ldap = {
  TABLETOP_LDAP_URL: "ldaps://ldap.example",
  TABLETOP_LDAP_BIND_DN: "cn=svc,dc=example",
  TABLETOP_LDAP_BIND_PASSWORD: "ldap-secret",
  TABLETOP_LDAP_USER_BASE: "ou=people,dc=example",
  TABLETOP_LDAP_GROUP_BASE: "ou=groups,dc=example",
  TABLETOP_LDAP_CA: "-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----\n",
};

test("splits license keys and trims them", () => {
  const c = loadConfig({ ...base, TABLETOP_LICENSE_KEYS: " AAAA-1 , BBBB-2 " });
  assert.deepEqual(c.licenseKeys, ["AAAA-1", "BBBB-2"]);
});

test("a license key listed twice, also with other dashes, spaces or case, is not a ConfigError: every key is kept as listed (design I2)", () => {
  for (const keys of ["AAAA-BBBB-CCCC, aaaabbbbcccc", "AAAABBBBCCCC,AAAA BBBB CCCC", "ABC,DEF,ABC"]) {
    assert.deepEqual(loadConfig({ ...base, TABLETOP_LICENSE_KEYS: keys }).licenseKeys, keys.split(",").map((k) => k.trim()), keys);
  }
});

test("a malformed public_url or foundry_version is a ConfigError naming the setting, without the value", () => {
  for (const bad of ["tabletop.example", "ftp://t.example", "https://user:pw@t.example", "https://t.example/portal", "https://t.example/?x=1", "https://t.example/#top", "not a url"]) {
    assert.throws(
      () => loadConfig({ ...base, TABLETOP_PUBLIC_URL: bad }),
      (e: unknown) => e instanceof ConfigError && /public_url/.test(e.message) && !e.message.includes(bad),
      bad,
    );
  }
  for (const bad of ["14", "v14.371", "14.371.1", "latest", "14.37a", "14..371"]) {
    assert.throws(
      () => loadConfig({ ...base, TABLETOP_FOUNDRY_VERSION: bad }),
      (e: unknown) => e instanceof ConfigError && /foundry_version/.test(e.message) && !e.message.includes(bad),
      bad,
    );
  }
  for (const good of ["https://t.example", "https://t.example/", "http://10.0.0.5:8080"]) assert.equal(loadConfig({ ...base, TABLETOP_PUBLIC_URL: good }).publicUrl, good);
  assert.equal(loadConfig({ ...base, TABLETOP_FOUNDRY_VERSION: "15.400" }).foundryVersion, "15.400");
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

test("no sign-in method besides the admin is not an error", () => {
  const c = loadConfig({ TABLETOP_ADMIN_PASSWORD: base.TABLETOP_ADMIN_PASSWORD, TABLETOP_PORTAL_KEY: base.TABLETOP_PORTAL_KEY });
  assert.deepEqual(c.signIn, []);
  assert.equal(c.ldapSource, undefined);
});

test("signIn lists the configured methods", () => {
  assert.deepEqual(loadConfig({ ...base, ...ldap, TABLETOP_PUBLIC_URL: "https://t.example" }).signIn, ["ldap", "oidc"]);
  assert.equal(loadConfig({ ...base, ...ldap, TABLETOP_PUBLIC_URL: "https://t.example" }).ldapSource, "tabletop");
});

const PEM = "-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----\n";
const opstend = {
  TABLETOP_ADMIN_PASSWORD: base.TABLETOP_ADMIN_PASSWORD,
  TABLETOP_PORTAL_KEY: base.TABLETOP_PORTAL_KEY,
  OPSTEND_DIRECTORY_URL: "ldaps://dir.example",
  OPSTEND_DIRECTORY_BIND_DN: "uid=svc,cn=users,cn=accounts,dc=example,dc=test",
  OPSTEND_DIRECTORY_TOKEN: "dir-token-value-xyz",
  OPSTEND_DIRECTORY_CA_FILE: "/run/ca.pem",
  OPSTEND_DIRECTORY_BASE_DN: "dc=example,dc=test",
};
const files = (m: Record<string, string>) => (p: string): string => {
  if (p in m) return m[p]!;
  throw new Error(`ENOENT secret-path-content ${p}`);
};

test("reads the OpsTend Directory settings", () => {
  const c = loadConfig(opstend, files({ "/run/ca.pem": PEM }));
  assert.equal(c.ldapSource, "opstend");
  assert.equal(c.ldap?.url, "ldaps://dir.example");
  assert.equal(c.ldap?.bindDn, opstend.OPSTEND_DIRECTORY_BIND_DN);
  assert.equal(c.ldap?.bindPassword, "dir-token-value-xyz");
  assert.equal(c.ldap?.ca, PEM);
  assert.equal(c.ldap?.userBase, "cn=users,cn=accounts,dc=example,dc=test");
  assert.equal(c.ldap?.groupBase, "cn=groups,cn=accounts,dc=example,dc=test");
  assert.deepEqual(c.signIn, ["ldap"]);
});

test("both setting sets are an error that names both and holds no value", () => {
  assert.throws(
    () => loadConfig({ ...opstend, ...ldap, TABLETOP_LDAP_CA: PEM }, files({ "/run/ca.pem": PEM })),
    (e) => e instanceof ConfigError && /both set/.test(e.message) && !e.message.includes("ldaps://"),
  );
});

test("an ldap:// URL names ldap_url", () => {
  assert.throws(
    () => loadConfig({ ...base, ...ldap, TABLETOP_LDAP_URL: "ldap://ldap.example", TABLETOP_LDAP_CA: PEM }),
    (e) => e instanceof ConfigError && /ldap_url/.test(e.message) && !e.message.includes("ldap.example"),
  );
});

test("a missing CA file names OPSTEND_DIRECTORY_CA_FILE and holds no secret", () => {
  assert.throws(
    () => loadConfig(opstend, files({})),
    (e) =>
      e instanceof ConfigError &&
      /OPSTEND_DIRECTORY_CA_FILE/.test(e.message) &&
      !e.message.includes("dir-token-value-xyz") &&
      !e.message.includes("/run/ca.pem") &&
      !e.message.includes("secret-path-content"),
  );
});

test("a CA without a certificate is an error", () => {
  assert.throws(() => loadConfig(opstend, files({ "/run/ca.pem": "not pem" })), /OPSTEND_DIRECTORY_CA_FILE/);
  assert.throws(() => loadConfig({ ...base, ...ldap, TABLETOP_LDAP_CA: "" }), /ldap_ca/);
});

test("an incomplete OpsTend set names the missing variable", () => {
  const { OPSTEND_DIRECTORY_TOKEN, ...rest } = opstend;
  assert.throws(() => loadConfig(rest, files({ "/run/ca.pem": PEM })), /OPSTEND_DIRECTORY_TOKEN/);
});

test("TABLETOP_LDAP_CA is PEM text or a path", () => {
  const fromText = loadConfig({ ...base, ...ldap, TABLETOP_LDAP_CA: PEM });
  assert.equal(fromText.ldap?.ca, PEM);
  const fromPath = loadConfig({ ...base, ...ldap, TABLETOP_LDAP_CA: "/etc/ca.pem" }, files({ "/etc/ca.pem": PEM }));
  assert.equal(fromPath.ldap?.ca, PEM);
  assert.throws(
    () => loadConfig({ ...base, ...ldap, TABLETOP_LDAP_CA: "/missing.pem" }, files({})),
    (e) => e instanceof ConfigError && /ldap_ca/.test(e.message) && !e.message.includes("/missing.pem"),
  );
});

test("the OpsTend sandbox environment loads with no sign-in method", () => {
  const hex = (c: string) => c.repeat(48);
  const c = loadConfig({
    TABLETOP_LICENSE_KEYS: `${hex("a")},${hex("b")}`,
    TABLETOP_ADMIN_PASSWORD: hex("c"),
    TABLETOP_PORTAL_KEY: hex("d"),
    TABLETOP_FOUNDRY_USERNAME: "someone",
    TABLETOP_FOUNDRY_PASSWORD: hex("e"),
  });
  assert.deepEqual(c.signIn, []);
  assert.equal(c.licenseKeys.length, 2);
});

test("OIDC without public_url is an error naming public_url", () => {
  const { TABLETOP_PUBLIC_URL, ...noUrl } = base;
  assert.throws(() => loadConfig(noUrl), /public_url/);
});

test("problems are collected into one error", () => {
  assert.throws(
    () => loadConfig({ TABLETOP_PORT: "x", TABLETOP_PORTAL_KEY: base.TABLETOP_PORTAL_KEY }),
    (e) => e instanceof ConfigError && /port/.test(e.message) && /admin_password/.test(e.message),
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

test("trusted_proxies takes IPv4 and IPv6 addresses and CIDR ranges", () => {
  const c = loadConfig({ ...base, TABLETOP_TRUSTED_PROXIES: "10.0.0.0/8, 192.168.1.5, ::1, fd00::/8, 0.0.0.0/0, ::/0" });
  assert.deepEqual(c.trustedProxies, ["10.0.0.0/8", "192.168.1.5", "::1", "fd00::/8", "0.0.0.0/0", "::/0"]);
});

test("a malformed trusted_proxies entry is a ConfigError naming trusted_proxies, without the value", () => {
  for (const bad of ["gateway.lan", "10.0.0.0/33", "fd00::/129", "10.0.0.0/", "10.0.0/8", "10.0.0.0/08", "/8", "loopback", "fe80::1%eth0", "1.2.3.4/8/8"]) {
    assert.throws(
      () => loadConfig({ ...base, TABLETOP_TRUSTED_PROXIES: `127.0.0.1, ${bad}` }),
      (e: unknown) => e instanceof ConfigError && /trusted_proxies/.test(e.message) && !e.message.includes(bad),
      bad,
    );
  }
});

// --- admin_groups (docs/design-admins.md)

test("admin_groups defaults to opstend-admins", () => {
  assert.deepEqual(loadConfig(base).adminGroups, ["opstend-admins"]);
});

test("admin_groups is comma-separated and trimmed; a group listed twice counts once", () => {
  assert.deepEqual(loadConfig({ ...base, TABLETOP_ADMIN_GROUPS: " fleet-admins , ops ,fleet-admins," }).adminGroups, ["fleet-admins", "ops"]);
});

test("admin_groups set but empty means only the emergency admin, and admin_password stays required", () => {
  for (const empty of ["", "  ", " , "]) assert.deepEqual(loadConfig({ ...base, TABLETOP_ADMIN_GROUPS: empty }).adminGroups, [], JSON.stringify(empty));
  const { TABLETOP_ADMIN_PASSWORD, ...rest } = base;
  assert.throws(() => loadConfig({ ...rest, TABLETOP_ADMIN_GROUPS: "fleet-admins" }), /admin_password is required/);
});
