import { mkdirSync } from "node:fs";
import { resolve } from "node:path";

export interface Layout {
  campaigns: string;
  shared: { systems: string; modules: string };
  tables: string;
  portal: string;
  trash: string;
  cache: string;
}

export function ensureLayout(dataDir: string, cacheDir: string): Layout {
  const data = resolve(dataDir);
  const layout: Layout = {
    campaigns: resolve(data, "campaigns"),
    shared: { systems: resolve(data, "shared/systems"), modules: resolve(data, "shared/modules") },
    tables: resolve(data, "tables"),
    portal: resolve(data, "portal"),
    trash: resolve(data, "trash"),
    cache: resolve(cacheDir),
  };
  for (const dir of [
    layout.campaigns,
    layout.shared.systems,
    layout.shared.modules,
    layout.tables,
    layout.portal,
    layout.trash,
    layout.cache,
  ]) {
    mkdirSync(dir, { recursive: true });
  }
  return layout;
}
