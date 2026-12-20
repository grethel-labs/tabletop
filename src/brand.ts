// tabletop's marks from <package root>/assets/brand/, read once at start. The package root is
// found from this module's own URL, so it is the same from src/ (tsx) and from dist/ (the
// build), whatever the working directory. Without them the portal runs, with plain pages.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

export interface BrandFile {
  type: string;
  body: Buffer;
}

// File name -> file, for the files that were found.
export type Brand = ReadonlyMap<string, BrandFile>;

export const BRAND_DIR = new URL("../assets/brand/", import.meta.url);

const FILES: Record<string, string> = {
  "icon.svg": "image/svg+xml",
  "icon-512.png": "image/png",
  "logo-light.svg": "image/svg+xml",
  "logo-dark.svg": "image/svg+xml",
};

// Missing files are left out, with one log line that names them.
export function readBrand(dir: URL | string = BRAND_DIR, log: (line: string) => void = (l) => console.log(l)): Brand {
  const root = typeof dir === "string" ? dir : fileURLToPath(dir);
  const brand = new Map<string, BrandFile>();
  const missing: string[] = [];
  for (const [name, type] of Object.entries(FILES)) {
    try {
      brand.set(name, { type, body: readFileSync(resolve(root, name)) });
    } catch {
      missing.push(name);
    }
  }
  if (missing.length > 0) log(`brand: ${missing.join(", ")} not found in ${root}; pages go without them`);
  return brand;
}
