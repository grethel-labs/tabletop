import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { chmod, readdir, rename, rm } from "node:fs/promises";
import { resolve } from "node:path";
import type { Config } from "../config.ts";
import type { Layout } from "../layout.ts";
import { DownloadError, download, follow, hasUserinfo, safeMessage, type FetchImpl } from "./download.ts";
import { ZipError, unpackZip } from "./zip.ts";

// Foundry packages from GitHub releases, unpacked read-only into the shared folders that
// every table links to: the pinned dnd5e system, and modules from a manifest URL.

const MANIFEST_HOSTS = ["github.com", "raw.githubusercontent.com"];
const ASSET_HOSTS = ["release-assets.githubusercontent.com", "objects.githubusercontent.com"];
const PACKAGE_ID = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;

export class PackageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PackageError";
  }
}

export function dnd5eUrl(tag: string): string {
  return `https://github.com/foundryvtt/dnd5e/releases/download/${tag}/dnd5e-${tag}.zip`;
}

export async function installDnd5e(layout: Layout, pin: Config["dnd5e"], fetchImpl: FetchImpl = fetch): Promise<void> {
  const dir = resolve(layout.shared.systems, "dnd5e");
  if (existsSync(dir)) return;
  const zip = resolve(downloads(layout), `dnd5e-${pin.tag}.zip`);
  const got = await fetchFile(dnd5eUrl(pin.tag), zip, fetchImpl, pin.size, "dnd5e");
  if (got.size !== pin.size || got.sha256 !== pin.sha256) {
    await rm(zip, { force: true });
    throw new PackageError(
      got.size !== pin.size
        ? `the dnd5e ${pin.tag} zip has ${got.size} bytes, not the pinned ${pin.size}`
        : `the dnd5e ${pin.tag} zip has sha256 ${got.sha256}, not the pinned ${pin.sha256}`,
    );
  }
  await installTree(zip, dir, "system.json", "dnd5e");
}

// The most a module's manifest and its zip may be; the unpacked size has unpackZip's cap.
export const MAX_MANIFEST = 2 ** 20;
export const MAX_MODULE_ZIP = 256 * 2 ** 20;

export async function installModule(
  layout: Layout,
  manifestUrl: string,
  fetchImpl: FetchImpl = fetch,
  limits: { manifestBytes?: number; zipBytes?: number } = {},
): Promise<{ id: string; version: string }> {
  const manifest = URL.parse(manifestUrl);
  if (!manifest || manifest.protocol !== "https:" || !MANIFEST_HOSTS.includes(manifest.host) || hasUserinfo(manifest)) {
    throw new PackageError(`a module manifest must be an https URL on ${MANIFEST_HOSTS.join(" or ")}, without credentials`);
  }
  let data: { id?: unknown; version?: unknown; download?: unknown };
  try {
    const res = await follow(manifest.href, fetchImpl, [...MANIFEST_HOSTS, ...ASSET_HOSTS]);
    data = JSON.parse(await readCapped(res, limits.manifestBytes ?? MAX_MANIFEST)) as typeof data;
  } catch (err) {
    if (err instanceof PackageError) throw err;
    if (err instanceof DownloadError) throw new PackageError(`the module manifest could not be fetched: ${err.message}`);
    throw new PackageError(`the module manifest could not be read: ${safeMessage(err)}`);
  }
  const id = data?.id;
  const version = typeof data?.version === "number" ? String(data.version) : data?.version;
  if (typeof id !== "string" || !PACKAGE_ID.test(id)) throw new PackageError("the module manifest's id is not a plain package name");
  if (typeof version !== "string" || version === "") throw new PackageError(`the manifest of module ${id} has no version`);
  const target = typeof data.download === "string" ? URL.parse(data.download) : null;
  if (!target || target.protocol !== "https:" || target.host !== "github.com" || hasUserinfo(target)) {
    throw new PackageError(`the download of module ${id} must be an https URL on github.com, without credentials`);
  }
  const zip = resolve(downloads(layout), `module-${id}.zip`);
  await fetchFile(target.href, zip, fetchImpl, limits.zipBytes ?? MAX_MODULE_ZIP, `module ${id}`);
  await installTree(zip, resolve(layout.shared.modules, id), "module.json", id);
  return { id, version };
}

// A manifest's text, refused once it passes max bytes (by its Content-Length, or while read).
async function readCapped(res: Response, max: number): Promise<string> {
  const tooLarge = () => new PackageError(`the module manifest is larger than ${max} bytes`);
  if (Number(res.headers.get("content-length") ?? 0) > max) {
    await res.body?.cancel();
    throw tooLarge();
  }
  if (!res.body) return "";
  const chunks: Uint8Array[] = [];
  let size = 0;
  const reader = res.body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > max) {
      await reader.cancel();
      throw tooLarge();
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString("utf8");
}

function downloads(layout: Layout): string {
  const dir = resolve(layout.cache, "downloads");
  mkdirSync(dir, { recursive: true });
  return dir;
}

async function fetchFile(url: string, file: string, fetchImpl: FetchImpl, maxBytes: number | undefined, what: string) {
  try {
    return await download(url, file, fetchImpl, { redirectHosts: ASSET_HOSTS, maxBytes });
  } catch (err) {
    if (err instanceof DownloadError) throw new PackageError(`the ${what} download failed: ${err.message}`);
    throw new PackageError(`could not reach GitHub for ${what}: ${safeMessage(err)}`);
  }
}

// Unpacks zip next to dir, checks that its top-level manifest has the expected id, makes
// it read-only and puts it in place of dir. A failure leaves dir as it was.
async function installTree(zip: string, dir: string, manifestName: string, id: string): Promise<void> {
  const suffix = randomBytes(4).toString("hex");
  const tmp = `${dir}-unpack-${suffix}`;
  const old = `${dir}-old-${suffix}`;
  let moved = false;
  try {
    await unpackZip(zip, tmp);
    let found: unknown;
    try {
      found = JSON.parse(readFileSync(resolve(tmp, manifestName), "utf8"))?.id;
    } catch {
      found = undefined;
    }
    if (found !== id) throw new PackageError(`the ${id} zip has no ${manifestName} for ${id} at the top`);
    await makeReadOnly(tmp);
    if (existsSync(dir)) {
      await rename(dir, old);
      moved = true;
    }
    await rename(tmp, dir);
  } catch (err) {
    await removeTree(tmp);
    if (moved && !existsSync(dir)) await rename(old, dir);
    if (err instanceof ZipError) throw new PackageError(`the ${id} zip was refused: ${err.message}`);
    throw err;
  } finally {
    await removeTree(old);
  }
}

// Folders 0555, files 0444, children before their folder.
async function makeReadOnly(dir: string): Promise<void> {
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const path = resolve(dir, entry.name);
    if (entry.isDirectory()) await makeReadOnly(path);
    else await chmod(path, 0o444);
  }
  await chmod(dir, 0o555);
}

async function removeTree(dir: string): Promise<void> {
  if (!existsSync(dir)) return;
  const writable = async (d: string): Promise<void> => {
    await chmod(d, 0o755);
    for (const entry of await readdir(d, { withFileTypes: true })) {
      if (entry.isDirectory()) await writable(resolve(d, entry.name));
    }
  };
  await writable(dir);
  await rm(dir, { recursive: true, force: true });
}
