// bin/service without root: validate, plan and status read only; apply refuses.
// The installing operations are tried as root on a CI runner by scripts/ci-host.sh.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../../", import.meta.url));
const service = join(root, "bin/service");
const example = readFileSync(join(root, "examples/tabletop.env"), "utf8");
const work = mkdtempSync(join(tmpdir(), "tabletop-service-"));
const PEM = "-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----\n";
const ca = join(work, "ca.pem");
writeFileSync(ca, PEM);

let n = 0;
function config(text) {
  const file = join(work, `config-${n++}.env`);
  writeFileSync(file, text);
  return file;
}
// The example with some lines replaced or added: {KEY: value} sets, {KEY: null} removes.
function changed(edits) {
  const lines = example.split("\n").filter((l) => {
    const key = l.split("=")[0];
    return !(key in edits);
  });
  for (const [key, value] of Object.entries(edits)) if (value !== null) lines.push(`${key}=${value}`);
  return config(lines.join("\n") + "\n");
}
function run(args) {
  const r = spawnSync(service, args, { encoding: "utf8", env: { ...process.env, LC_ALL: "C" } });
  return { code: r.status, out: r.stdout, err: r.stderr };
}
function json(args) {
  const r = run([...args, "--format", "json"]);
  return { ...r, data: JSON.parse(r.out) };
}
const LDAP = {
  TABLETOP_LDAP_URL: "ldaps://ipa.example.test:636",
  TABLETOP_LDAP_BIND_DN: "uid=reader,cn=sysaccounts,cn=etc,dc=example,dc=test",
  TABLETOP_LDAP_BIND_PASSWORD: "fake-bind-password",
  TABLETOP_LDAP_USER_BASE: "cn=users,cn=accounts,dc=example,dc=test",
  TABLETOP_LDAP_GROUP_BASE: "cn=groups,cn=accounts,dc=example,dc=test",
};

describe("bin/service validate", () => {
  it("accepts the example", () => {
    const r = json(["validate", "--config", join(root, "examples/tabletop.env")]);
    assert.equal(r.code, 0, r.err);
    assert.equal(r.data.result, "ok");
    assert.equal(r.data.service, "tabletop");
    assert.equal(r.data.operation, "validate");
  });

  for (const [what, edits, names] of [
    ["no admin password", { TABLETOP_ADMIN_PASSWORD: null }, "admin_password"],
    ["an admin password of 15 characters", { TABLETOP_ADMIN_PASSWORD: "x".repeat(15) }, "admin_password"],
    ["a portal key of 15 characters", { TABLETOP_PORTAL_KEY: "y".repeat(15) }, "portal_key"],
    ["no license keys", { TABLETOP_LICENSE_KEYS: null }, "license_keys"],
    ["an unknown setting", { TABLETOP_ADMIN_PASWORD: "a-typo-0000000000" }, "TABLETOP_ADMIN_PASWORD"],
    ["the data folder, which the installer owns", { TABLETOP_DATA_DIR: "/srv" }, "data_dir"],
    ["a port that is no number", { TABLETOP_PORT: "http" }, "port"],
    ["a value in quotes", { TABLETOP_GROUP: '"tabletop"' }, "group"],
    ["LDAP without TLS", { ...LDAP, TABLETOP_LDAP_URL: "ldap://ipa.example.test", TABLETOP_LDAP_CA: ca }, "ldap_url"],
    ["LDAP without a CA", { ...LDAP }, "ldap_ca"],
    ["LDAP with a CA file that does not exist", { ...LDAP, TABLETOP_LDAP_CA: join(work, "missing.pem") }, "ldap_ca"],
    ["OIDC without public_url", {
      TABLETOP_OIDC_ISSUER: "https://login.example.test/application/o/opstend-client-tabletop/",
      TABLETOP_OIDC_CLIENT_ID: "client", TABLETOP_OIDC_CLIENT_SECRET: "fake-client-secret",
    }, "public_url"],
    ["OIDC without its secret", {
      TABLETOP_PUBLIC_URL: "https://tabletop.example.test",
      TABLETOP_OIDC_ISSUER: "https://login.example.test/application/o/opstend-client-tabletop/",
      TABLETOP_OIDC_CLIENT_ID: "client",
    }, "oidc_client_secret"],
  ]) {
    it(`refuses ${what} with exit 2, naming ${names}`, () => {
      const r = json(["validate", "--config", changed(edits)]);
      assert.equal(r.code, 2, r.out + r.err);
      assert.equal(r.data.result, "invalid_config");
      assert.match(r.data.error, new RegExp(names));
    });
  }

  it("accepts admin groups as a list, and empty (only the emergency admin)", () => {
    for (const groups of ["opstend-admins,tabletop-admins", ""]) {
      const r = json(["validate", "--config", changed({ TABLETOP_ADMIN_GROUPS: groups })]);
      assert.equal(r.code, 0, r.out);
    }
  });

  it("accepts the LDAP CA as a path to a PEM file", () => {
    const r = json(["validate", "--config", changed({ ...LDAP, TABLETOP_LDAP_CA: ca })]);
    assert.equal(r.code, 0, r.out);
  });

  it("accepts the LDAP CA as PEM text on one line", () => {
    const r = json(["validate", "--config", changed({ ...LDAP, TABLETOP_LDAP_CA: "-----BEGIN CERTIFICATE----- MIIB -----END CERTIFICATE-----" })]);
    assert.equal(r.code, 0, r.out);
  });

  it("refuses a missing config file with exit 2", () => {
    const r = json(["validate", "--config", join(work, "nothing.env")]);
    assert.equal(r.code, 2);
    assert.equal(r.data.result, "invalid_config");
  });
});

