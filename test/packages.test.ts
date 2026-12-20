import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { ensureLayout } from "../src/layout.ts";
import { MAX_MANIFEST, MAX_MODULE_ZIP, PackageError, dnd5eUrl, installDnd5e, installModule } from "../src/foundry/packages.ts";
import { FakeSite } from "./fixtures/fake-foundry-site.ts";
import { makeZip } from "./helpers/zip.ts";
import { safeMessage } from "../src/foundry/download.ts";

const TAG = "release-6.1.2";
const DND5E_URL = "https://github.com/foundryvtt/dnd5e/releases/download/release-6.1.2/dnd5e-release-6.1.2.zip";
const ASSET_URL = "https://release-assets.githubusercontent.com/github-production-release-asset/1/dnd5e-release-6.1.2.zip";
const DND5E_ZIP = makeZip([
  { name: "system.json", data: JSON.stringify({ id: "dnd5e", version: "6.1.2" }) },
  { name: "dnd5e.mjs", data: "// dnd5e" },
  { name: "packs/" },
  { name: "packs/heroes/" },
  { name: "packs/heroes/CURRENT", data: "MANIFEST-000002\n" },
]);
const sha256 = (b: Buffer) => createHash("sha256").update(b).digest("hex");
const PIN = { tag: TAG, sha256: sha256(DND5E_ZIP), size: DND5E_ZIP.length };

function setup() {
  const root = mkdtempSync(resolve(tmpdir(), "packages-"));
  const layout = ensureLayout(resolve(root, "data"), resolve(root, "cache"));
  const site = new FakeSite({ username: "u", password: "p" });
  site.assets.set(DND5E_URL, { redirect: ASSET_URL });
  site.assets.set(ASSET_URL, DND5E_ZIP);
  return { layout, site };
}

async function refused(p: Promise<unknown>, pattern?: RegExp): Promise<void> {
  await assert.rejects(p, (err: unknown) => {
    assert.ok(err instanceof PackageError, `expected a PackageError, got ${err}`);
    if (pattern) assert.match(err.message, pattern);
    return true;
  });
}

function assertReadOnly(dir: string) {
  assert.equal(statSync(dir).mode & 0o777, 0o555, dir);
  for (const name of readdirSync(dir)) {
    const path = resolve(dir, name);
    if (statSync(path).isDirectory()) assertReadOnly(path);
    else assert.equal(statSync(path).mode & 0o777, 0o444, path);
  }
}

test("the dnd5e URL is the GitHub release asset", () => {
  assert.equal(dnd5eUrl(TAG), DND5E_URL);
});

test("installDnd5e downloads, checks and unpacks dnd5e read-only", async () => {
  const { layout, site } = setup();
  await installDnd5e(layout, PIN, site.fetch);
  const dir = resolve(layout.shared.systems, "dnd5e");
  assert.ok(existsSync(resolve(dir, "system.json")));
  assert.ok(existsSync(resolve(dir, "packs/heroes/CURRENT")));
  assertReadOnly(dir);
  assert.deepEqual(readdirSync(layout.shared.systems), ["dnd5e"]);
  assert.deepEqual(site.requests.map((r) => r.url), [DND5E_URL, ASSET_URL]);
});

test("installDnd5e is a no-op when dnd5e is there", async () => {
  const { layout, site } = setup();
  await installDnd5e(layout, PIN, site.fetch);
  site.requests.length = 0;
  await installDnd5e(layout, PIN, site.fetch);
  assert.deepEqual(site.requests, []);
});

test("a dnd5e download with a wrong sha256 is refused and leaves no dnd5e folder", async () => {
  const { layout, site } = setup();
  await refused(installDnd5e(layout, { ...PIN, sha256: "0".repeat(64) }, site.fetch), /sha256/);
  assert.deepEqual(readdirSync(layout.shared.systems), []);
  assert.deepEqual(readdirSync(resolve(layout.cache, "downloads")), []);
});

test("a dnd5e download with a wrong size is refused", async () => {
  const { layout, site } = setup();
  await refused(installDnd5e(layout, { ...PIN, size: PIN.size - 1 }, site.fetch), /size|bytes/);
  assert.deepEqual(readdirSync(layout.shared.systems), []);
});

test("a dnd5e download redirected to a host that is not allowed is refused", async () => {
  const { layout, site } = setup();
  site.assets.set(DND5E_URL, { redirect: "https://evil.example/dnd5e.zip" });
  await refused(installDnd5e(layout, PIN, site.fetch), /evil\.example/);
  assert.ok(!site.requests.some((r) => r.url.startsWith("https://evil.example/")));
  assert.deepEqual(readdirSync(layout.shared.systems), []);
});

const MANIFEST_URL = "https://raw.githubusercontent.com/someone/my-mod/main/module.json";
const MODULE_URL = "https://github.com/someone/my-mod/releases/download/v1.0.0/module.zip";
const MODULE_ASSET = "https://objects.githubusercontent.com/github-production-release-asset/2/module.zip";

function withModule(manifest: Record<string, unknown> = {}) {
  const s = setup();
  s.site.assets.set(MANIFEST_URL, { json: { id: "my-mod", version: "1.0.0", download: MODULE_URL, ...manifest } });
  s.site.assets.set(MODULE_URL, { redirect: MODULE_ASSET });
  s.site.assets.set(MODULE_ASSET, makeZip([
    { name: "module.json", data: JSON.stringify({ id: "my-mod", version: "1.0.0" }) },
    { name: "scripts/" },
    { name: "scripts/main.js", data: "// mod" },
  ]));
  return s;
}

