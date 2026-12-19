// The people who signed in (portal/people.json): the member picker without a Directory, and
// display names for members. Reserved uids are never kept.
import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { isReservedUid } from "./auth/admin.ts";
import type { Layout } from "./layout.ts";
import type { Person } from "./rules.ts";

interface Known {
  name: string;
  seen: string;
}

export class People {
  private readonly file: string;

  constructor(layout: Layout) {
    this.file = resolve(layout.portal, "people.json");
  }

  // A missing file is nobody yet; a damaged one is an error, so it is never overwritten.
  private read(): Map<string, Known> {
    let text: string;
    try {
      text = readFileSync(this.file, "utf8");
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return new Map();
      throw e;
    }
    const map = new Map<string, Known>();
    for (const [uid, v] of Object.entries(JSON.parse(text) as Record<string, Known>)) {
      if (!isReservedUid(uid) && typeof v?.name === "string") map.set(uid, { name: v.name, seen: String(v.seen) });
    }
    return map;
  }

  record(p: Person, at: Date): void {
    if (isReservedUid(p.uid)) return;
    const map = this.read();
    map.set(p.uid, { name: p.name, seen: at.toISOString() });
    const tmp = `${this.file}.tmp`;
    writeFileSync(tmp, JSON.stringify(Object.fromEntries(map), null, 2));
    renameSync(tmp, this.file);
  }

  list(): Person[] {
    return [...this.read()].map(([uid, k]) => ({ uid, name: k.name, admin: false }));
  }

  name(uid: string): string | undefined {
    return this.read().get(uid)?.name;
  }
}
