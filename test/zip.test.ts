// unpackZip's cap on the total unpacked size: a zip bomb never fills the cache.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { crc32, deflateRawSync } from "node:zlib";
import { MAX_UNPACKED, unpackZip, ZipError } from "../src/foundry/zip.ts";
import { makeZip } from "./helpers/zip.ts";

function zipFile(bytes: Buffer): { zip: string; dest: string } {
  const root = mkdtempSync(resolve(tmpdir(), "zip-"));
  const zip = resolve(root, "x.zip");
  writeFileSync(zip, bytes);
  return { zip, dest: resolve(root, "out") };
}

const refused = (pattern: RegExp) => (e: unknown) => e instanceof ZipError && pattern.test(e.message);

test("the total unpacked size is capped at 2 GiB", () => {
  assert.equal(MAX_UNPACKED, 2 * 2 ** 30);
});

test("a zip whose entries add up to more than the cap is refused before anything is written", async () => {
  const { zip, dest } = zipFile(makeZip([
    { name: "a.txt", data: "a".repeat(60) },
    { name: "b.txt", data: "b".repeat(60) },
  ]));
  await assert.rejects(unpackZip(zip, dest, { maxBytes: 100 }), refused(/unpacks to more than 100 bytes/));
  assert.equal(existsSync(dest), false);
});

test("a zip at the cap is unpacked", async () => {
  const { zip, dest } = zipFile(makeZip([{ name: "a.txt", data: "a".repeat(100) }]));
  await unpackZip(zip, dest, { maxBytes: 100 });
  assert.ok(existsSync(resolve(dest, "a.txt")));
});

// One deflated entry of 10,000 bytes whose headers claim 10: the sizes in the central directory
// pass the cap, the bytes do not.
function lyingZip(): Buffer {
  const content = Buffer.alloc(10_000, 0x61);
  const deflated = deflateRawSync(content);
  const zip = makeZip([{ name: "bomb.txt", data: deflated }]);
  const central = 30 + "bomb.txt".length + deflated.length;
  // Local header: method at 8, crc at 14, uncompressed size at 22; central header: 10, 16, 24.
  for (const [method, crc, size] of [[8, 14, 22], [central + 10, central + 16, central + 24]] as const) {
    zip.writeUInt16LE(8, method);
    zip.writeUInt32LE(crc32(content), crc);
    zip.writeUInt32LE(10, size);
  }
  return zip;
}

test("a zip whose sizes lie is stopped while it is written and leaves nothing", async () => {
  const { zip, dest } = zipFile(lyingZip());
  await assert.rejects(unpackZip(zip, dest, { maxBytes: 1000 }), (e: unknown) => e instanceof ZipError);
  assert.equal(existsSync(dest), false);
});
