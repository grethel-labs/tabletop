// Systems and worlds as plain files, linked into a table's data path.
import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { dataPath, worldsDir } from "./foundry.ts";

const ROOT = resolve(import.meta.dirname, "..", "..");
export const sharedDir = resolve(ROOT, ".local/shared");
export const DOWNLOADS_DIR = process.env.DOWNLOADS_DIR ?? "/srv/downloads";
const TABLES = [1, 2] as const;

const versionOf = (tag: string): string => tag.replace(/^release-/, "");

// Unpack the downloaded dnd5e release once, then link it into each table's Data/systems.
export async function installSystem(tag: string): Promise<void> {
  const target = resolve(sharedDir, "systems/dnd5e");
  if (!existsSync(resolve(target, "system.json"))) {
    const zip = resolve(DOWNLOADS_DIR, `dnd5e-${tag}.zip`);
    if (!existsSync(zip)) throw new Error(`dnd5e release not found at ${zip}`);
    mkdirSync(target, { recursive: true });
    execFileSync("unzip", ["-q", "-o", zip, "-d", target]);
  }
  for (const n of TABLES) link(resolve(dataPath(n), "Data/systems/dnd5e"), target);
}

// A minimal world folder: Foundry fills in the databases on first launch.
export async function createWorld(id: string, title: string): Promise<string> {
  const dir = resolve(worldsDir, id, "world");
  mkdirSync(dir, { recursive: true });
  const manifest = resolve(dir, "world.json");
  if (!existsSync(manifest)) {
    const tag = JSON.parse(execFileSync("cat", [resolve(import.meta.dirname, "../versions.json")], { encoding: "utf8" })).dnd5e;
    writeFileSync(
      manifest,
      JSON.stringify(
        {
          id,
          title,
          description: "",
          system: "dnd5e",
          systemVersion: versionOf(tag),
          coreVersion: "14.371",
          compatibility: { minimum: "14", verified: "14.371" },
        },
        null,
        2,
      ),
    );
  }
  return dir;
}

export async function linkWorld(n: number, id: string): Promise<void> {
  link(resolve(dataPath(n), "Data/worlds", id), resolve(worldsDir, id, "world"));
}

export async function unlinkWorld(n: number, id: string): Promise<void> {
  const at = resolve(dataPath(n), "Data/worlds", id);
  if (isLink(at)) rmSync(at);
}

function link(at: string, target: string): void {
  mkdirSync(resolve(at, ".."), { recursive: true });
  if (isLink(at)) rmSync(at);
  else if (existsSync(at)) throw new Error(`${at} exists and is not a link`);
  symlinkSync(target, at, "dir");
}

function isLink(at: string): boolean {
  try {
    return lstatSync(at).isSymbolicLink();
  } catch {
    return false;
  }
}
