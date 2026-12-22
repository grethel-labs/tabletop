import { createWriteStream } from "node:fs";
import { mkdir, rm } from "node:fs/promises";
import { dirname, resolve, sep } from "node:path";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import yauzl from "yauzl";
import type { Entry, ZipFile } from "yauzl";

export class ZipError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ZipError";
  }
}

const S_IFMT = 0o170000;
const S_IFREG = 0o100000;
const S_IFDIR = 0o040000;
const S_IFLNK = 0o120000;

// npm's command links. Foundry's own zip has them and nothing Foundry runs uses them, so a
// link there is left out. It is never written, so where it points does not matter.
const NPM_LINK = /^node_modules\/\.bin\/[^/]+$/;

// A safe entry name: relative, "/"-separated, no "." or ".." or empty segments.
function checkName(name: string): string | null {
  if (name.length === 0) return "an empty name";
  if (name.includes("\\") || name.includes("\0")) return `a bad character in ${JSON.stringify(name)}`;
  if (name.startsWith("/") || /^[A-Za-z]:/.test(name)) return `an absolute path ${JSON.stringify(name)}`;
  const segments = name.replace(/\/$/, "").split("/");
  if (segments.some((s) => s === "" || s === "." || s === "..")) return `an unsafe path ${JSON.stringify(name)}`;
  return null;
}

interface Item {
  entry: Entry;
  name: string;
  dir: boolean;
}

async function open(zipPath: string): Promise<ZipFile> {
  try {
    // decodeStrings: false so the names come to checkName raw, not to yauzl's own check.
    return await yauzl.openPromise(zipPath, { decodeStrings: false, autoClose: false });
  } catch (err) {
    throw new ZipError(`not a readable zip: ${(err as Error).message}`);
  }
}

async function list(zip: ZipFile): Promise<Item[]> {
  const items: Item[] = [];
  try {
    for await (const entry of zip.eachEntry()) {
      const name = yauzl.getFileNameLowLevel(entry.generalPurposeBitFlag, entry.fileNameRaw, entry.extraFields, false);
      const problem = checkName(name);
      if (problem) throw new ZipError(`the zip has ${problem}`);
      const type = (entry.externalFileAttributes >>> 16) & S_IFMT;
      const dir = name.endsWith("/");
      if (type === S_IFLNK && NPM_LINK.test(name)) continue;
      if (type !== 0 && type !== (dir ? S_IFDIR : S_IFREG)) {
        throw new ZipError(`the zip has ${JSON.stringify(name)}, which is not a plain file or folder`);
      }
      if (entry.isEncrypted()) throw new ZipError(`the zip has an encrypted entry ${JSON.stringify(name)}`);
      items.push({ entry, name, dir });
    }
  } catch (err) {
    if (err instanceof ZipError) throw err;
    throw new ZipError(`not a readable zip: ${(err as Error).message}`);
  }
  return items;
}

// The most a zip (the release, dnd5e, a module) may unpack to.
export const MAX_UNPACKED = 2 * 2 ** 30;

// Unpacks zipPath into dest, which must not exist yet. Every name, and the total size the
// central directory gives, is checked before anything is written; the bytes are counted again
// while they are written (yauzl also checks each entry against its size). On failure dest is
// removed.
export async function unpackZip(zipPath: string, dest: string, opts: { maxBytes?: number } = {}): Promise<void> {
  const max = opts.maxBytes ?? MAX_UNPACKED;
  const tooLarge = (): ZipError => new ZipError(`the zip unpacks to more than ${max} bytes`);
  const zip = await open(zipPath);
  try {
    const items = await list(zip);
    if (items.reduce((sum, { entry }) => sum + entry.uncompressedSize, 0) > max) throw tooLarge();
    let written = 0;
    const root = resolve(dest);
    await mkdir(root);
    try {
      for (const { entry, name, dir } of items) {
        const target = resolve(root, name);
        if (!target.startsWith(root + sep)) throw new ZipError(`the zip has an unsafe path ${JSON.stringify(name)}`);
        if (dir) {
          await mkdir(target, { recursive: true });
          continue;
        }
        await mkdir(dirname(target), { recursive: true });
        const stream = await zip.openReadStreamPromise(entry);
        const count = new Transform({
          transform(chunk: Buffer, _enc, done) {
            written += chunk.length;
            if (written > max) done(tooLarge());
            else done(null, chunk);
          },
        });
        await pipeline(stream, count, createWriteStream(target, { flags: "wx", mode: 0o644 }));
      }
    } catch (err) {
      await rm(root, { recursive: true, force: true });
      if (err instanceof ZipError) throw err;
      throw new ZipError(`could not unpack the zip: ${(err as Error).message}`);
    }
  } finally {
    zip.close();
  }
}