test("installModule installs a module from a GitHub manifest, read-only", async () => {
  const { layout, site } = withModule();
  assert.deepEqual(await installModule(layout, MANIFEST_URL, site.fetch), { id: "my-mod", version: "1.0.0" });
  const dir = resolve(layout.shared.modules, "my-mod");
  assert.ok(existsSync(resolve(dir, "scripts/main.js")));
  assertReadOnly(dir);
});

test("installModule replaces an installed version", async () => {
  const { layout, site } = withModule();
  await installModule(layout, MANIFEST_URL, site.fetch);
  await installModule(layout, MANIFEST_URL, site.fetch);
  assert.deepEqual(readdirSync(layout.shared.modules), ["my-mod"]);
});

test("a module manifest on a host that is not allowed is refused before any request", async () => {
  const { layout, site } = withModule();
  for (const url of [
    "https://evil.example/module.json",
    "http://github.com/someone/my-mod/module.json",
    "https://github.com:8443/someone/my-mod/module.json",
    "https://gist.github.com/someone/module.json",
    "not a url",
  ]) {
    await refused(installModule(layout, url, site.fetch), /manifest/);
  }
  assert.deepEqual(site.requests, []);
});

function assertNoUserinfo(err: unknown) {
  const text = `${(err as Error).message}\n${(err as Error).stack}`;
  assert.ok(!/someuser|ghp_secret/.test(text), (err as Error).message);
}

test("a module manifest URL with userinfo is refused before any request, without echoing it", async () => {
  const { layout, site } = withModule();
  const err = await installModule(layout, "https://someuser:ghp_secret@raw.githubusercontent.com/someone/my-mod/main/module.json", site.fetch)
    .then(() => assert.fail("expected a refusal"), (e: unknown) => e);
  assert.ok(err instanceof PackageError, String(err));
  assertNoUserinfo(err);
  assert.deepEqual(site.requests, []);
});

test("a module download URL with userinfo is refused before it is requested, without echoing it", async () => {
  const { layout, site } = withModule({ download: "https://someuser:ghp_secret@github.com/someone/my-mod/releases/download/v1.0.0/module.zip" });
  const err = await installModule(layout, MANIFEST_URL, site.fetch).then(() => assert.fail("expected a refusal"), (e: unknown) => e);
  assert.ok(err instanceof PackageError, String(err));
  assertNoUserinfo(err);
  assert.deepEqual(site.requests.map((r) => r.url), [MANIFEST_URL]);
});

test("a redirect to a URL with userinfo is refused, without echoing it", async () => {
  const { layout, site } = withModule();
  site.assets.set(MODULE_URL, { redirect: "https://someuser:ghp_secret@objects.githubusercontent.com/x/module.zip" });
  const err = await installModule(layout, MANIFEST_URL, site.fetch).then(() => assert.fail("expected a refusal"), (e: unknown) => e);
  assert.ok(err instanceof PackageError, String(err));
  assertNoUserinfo(err);
  assert.ok(!site.requests.some((r) => r.url.includes("someuser")));
  assert.deepEqual(readdirSync(layout.shared.modules), []);
});

test("safeMessage drops URLs from wrapped error messages", () => {
  const err = new TypeError("Request cannot be constructed from a URL that includes credentials: https://someuser:ghp_secret@github.com/x?y=1");
  assert.equal(safeMessage(err), "Request cannot be constructed from a URL that includes credentials: <url>");
});

test("a module download that is not on github.com is refused", async () => {
  const { layout, site } = withModule({ download: "https://evil.example/module.zip" });
  await refused(installModule(layout, MANIFEST_URL, site.fetch), /github\.com/);
  assert.ok(!site.requests.some((r) => r.url.startsWith("https://evil.example/")));
});

test("a module download redirected to a host that is not allowed is refused", async () => {
  const { layout, site } = withModule();
  site.assets.set(MODULE_URL, { redirect: "https://evil.example/module.zip" });
  await refused(installModule(layout, MANIFEST_URL, site.fetch), /evil\.example/);
  assert.deepEqual(readdirSync(layout.shared.modules), []);
});

test("a module whose id is not a plain name is refused", async () => {
  const { layout, site } = withModule({ id: "../systems" });
  await refused(installModule(layout, MANIFEST_URL, site.fetch), /id/);
  assert.deepEqual(readdirSync(layout.shared.modules), []);
});

test("a module zip whose module.json has another id is refused", async () => {
  const { layout, site } = withModule({ id: "other-mod" });
  await refused(installModule(layout, MANIFEST_URL, site.fetch), /module\.json/);
  assert.deepEqual(readdirSync(layout.shared.modules), []);
});

test("a module manifest is capped at 1 MiB and a module zip at 256 MiB", () => {
  assert.equal(MAX_MANIFEST, 2 ** 20);
  assert.equal(MAX_MODULE_ZIP, 256 * 2 ** 20);
});

test("a module manifest larger than its cap is refused before it is read whole", async () => {
  const { layout, site } = withModule({ description: "x".repeat(500) });
  await refused(installModule(layout, MANIFEST_URL, site.fetch, { manifestBytes: 200 }), /the module manifest is larger than 200 bytes/);
  assert.ok(!site.requests.some((r) => r.url === MODULE_URL), "the module zip was fetched");
  assert.deepEqual(readdirSync(layout.shared.modules), []);
});

test("a module zip larger than its cap is refused and leaves nothing behind", async () => {
  const { layout, site } = withModule();
  await refused(installModule(layout, MANIFEST_URL, site.fetch, { zipBytes: 50 }), /larger than the expected 50 bytes/);
  assert.deepEqual(readdirSync(layout.shared.modules), []);
  assert.deepEqual(readdirSync(resolve(layout.cache, "downloads")), []);
});
