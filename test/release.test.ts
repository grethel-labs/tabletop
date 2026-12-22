import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { ensureLayout } from "../src/layout.ts";
import { ReleaseError, ensureRelease, installReleaseZip } from "../src/foundry/release.ts";
import { FakeSite } from "./fixtures/fake-foundry-site.ts";
import { makeZip, type ZipItem } from "./helpers/zip.ts";

const USERNAME = "table-owner-account";
const PASSWORD = "correct-horse-battery-staple";
const CFG = { foundryVersion: "14.371", foundryUsername: USERNAME, foundryPassword: PASSWORD };

const PACKAGE = (build: number) => JSON.stringify({ name: "foundryvtt", release: { generation: 14, build } });
const GOOD: ZipItem[] = [
  { name: "main.js", data: "// main" },
  { name: "package.json", data: PACKAGE(371) },
  { name: "dist/" },
  { name: "dist/init.mjs", data: "// init" },
];

function setup(zip: Buffer = makeZip(GOOD), extra: Partial<ConstructorParameters<typeof FakeSite>[0]> = {}) {
  const root = mkdtempSync(resolve(tmpdir(), "release-"));
  const layout = ensureLayout(resolve(root, "data"), resolve(root, "cache"));
  const site = new FakeSite({ username: USERNAME, password: PASSWORD, releases: { "14.371": zip }, ...extra });
  return { root, layout, site };
}

async function refused(p: Promise<unknown>, kind: string): Promise<ReleaseError> {
  try {
    await p;
  } catch (err) {
    assert.ok(err instanceof ReleaseError, `expected a ReleaseError, got ${err}`);
    assert.equal(err.kind, kind, err.message);
    return err;
  }
  assert.fail("expected a refusal");
}

function assertNoSecrets(err: Error) {
  const text = `${err.message}\n${err.stack ?? ""}`;
  for (const secret of [USERNAME, PASSWORD, "Please enter", "<input", "verify="]) {
    assert.ok(!text.includes(secret), `error mentions ${secret}: ${err.message}`);
  }
}

test("signs in, downloads the zip and unpacks it to <cache>/foundry-14.371", async () => {
  const { layout, site } = setup();
  const release = await ensureRelease(CFG, layout, site.fetch);

  assert.deepEqual(release, { dir: resolve(layout.cache, "foundry-14.371"), build: "14.371" });
  assert.equal(readFileSync(resolve(release.dir, "main.js"), "utf8"), "// main");
  assert.ok(existsSync(resolve(release.dir, "dist/init.mjs")));
  assert.ok(existsSync(resolve(layout.cache, "downloads/FoundryVTT-Node-14.371.zip")));
  assert.deepEqual(readdirSync(layout.cache).sort(), ["downloads", "foundry-14.371"]);
  assert.deepEqual(readdirSync(resolve(layout.cache, "downloads")), ["FoundryVTT-Node-14.371.zip"]);

  const login = site.requests.find((r) => r.method === "POST")!;
  assert.equal(login.url, "https://foundryvtt.com/auth/login/");
  assert.equal(login.referer, "https://foundryvtt.com/");
  assert.match(login.cookie ?? "", /csrftoken=/);
  const download = site.requests.find((r) => r.url.includes("/releases/download"))!;
  assert.equal(new URL(download.url).search, "?build=371&platform=node&response_type=json");
  assert.match(download.cookie ?? "", /sessionid=/);
  const zip = site.requests.find((r) => r.url.startsWith("https://r2.foundryvtt.com/"))!;
  assert.equal(zip.cookie, null, "no cookies go to r2.foundryvtt.com");
});

test("an existing unpacked build skips the download", async () => {
  const { layout, site } = setup();
  const dir = resolve(layout.cache, "foundry-14.371");
  mkdirSync(dir);
  writeFileSync(resolve(dir, "main.js"), "// cached");
  writeFileSync(resolve(dir, "package.json"), PACKAGE(371));

  assert.deepEqual(await ensureRelease(CFG, layout, site.fetch), { dir, build: "14.371" });
  assert.deepEqual(site.requests, []);
  assert.equal(readFileSync(resolve(dir, "main.js"), "utf8"), "// cached");
});

test("a cached folder with another build is replaced", async () => {
  const { layout, site } = setup();
  const dir = resolve(layout.cache, "foundry-14.371");
  mkdirSync(dir);
  writeFileSync(resolve(dir, "main.js"), "// stale");
  writeFileSync(resolve(dir, "package.json"), PACKAGE(370));

  await ensureRelease(CFG, layout, site.fetch);
  assert.equal(readFileSync(resolve(dir, "main.js"), "utf8"), "// main");
});

test("wrong credentials: a sign-in error with no username, password or page in it", async () => {
  const { layout, site } = setup();
  const err = await refused(ensureRelease({ ...CFG, foundryPassword: "wrong-password-123" }, layout, site.fetch), "signin");
  assertNoSecrets(err);
  assert.ok(!err.message.includes("wrong-password-123"));
  assert.match(err.message, /sign-in/);
  assert.ok(!site.requests.some((r) => r.url.includes("/releases/download")));
  assert.ok(!existsSync(resolve(layout.cache, "foundry-14.371")));
});

test("no credentials: a sign-in error before any request", async () => {
  const { layout, site } = setup();
  await refused(ensureRelease({ foundryVersion: "14.371" }, layout, site.fetch), "signin");
  assert.deepEqual(site.requests, []);
});