describe("bin/service never shows a value", () => {
  const markers = {
    TABLETOP_LICENSE_KEYS: "MARKER-license-7f3a",
    TABLETOP_FOUNDRY_USERNAME: "MARKER-user-7f3a",
    TABLETOP_FOUNDRY_PASSWORD: "MARKER-password-7f3a",
    TABLETOP_ADMIN_PASSWORD: "MARKER-admin-7f3a-0000",
    TABLETOP_PORTAL_KEY: "MARKER-portal-7f3a-0000",
  };
  const good = changed(markers);
  const bad = changed({ ...markers, TABLETOP_PORT: "MARKER-port-7f3a" });
  for (const op of ["validate", "plan", "status"]) {
    for (const format of ["human", "json"]) {
      for (const [label, file] of [["valid", good], ["invalid", bad]]) {
        it(`${op} --format ${format} with a ${label} config`, () => {
          const r = run([op, "--config", file, "--format", format]);
          assert.doesNotMatch(r.out + r.err, /MARKER-/);
        });
      }
    }
  }
});

describe("bin/service plan", () => {
  it("says what apply would do, and changes nothing", () => {
    const r = json(["plan", "--config", join(root, "examples/tabletop.env")]);
    assert.equal(r.code, 0, r.err);
    assert.equal(r.data.result, "ok");
    const text = JSON.stringify(r.data);
    for (const expected of [
      "node-v24.24.0-linux-", "/opt/tabletop/", "/var/lib/tabletop", "/etc/tabletop/tabletop.env",
      "tabletop.service",
    ]) assert.ok(text.includes(expected), expected);
    assert.match(text, /[0-9a-f]{64}/);
  });
});

describe("bin/service apply", () => {
  it("needs root", { skip: process.getuid?.() === 0 }, () => {
    const r = json(["apply", "--config", join(root, "examples/tabletop.env")]);
    assert.equal(r.code, 1);
    assert.equal(r.data.result, "failed");
    assert.match(r.data.error, /needs root/);
  });

  it("knows no other operation", () => {
    const r = run(["dance", "--config", join(root, "examples/tabletop.env")]);
    assert.equal(r.code, 2);
  });
});
