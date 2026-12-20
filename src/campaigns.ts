import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import type { Layout } from "./layout.ts";

export type Role = "gm" | "player" | "removed";

export interface Campaign {
  id: string;
  title: string;
  owner: string;
  members: Record<string, Role>;
  created: string;
}

export interface WorldInfo {
  coreVersion: string;
  systemVersion: string;
}

const ALPHABET = "abcdefghijklmnopqrstuvwxyz234567";
const ID_LENGTH = 10;
const TRASH_DAYS = 30;
const DAY_MS = 24 * 60 * 60 * 1000;

function newId(): string {
  const bytes = randomBytes(ID_LENGTH);
  let out = "c-";
  for (const b of bytes) out += ALPHABET[b % 32];
  return out;
}

function writeJsonAtomic(file: string, value: unknown): void {
  const tmp = `${file}.tmp`;
  writeFileSync(tmp, JSON.stringify(value, null, 2));
  renameSync(tmp, file);
}

export class CampaignStore {
  constructor(
    private readonly layout: Layout,
    private readonly world: WorldInfo,
  ) {}

  private dir(id: string): string {
    return resolve(this.layout.campaigns, id);
  }

  private metaFile(id: string): string {
    return resolve(this.dir(id), "meta.json");
  }

  private worldFile(id: string): string {
    return resolve(this.dir(id), "world", "world.json");
  }

  create(title: string, owner: string): Campaign {
    let id = newId();
    while (existsSync(this.dir(id))) id = newId();
    mkdirSync(resolve(this.dir(id), "world"), { recursive: true });
    mkdirSync(resolve(this.dir(id), "assets"), { recursive: true });
    const campaign: Campaign = {
      id,
      title,
      owner,
      members: { [owner]: "gm" },
      created: new Date().toISOString(),
    };
    writeJsonAtomic(this.worldFile(id), {
      id,
      title,
      description: "",
      system: "dnd5e",
      systemVersion: this.world.systemVersion,
      coreVersion: this.world.coreVersion,
      compatibility: { minimum: "14", verified: this.world.coreVersion },
    });
    writeJsonAtomic(this.metaFile(id), campaign);
    return campaign;
  }

  get(id: string): Campaign | undefined {
    if (!/^c-[a-z2-7]{10}$/.test(id)) return undefined;
    try {
      return JSON.parse(readFileSync(this.metaFile(id), "utf8")) as Campaign;
    } catch {
      return undefined;
    }
  }

  list(): Campaign[] {
    const out: Campaign[] = [];
    for (const entry of readdirSync(this.layout.campaigns, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const campaign = this.get(entry.name);
      if (campaign) out.push(campaign);
    }
    return out.sort((a, b) => a.created.localeCompare(b.created));
  }

  update(id: string, patch: { title?: string; members?: Record<string, Role> }): Campaign {
    const current = this.get(id);
    if (!current) throw new Error(`no such campaign: ${id}`);
    // The owner is a game master, or removed once they left the group (R30). A list without the
    // owner keeps their stored role; "player" is never theirs.
    const members = patch.members ?? current.members;
    const ownerRole = Object.hasOwn(members, current.owner) ? members[current.owner] : current.members[current.owner];
    const next: Campaign = {
      ...current,
      title: patch.title ?? current.title,
      members: { ...members, [current.owner]: ownerRole === "removed" ? "removed" : "gm" },
    };
    if (patch.title !== undefined) {
      const file = this.worldFile(id);
      const world = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : {};
      writeJsonAtomic(file, { ...world, title: patch.title });
    }
    writeJsonAtomic(this.metaFile(id), next);
    return next;
  }

  remove(id: string, now: Date): void {
    if (!this.get(id)) throw new Error(`no such campaign: ${id}`);
    renameSync(this.dir(id), resolve(this.layout.trash, `${id}-${now.toISOString()}`));
  }

  purgeTrash(now: Date): string[] {
    const purged: string[] = [];
    for (const name of readdirSync(this.layout.trash)) {
      const at = Date.parse(name.slice("c-".length + ID_LENGTH + 1));
      if (Number.isNaN(at) || now.getTime() - at <= TRASH_DAYS * DAY_MS) continue;
      rmSync(resolve(this.layout.trash, name), { recursive: true, force: true });
      purged.push(name);
    }
    return purged;
  }
}