test("an unreachable site is a download error", async () => {
  const { layout } = setup();
  const offline = async (): Promise<Response> => {
    throw new TypeError("fetch failed");
  };
  assertNoSecrets(await refused(ensureRelease(CFG, layout, offline), "download"));
});

test("a download link that is not on r2.foundryvtt.com is refused", async () => {
  const { layout, site } = setup(makeZip(GOOD), { downloadUrlHost: "evil.example" });
  assertNoSecrets(await refused(ensureRelease(CFG, layout, site.fetch), "download"));
  assert.ok(!site.requests.some((r) => r.url.startsWith("https://evil.example/")));
});

test("a download link with userinfo is refused without echoing it", async () => {
  const { layout, site } = setup(makeZip(GOOD), { downloadUrlUserinfo: "linkuser:linksecret" });
  const err = await refused(ensureRelease(CFG, layout, site.fetch), "download");
  assertNoSecrets(err);
  assert.ok(!/linkuser|linksecret/.test(`${err.message}\n${err.stack}`), err.message);
  assert.ok(!site.requests.some((r) => r.url.startsWith("https://linkuser")));
  assert.ok(!site.requests.some((r) => r.url.includes("r2.foundryvtt.com")));
});

test("a zip with ../x is refused and writes nothing", async () => {
  const { root, layout, site } = setup(makeZip([...GOOD, { name: "../x", data: "escaped" }]));
  await refused(ensureRelease(CFG, layout, site.fetch), "zip");
  assert.ok(!existsSync(resolve(layout.cache, "foundry-14.371")));
  assert.ok(!existsSync(resolve(layout.cache, "x")));
  assert.ok(!existsSync(resolve(root, "x")));
  assert.deepEqual(readdirSync(layout.cache).sort(), ["downloads"]);
});

test("a zip with an absolute path or a symlink is refused", async () => {
  for (const bad of [{ name: "/etc/x", data: "x" }, { name: "link", data: "/etc/passwd", mode: 0o120777 }]) {
    const { layout, site } = setup(makeZip([...GOOD, bad]));
    await refused(ensureRelease(CFG, layout, site.fetch), "zip");
    assert.deepEqual(readdirSync(layout.cache).sort(), ["downloads"]);
  }
});

test("npm's links in node_modules/.bin are left out, as Foundry's own zip has them", async () => {
  const { layout, site } = setup(makeZip([
    ...GOOD,
    { name: "node_modules/crc-32/bin/crc32.njs", data: "// crc32" },
    { name: "node_modules/.bin/" },
    { name: "node_modules/.bin/crc32", data: "../crc-32/bin/crc32.njs", mode: 0o120777 },
    { name: "node_modules/.bin/evil", data: "/etc/passwd", mode: 0o120777 },
  ]));
  const { dir } = await ensureRelease(CFG, layout, site.fetch);
  assert.equal(readFileSync(resolve(dir, "node_modules/crc-32/bin/crc32.njs"), "utf8"), "// crc32");
  assert.deepEqual(readdirSync(resolve(dir, "node_modules/.bin")), [], "no link is written, wherever it points");
});

test("a link anywhere else, or another special file in node_modules/.bin, is refused", async () => {
  for (const bad of [
    { name: "node_modules/crc32", data: "crc-32", mode: 0o120777 },
    { name: "node_modules/.bin/a/b", data: "../../x", mode: 0o120777 },
    { name: "dist/node_modules/.bin/x", data: "../x", mode: 0o120777 },
    { name: "node_modules/.bin/pipe", mode: 0o010644 },
    { name: "node_modules/.bin/dir/", data: "../x", mode: 0o120777 },
  ]) {
    const { layout, site } = setup(makeZip([...GOOD, bad]));
    const err = await refused(ensureRelease(CFG, layout, site.fetch), "zip");
    assert.match(err.message, /not a plain file or folder/, bad.name);
    assert.deepEqual(readdirSync(layout.cache).sort(), ["downloads"]);
  }
});

test("a zip whose package.json is another build is refused", async () => {
  const { layout, site } = setup(makeZip([{ name: "main.js", data: "// main" }, { name: "package.json", data: PACKAGE(370) }]));
  const err = await refused(ensureRelease(CFG, layout, site.fetch), "zip");
  assert.match(err.message, /14\.370/);
  assert.deepEqual(readdirSync(layout.cache).sort(), ["downloads"]);
});

test("a zip without main.js at the top is refused", async () => {
  const { layout, site } = setup(makeZip([{ name: "foundry/main.js", data: "" }, { name: "package.json", data: PACKAGE(371) }]));
  await refused(ensureRelease(CFG, layout, site.fetch), "zip");
  assert.deepEqual(readdirSync(layout.cache).sort(), ["downloads"]);
});

test("installReleaseZip unpacks an uploaded zip with the same checks", async () => {
  const { root, layout } = setup();
  const zip = resolve(root, "upload.zip");
  writeFileSync(zip, makeZip(GOOD));
  const release = await installReleaseZip(zip, "14.371", layout);
  assert.deepEqual(release, { dir: resolve(layout.cache, "foundry-14.371"), build: "14.371" });
  assert.ok(existsSync(resolve(release.dir, "main.js")));

  writeFileSync(zip, makeZip([{ name: "main.js" }, { name: "package.json", data: PACKAGE(999) }]));
  await refused(installReleaseZip(zip, "14.371", layout), "zip");
  assert.equal(readFileSync(resolve(release.dir, "main.js"), "utf8"), "// main", "a refused upload keeps the good build");
});
