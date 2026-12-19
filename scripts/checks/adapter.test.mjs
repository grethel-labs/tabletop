// The OpsTend adapter against a copy of OpsTend's adapter schema and against the
// design's interfaces I2 and I5 (docs/design-delivery.md).
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import Ajv2020 from "ajv/dist/2020.js";
import { parse } from "yaml";

const folder = fileURLToPath(new URL("../../integration/opstend/", import.meta.url));
const raw = readFileSync(`${folder}adapter.yaml`, "utf8");
const adapter = parse(raw);
const schema = JSON.parse(readFileSync(`${folder}adapter.schema.json`, "utf8"));
const portal = adapter.services?.[0] ?? {};
const settings = new Map((adapter.settings ?? []).map((s) => [s.name, s]));

// Design I2, without what OpsTend gives through `uses: directory` (ldap_*) and what is
// fixed in the image (port, data_dir, cache_dir).
const I2 = [
  "license_keys", "foundry_username", "foundry_password", "foundry_version", "admin_password",
  "portal_key", "public_url", "group", "trusted_proxies", "oidc_issuer", "oidc_client_id",
  "oidc_client_secret", "membership_refresh_minutes",
];
const SECRETS = [
  "license_keys", "foundry_username", "foundry_password", "admin_password", "portal_key",
  "oidc_client_secret",
];
// foundry-contract.md, Egress, as listed in design I5.
const EGRESS = [
  "foundryvtt.com", "api.foundryvtt.com", "r2.foundryvtt.com", "github.com",
  "raw.githubusercontent.com", "release-assets.githubusercontent.com",
  "objects.githubusercontent.com",
];

export function validate(document) {
  const ajv = new Ajv2020({ allErrors: true, strict: false });
  const check = ajv.compile(schema);
  return check(document) ? [] : check.errors;
}

describe("the OpsTend adapter", () => {
  it("passes OpsTend's adapter schema", () => {
    assert.deepEqual(validate(adapter), []);
  });

  it("is tabletop with one service portal for amd64 and arm64", () => {
    assert.equal(adapter.id, "tabletop");
    assert.deepEqual(adapter.services.map((s) => s.name), ["portal"]);
    assert.deepEqual(adapter.architectures, ["amd64", "arm64"]);
    assert.match(portal.image, /^ghcr\.io\/grethel-labs\/tabletop:unreleased$/);
  });

  it("keeps data with backup and the cache without", () => {
    assert.deepEqual(portal.volumes, [
      { name: "data", path: "/data", backup: true },
      { name: "cache", path: "/data/cache", backup: false },
    ]);
  });

  it("offers 8080 to the networks only; the owner publishes it", () => {
    assert.deepEqual(portal.ports, [{ container: 8080, exposure: "lan" }]);
    assert.doesNotMatch(raw, /exposure:\s*public|hostname:/);
  });

  it("has the settings of I2 under their environment names", () => {
    assert.deepEqual([...settings.keys()].toSorted(), I2.toSorted());
    for (const [name, s] of settings) assert.equal(s.env, `TABLETOP_${name.toUpperCase()}`, name);
  });

  it("keeps secrets secret: no default, only portal_key generated", () => {
    for (const [name, s] of settings) {
      assert.equal(s.type === "secret", SECRETS.includes(name), `${name} type`);
      if (s.type === "secret") assert.equal(s.default, undefined, `${name} default`);
      assert.equal(Boolean(s.generate), name === "portal_key", `${name} generate`);
    }
    for (const name of ["license_keys", "foundry_username", "foundry_password", "admin_password", "portal_key"]) {
      assert.equal(settings.get(name).required, true, `${name} required`);
    }
  });

  it("does not require public_url: only OpenID Connect needs it (I2)", () => {
    assert.notEqual(settings.get("public_url").required, true);
    assert.notEqual(settings.get("oidc_client_secret").required, true);
  });

  it("has the defaults of I2", () => {
    assert.equal(settings.get("foundry_version").default, "14.371");
    assert.equal(settings.get("group").default, "tabletop");
    assert.equal(settings.get("membership_refresh_minutes").default, 15);
    assert.equal(settings.get("membership_refresh_minutes").type, "number");
  });

  it("reaches only the Foundry and GitHub hosts, never the local network", () => {
    assert.equal(adapter.network.egress, "allowlist");
    assert.deepEqual(adapter.network.egress_hosts.toSorted(), EGRESS.toSorted());
    assert.equal(adapter.network.lan, undefined);
  });

  it("reads the Directory through OpsTend", () => {
    assert.deepEqual(adapter.uses, [{ slot: "directory", scope: "read", service: "portal" }]);
    assert.doesNotMatch(raw, /TABLETOP_LDAP_/);
  });

  it("runs read-only and is checked on /healthz", () => {
    assert.equal(portal.read_only, true);
    assert.deepEqual(adapter.tests, [
      { name: "The portal answers", service: "portal", port: 8080, path: "/healthz", expect_status: [200], expect_text: '"ok":true' },
    ]);
  });

  it("stays within OpsTend's limits and leaves room for two tables", () => {
    assert.ok(adapter.resources.cpus <= 4);
    assert.ok(adapter.resources.memory_mb <= 8192);
    assert.ok(adapter.resources.storage_gb <= 200);
    // About 1 GB per table plus 512 MB for the portal (I5).
    assert.equal(portal.memory_mb, 2560);
    assert.ok(adapter.resources.memory_mb >= portal.memory_mb);
  });

  it("tells the owner what only the owner can do", () => {
    const notes = adapter.notes.join("\n");
    assert.match(notes, /Public access/);
    assert.match(notes, /allowed hosts/);
    assert.match(notes, /client-key-add tabletop/);
    assert.match(notes, /group tabletop/i);
  });

  it("has actions only through dist/ctl.js, with an absolute program", () => {
    for (const action of adapter.actions ?? []) {
      assert.deepEqual(action.command.slice(0, 2), ["/usr/local/bin/node", "/app/dist/ctl.js"]);
    }
  });

  it("uses no YAML anchors or aliases", () => {
    assert.doesNotMatch(raw, /(^|\s)[&*][A-Za-z0-9_-]+/m);
  });
});
